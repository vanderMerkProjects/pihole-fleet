// Sync job definitions: validation with defaults (so a YAML job can be as
// short as `{ id, mode, source }`), and the repository that merges jobs from
// the config file (read-only) with jobs managed in the UI (stored in DATA_DIR).

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  SYNC_RESOURCES,
  type SyncJob,
  type SyncResource,
  TELEPORTER_GRAVITY_TABLES,
  type TeleporterGravityTable,
} from '../../shared/types.js';
import { validateCron } from '../schedule.js';
import { settingsPartProblem } from '../../shared/sync.js';
import type { Sites } from '../sites.js';
import type { Store } from '../store.js';

const globs = z.array(z.string().min(1).max(500)).max(200).default([]);

// Every parsed filter gets its own arrays, so no two resources or jobs share
// (and could accidentally change) the same object.
const filterSchema = z
  .union([
    z.boolean(),
    z.object({ enabled: z.boolean().default(true), include: globs, exclude: globs }),
  ])
  .transform((v) =>
    typeof v === 'boolean'
      ? { enabled: v, include: [], exclude: [] }
      : { enabled: v.enabled, include: [...v.include], exclude: [...v.exclude] }
  );

const defaultFilter = () => ({ enabled: true, include: [] as string[], exclude: [] as string[] });

const resourcesSchema = z
  .object(Object.fromEntries(SYNC_RESOURCES.map((r) => [r, filterSchema.default(defaultFilter)])) as Record<
    SyncResource,
    z.ZodDefault<typeof filterSchema>
  >)
  .default(() => Object.fromEntries(SYNC_RESOURCES.map((r) => [r, defaultFilter()])) as never);

const scheduleSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('manual') }),
    z.object({ type: z.literal('interval'), minutes: z.number().int().min(1).max(7 * 24 * 60) }),
    z.object({ type: z.literal('cron'), expression: z.string().min(9).max(200), timezone: z.string().max(100).optional() }),
  ])
  .default({ type: 'manual' });

const gravityTables = z
  .object(Object.fromEntries(TELEPORTER_GRAVITY_TABLES.map((t) => [t, z.boolean().default(true)])) as Record<
    TeleporterGravityTable,
    z.ZodDefault<z.ZodBoolean>
  >)
  .default(Object.fromEntries(TELEPORTER_GRAVITY_TABLES.map((t) => [t, true])) as never);

export const JOB_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const jobInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    enabled: z.boolean().default(true),
    mode: z.enum(['one-way', 'two-way', 'teleporter']),
    source: z.string().min(1).nullable().default(null),
    instances: z.array(z.string().min(1)).max(100).default([]),
    // Lets the job copy between sites. Without it, a job that would is refused.
    crossSite: z.boolean().default(false),
    schedule: scheduleSchema,
    resources: resourcesSchema,
    deletions: z.enum(['propagate', 'never']).default('propagate'),
    conflict: z.enum(['newest', 'prefer']).default('newest'),
    preference: z.array(z.string().min(1)).max(100).default([]),
    deletionLimit: z
      .object({
        maxCount: z.number().int().min(0).optional(),
        maxFraction: z.number().min(0).max(1).optional(),
        fractionFloor: z.number().int().min(0).optional(),
        allowWipe: z.boolean().optional(),
        resetBelow: z.number().min(0).max(1).optional(),
        resetMinEntries: z.number().int().min(1).optional(),
      })
      .default({ maxFraction: 0.5 }),
    settings: z
      .object({
        enabled: z.boolean().default(false),
        source: z.string().min(1).nullable().default(null),
        include: globs,
        exclude: globs,
      })
      .default({ enabled: false, source: null, include: [], exclude: [] }),
    teleporter: z
      .object({ config: z.boolean().default(false), dhcpLeases: z.boolean().default(false), gravity: gravityTables })
      .default({ config: false, dhcpLeases: false, gravity: Object.fromEntries(TELEPORTER_GRAVITY_TABLES.map((t) => [t, true])) } as never),
    gravity: z.enum(['never', 'on-adlist-change', 'always']).default('on-adlist-change'),
    requireAllReachable: z.boolean().default(true),
    backup: z
      .object({
        beforeRun: z.enum(['auto', 'always', 'never']).default('auto'),
        destinations: z.array(z.string().min(1)).max(50).default([]),
      })
      .default({ beforeRun: 'auto', destinations: [] }),
  })
  .superRefine((j, ctx) => {
    if ((j.mode === 'one-way' || j.mode === 'teleporter') && !j.source) {
      ctx.addIssue({ code: 'custom', path: ['source'], message: `${j.mode} jobs need a source instance` });
    }
  });

export type JobInput = z.input<typeof jobInputSchema>;

const configJobSchema = z.intersection(z.object({ id: z.string().regex(JOB_ID, 'id: lowercase letters, digits and dashes') }), jobInputSchema);

const sourceOf = (job: SyncJob): string | null => (job.mode === 'two-way' ? null : job.source);

// The instance a job copies settings from; null when it copies none. A
// teleporter job ignores its settings part, which the form may have left on.
export const settingsSourceOf = (job: SyncJob): string | null =>
  job.mode !== 'teleporter' && job.settings.enabled ? (job.settings.source ?? job.source) : null;

// The instances a job writes to. With none listed: all of its source's site
// (two-way: of the original site), or simply all while there is one site.
// Always a fresh array: callers may extend it without touching the job.
export function participantsOf(job: SyncJob, sites: Sites): string[] {
  return job.instances.length ? [...job.instances] : sites.implied(sourceOf(job));
}

// Every instance a job reads or writes.
export function involvedIn(job: SyncJob, sites: Sites): string[] {
  const from = [sourceOf(job), settingsSourceOf(job)].filter((n): n is string => n !== null);
  return [...new Set([...from, ...participantsOf(job, sites)])];
}

// The instances a run can change. That includes a one-way job's source when
// gravity always runs, or when it gets its settings from another instance.
export function changedBy(job: SyncJob, sites: Sites): string[] {
  const participants = participantsOf(job, sites);
  const source = sourceOf(job);
  if (source === null) return participants;
  const from = settingsSourceOf(job);
  const itself = job.mode === 'one-way' && (job.gravity === 'always' || (from !== null && from !== source && participants.includes(source)));
  return [...(itself ? [source] : []), ...participants.filter((n) => n !== source)];
}

// Changes whenever the job does, or the instances it reads or writes: a run
// can ask for exactly the job that was confirmed.
export function revisionOf(job: SyncJob, sites: Sites): string {
  return createHash('sha256').update(JSON.stringify([job, involvedIn(job, sites), changedBy(job, sites)])).digest('hex').slice(0, 16);
}

// Checks what the schema can't: instance and backup destination references
// against the running configuration, and that a cron schedule can run.
export function referenceProblems(job: SyncJob, instances: string[], backupDestinations: string[] = [], sites?: Sites): string[] {
  const known = new Set(instances);
  const refs = [job.source, job.settings.source, ...job.instances, ...job.preference].filter(
    (n): n is string => typeof n === 'string'
  );
  const problems = [...new Set(refs.filter((n) => !known.has(n)))].map((n) => `unknown instance "${n}"`);
  for (const d of job.backup.destinations) {
    if (!backupDestinations.includes(d)) problems.push(`unknown backup destination "${d}"`);
  }
  if (sites && !problems.length) {
    const involved = involvedIn(job, sites);
    if (!job.crossSite && sites.spans(involved)) {
      problems.push(`involves more than one site: ${sites.describe(involved)}. Allow copying between sites (crossSite) if that is intended`);
    }
    if (!participantsOf(job, sites).length) problems.push('has no instances: list them');
  }
  if (job.schedule.type === 'cron') {
    const problem = validateCron(job.schedule.expression, job.schedule.timezone);
    if (problem) problems.push(`schedule: ${problem}`);
  }
  return problems;
}

export class JobRepository {
  private uiJobs: SyncJob[] = [];
  // Stored jobs that no longer pass validation (e.g. an instance was renamed):
  // kept and shown with their problems, never scheduled or run, until they
  // are fixed or deleted.
  private readonly broken = new Map<string, string[]>();
  // Stored records that can't be read as jobs at all. Written back unchanged,
  // so a save never silently drops them.
  private unreadable: unknown[] = [];
  private loadErrors: string[] = [];
  readonly configJobs: SyncJob[] = [];
  readonly configErrors: string[] = [];

  constructor(
    rawConfigJobs: unknown[],
    private readonly instances: string[],
    private readonly store: Store | null,
    private readonly backupDestinations: string[] = [],
    private readonly sites?: Sites
  ) {
    const seen = new Set<string>();
    rawConfigJobs.forEach((raw, idx) => {
      const r = configJobSchema.safeParse(raw);
      if (!r.success) {
        this.configErrors.push(`sync.jobs[${idx}] is skipped: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
        return;
      }
      const job = r.data as SyncJob;
      const problems = referenceProblems(job, instances, backupDestinations, sites);
      if (seen.has(job.id)) problems.push(`duplicate id "${job.id}"`);
      if (problems.length) {
        this.configErrors.push(`sync.jobs[${idx}] (${job.id}) is skipped: ${problems.join('; ')}`);
        return;
      }
      seen.add(job.id);
      // Everything else in the job still works, so it keeps running.
      const settings = settingsPartProblem(job);
      if (settings) this.configErrors.push(`sync.jobs[${idx}] (${job.id}) runs, but copies no settings: ${settings.message}`);
      this.configJobs.push(job);
    });
  }

  async load(): Promise<void> {
    if (!this.store) return;
    const stored = await this.store.read<unknown[]>('sync-jobs', []);
    this.uiJobs = [];
    this.unreadable = [];
    this.loadErrors = [];
    this.broken.clear();
    const seen = new Set(this.configJobs.map((j) => j.id));
    stored.forEach((raw, idx) => {
      const r = configJobSchema.safeParse(raw);
      if (!r.success) {
        this.unreadable.push(raw);
        this.loadErrors.push(
          `stored job #${idx + 1} can't be read and is ignored: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
        );
        return;
      }
      const job = r.data as SyncJob;
      if (seen.has(job.id)) {
        this.unreadable.push(raw);
        this.loadErrors.push(`stored job "${job.id}" is ignored: another job has the same id`);
        return;
      }
      seen.add(job.id);
      const problems = referenceProblems(job, this.instances, this.backupDestinations, this.sites);
      if (problems.length) this.broken.set(job.id, problems);
      this.uiJobs.push(job);
    });
  }

  // Problems that keep a job from running (empty when it is fine).
  problems(id: string): string[] {
    return this.broken.get(id) ?? [];
  }

  // Configuration and storage problems to show on the sync page.
  errors(): string[] {
    return [...this.configErrors, ...this.loadErrors];
  }

  all(): { job: SyncJob; managedBy: 'ui' | 'config' }[] {
    return [
      ...this.configJobs.map((job) => ({ job, managedBy: 'config' as const })),
      ...this.uiJobs.map((job) => ({ job, managedBy: 'ui' as const })),
    ];
  }

  get(id: string): { job: SyncJob; managedBy: 'ui' | 'config' } | undefined {
    return this.all().find((j) => j.job.id === id);
  }

  // Changes are made one at a time, and a new job list only replaces the
  // live one once it is stored: a failed save leaves the running jobs as
  // they were (and as they will be after a restart).
  private serial: Promise<unknown> = Promise.resolve();
  private closed = false;

  // Another repository takes over: what still waits here was checked against
  // the old instances and sites, and would overwrite the new one's jobs.
  close(): void {
    this.closed = true;
  }

  // Runs something no job may change during.
  change<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serial.then(() => {
      if (this.closed) throw new Error('The instances or settings have just changed. Try again.');
      return fn();
    });
    this.serial = run.catch(() => undefined);
    return run;
  }

  private async save(next: SyncJob[]): Promise<void> {
    if (!this.store) throw new Error('Persistence is not configured (set DATA_DIR)');
    await this.store.write('sync-jobs', [...next, ...this.unreadable]);
    this.uiJobs = next;
  }

  // A stored job whose settings part is incomplete still runs its other parts;
  // saving one is refused.
  private checkInput(job: SyncJob): void {
    const problems = referenceProblems(job, this.instances, this.backupDestinations, this.sites);
    const settings = settingsPartProblem(job);
    if (settings) problems.push(`settings.${settings.field}: ${settings.message}`);
    if (problems.length) throw new Error(problems.join('; '));
  }

  async create(input: unknown): Promise<SyncJob> {
    if (!this.store) throw new Error('Saving jobs needs persistence: set DATA_DIR to a writable directory');
    const parsed = jobInputSchema.parse(input);
    const job = { id: `job-${randomBytes(5).toString('hex')}`, ...parsed } as SyncJob;
    this.checkInput(job);
    await this.change(() => this.save([...this.uiJobs, job]));
    return job;
  }

  // `allowed` throws when the caller may not touch the job as it is by then.
  async update(id: string, input: unknown, allowed?: () => void): Promise<SyncJob> {
    const job = { id, ...jobInputSchema.parse(input) } as SyncJob;
    this.checkInput(job);
    await this.change(async () => {
      const existing = this.get(id);
      if (!existing) throw new Error('Unknown job');
      allowed?.();
      if (existing.managedBy === 'config') throw new Error('This job is defined in the config file; change it there');
      await this.save(this.uiJobs.map((j) => (j.id === id ? job : j)));
      this.broken.delete(id);
    });
    return job;
  }

  async remove(id: string, allowed?: () => void): Promise<void> {
    await this.change(async () => {
      const existing = this.get(id);
      if (!existing) return;
      allowed?.();
      if (existing.managedBy === 'config') throw new Error('This job is defined in the config file; remove it there');
      await this.save(this.uiJobs.filter((j) => j.id !== id));
      this.broken.delete(id);
    });
  }
}
