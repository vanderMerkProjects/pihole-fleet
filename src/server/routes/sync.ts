// Sync jobs API: list/create/update/delete jobs, run (or dry-run) a job, and
// read run history. Real runs start in the background (they can take minutes
// with gravity and rolling restarts); the UI polls GET /sync for progress.

import express, { type Router } from 'express';
import { ZodError } from 'zod';
import type { SyncModule } from '../sync/index.js';
import { type Ctx, userOf, wrap } from './context.js';

export function syncRouter(ctx: Ctx, sync: SyncModule): Router {
  const r = express.Router();

  const fail = (res: express.Response, err: unknown) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: 'Invalid job', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
      return;
    }
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  };

  r.get('/sync', wrap(async (_req, res) => {
    res.json((await sync.ready).overview());
  }));

  r.get('/sync/runs', wrap(async (req, res) => {
    const job = typeof req.query.job === 'string' ? req.query.job : undefined;
    res.json((await sync.ready).history(job));
  }));

  r.post('/sync/jobs', wrap(async (req, res) => {
    const service = await sync.ready;
    try {
      const job = await service.create(req.body);
      ctx.audit.record(userOf(req), 'sync.job.create', job.name, []);
      res.status(201).json(job);
    } catch (err) {
      fail(res, err);
    }
  }));

  r.post('/sync/jobs/:id', wrap(async (req, res) => {
    const service = await sync.ready;
    try {
      const job = await service.update(String(req.params.id), req.body);
      ctx.audit.record(userOf(req), 'sync.job.update', job.name, []);
      res.json(job);
    } catch (err) {
      fail(res, err);
    }
  }));

  r.post('/sync/jobs/:id/delete', wrap(async (req, res) => {
    const service = await sync.ready;
    try {
      await service.remove(String(req.params.id));
      ctx.audit.record(userOf(req), 'sync.job.delete', String(req.params.id), []);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  }));

  r.post('/sync/jobs/:id/run', wrap(async (req, res) => {
    const service = await sync.ready;
    const id = String(req.params.id);
    const dryRun = (req.body as { dryRun?: unknown } | undefined)?.dryRun === true;
    const user = userOf(req);
    if (dryRun) {
      try {
        res.json(await service.runJob(id, { dryRun: true, trigger: 'manual', user }));
      } catch (err) {
        fail(res, err);
      }
      return;
    }
    const started = service.runJob(id, { dryRun: false, trigger: 'manual', user });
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
