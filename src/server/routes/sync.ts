// Sync jobs API: list/create/update/delete jobs, run (or dry-run) a job, and
// read run history. Real runs start in the background (they can take minutes
// with gravity and rolling restarts); the UI polls GET /sync for progress.

import express, { type Request, type Router } from 'express';
import { z, ZodError } from 'zod';
import type { SyncJob, SyncJobView, SyncRun } from '../../shared/types.js';
import type { SyncModule } from '../sync/index.js';
import type { SyncService } from '../sync/service.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { involvedIn, jobInputSchema } from '../sync/jobs.js';
import { allVisible, type Ctx, isLimited, userOf, wrap } from './context.js';

export function syncRouter(ctx: Ctx, sync: SyncModule, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Sync jobs');

  // No body is a real run.
  const runSchema = z
    .object({
      dryRun: z.boolean().optional(),
      revision: z.string().optional().describe("The job's `revision` from GET /sync: refuses the run when the job or its instances changed since."),
    })
    .optional();

  const fail = (res: express.Response, err: unknown) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: 'Invalid job', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
      return;
    }
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  };

  // A limited token sees and changes only jobs that stay within its sites;
  // any other job doesn't exist for it.
  const mayUse = (req: Request, service: SyncService, id: string): boolean => {
    if (!isLimited(ctx, req)) return true;
    const names = service.involved(id);
    return names !== undefined && allVisible(ctx, req, names);
  };
  // A run shows what the job involved then, which may be more than it does now.
  const maySee = (req: Request, run: SyncRun): boolean =>
    !isLimited(ctx, req) || (run.instances !== undefined && allVisible(ctx, req, run.instances));
  const hideRun = (req: Request, job: SyncJobView): void => {
    if (job.lastRun && !maySee(req, job.lastRun)) job.lastRun = null;
  };
  const assertJob = (req: Request, service: SyncService, id: string) => {
    if (!mayUse(req, service, id)) throw new Error('Unknown job');
  };
  const assertInput = (req: Request) => {
    if (!isLimited(ctx, req)) return;
    const job = { id: 'new', ...jobInputSchema.parse(req.body) } as SyncJob;
    if (!allVisible(ctx, req, involvedIn(job, ctx.cfg.sites))) throw new Error("The job uses instances outside this API token's sites");
  };

  api.get('/sync', { scope: 'read', summary: 'Sync jobs with their state and last runs' }, wrap(async (req, res) => {
    const service = await sync.ready;
    const all = service.overview();
    if (!isLimited(ctx, req)) {
      res.json(all);
      return;
    }
    const jobs = all.jobs.filter((j) => mayUse(req, service, j.id));
    for (const j of jobs) hideRun(req, j);
    // Configuration errors name jobs and instances of any site.
    res.json({ ...all, configErrors: [], jobs });
  }));

  api.get('/sync/runs', { scope: 'read', summary: 'Run history', query: [{ name: 'job', description: 'Only runs of this job id.' }] }, wrap(async (req, res) => {
    const job = typeof req.query.job === 'string' ? req.query.job : undefined;
    const service = await sync.ready;
    res.json(service.history(job).filter((run) => mayUse(req, service, run.jobId) && maySee(req, run)));
  }));

  api.post('/sync/jobs', { scope: 'sync', summary: 'Create a sync job', body: jobInputSchema, status: 201 }, wrap(async (req, res) => {
    const service = await sync.ready;
    try {
      assertInput(req);
      const job = await service.create(req.body);
      ctx.audit.record(userOf(req), 'sync.job.create', job.name, []);
      res.status(201).json(job);
    } catch (err) {
      fail(res, err);
    }
  }));

  api.post('/sync/jobs/:id', { scope: 'sync', summary: 'Change a sync job', body: jobInputSchema }, wrap(async (req, res) => {
    const service = await sync.ready;
    try {
      assertJob(req, service, String(req.params.id));
      assertInput(req);
      const job = await service.update(String(req.params.id), req.body, () => { assertJob(req, service, String(req.params.id)); });
      ctx.audit.record(userOf(req), 'sync.job.update', job.name, []);
      hideRun(req, job);
      res.json(job);
    } catch (err) {
      fail(res, err);
    }
  }));

  api.post('/sync/jobs/:id/delete', { scope: 'sync', summary: 'Delete a sync job' }, wrap(async (req, res) => {
    const service = await sync.ready;
    try {
      assertJob(req, service, String(req.params.id));
      await service.remove(String(req.params.id), () => { assertJob(req, service, String(req.params.id)); });
      ctx.audit.record(userOf(req), 'sync.job.delete', String(req.params.id), []);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  }));

  api.post(
    '/sync/jobs/:id/run',
    {
      scope: 'sync',
      summary: 'Run a sync job',
      description: 'A real run starts in the background (202); follow it with GET /sync. With dryRun the planned changes come back (200).',
      body: runSchema,
      status: [202, 200],
    },
    wrap(async (req, res) => {
    const service = await sync.ready;
    const id = String(req.params.id);
    const parsed = runSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'dryRun must be true or false, and revision a text' });
      return;
    }
    if (!mayUse(req, service, id)) {
      fail(res, new Error('Unknown job'));
      return;
    }
    const dryRun = parsed.data?.dryRun === true;
    const user = userOf(req);
    const revision = parsed.data?.revision;
    if (dryRun) {
      try {
        res.json(await service.runJob(id, { dryRun: true, trigger: 'manual', user, revision }));
      } catch (err) {
        fail(res, err);
      }
      return;
    }
    const started = service.runJob(id, { dryRun: false, trigger: 'manual', user, revision });
    // Report "already running" / "unknown job" immediately; otherwise accept.
    const early = await Promise.race([
      started.then(() => null).catch((err: unknown) => err),
      new Promise((resolve) => setTimeout(() => { resolve('started'); }, 50)),
    ]);
    if (early !== 'started' && early !== null) {
      fail(res, early);
      return;
    }
    started.catch((err: unknown) => {
      console.error(`sync: run of ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    res.status(202).json({ started: true });
  }));

  return r;
}
