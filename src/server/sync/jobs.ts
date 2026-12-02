// Sync job definitions: validation with defaults (so a YAML job can be as
// short as `{ id, mode, source }`), and the repository that merges jobs from
// the config file (read-only) with jobs managed in the UI (stored in DATA_DIR).

import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  SYNC_RESOURCES,
  type SyncJob,
  type SyncResource,
  TELEPORTER_GRAVITY_TABLES,
  type TeleporterGravityTable,
} from '../../shared/types.js';
import type { Store } from '../store.js';

const globs = z.array(z.string().min(1).max(500)).max(200).default([]);

const filterSchema = z
  .union([
    z.boolean(),
    z.object({ enabled: z.boolean().default(true), include: globs, exclude: globs }),
  ])
  .transform((v) => (typeof v === 'boolean' ? { enabled: v, include: [], exclude: [] } : v));

const defaultFilter = { enabled: true, include: [] as string[], exclude: [] as string[] };

const resourcesSchema = z
  .object(Object.fromEntries(SYNC_RESOURCES.map((r) => [r, filterSchema.default(defaultFilter)])) as Record<
    SyncResource,
    z.ZodDefault<typeof filterSchema>
  >)
  .default(Object.fromEntries(SYNC_RESOURCES.map((r) => [r, defaultFilter])) as never);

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

// Checks instance references against the configured fleet.
export function referenceProblems(job: SyncJob, instances: string[], backupDestinations: string[] = []): string[] {
  const known = new Set(instances);
  const refs = [job.source, job.settings.source, ...job.instances, ...job.preference].filter(
    (n): n is string => typeof n === 'string'
  );
  const problems = [...new Set(refs.filter((n) => !known.has(n)))].map((n) => `unknown instance "${n}"`);
  for (const d of job.backup.destinations) {
    if (!backupDestinations.includes(d)) problems.push(`unknown backup destination "${d}"`);
  }
  return problems;
}

export class JobRepository {
  private uiJobs: SyncJob[] = [];
  readonly configJobs: SyncJob[] = [];
  readonly configErrors: string[] = [];

  constructor(
    rawConfigJobs: unknown[],
    private readonly instances: string[],
    private readonly store: Store | null,
    private readonly backupDestinations: string[] = []
  ) {
    const seen = new Set<string>();
    rawConfigJobs.forEach((raw, idx) => {
      const r = configJobSchema.safeParse(raw);
      if (!r.success) {
        this.configErrors.push(`sync.jobs[${idx}]: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
        return;
      }
      const job = r.data as SyncJob;
      const problems = referenceProblems(job, instances, backupDestinations);
      if (seen.has(job.id)) problems.push(`duplicate id "${job.id}"`);
      if (problems.length) {
        this.configErrors.push(`sync.jobs[${idx}] (${job.id}): ${problems.join('; ')}`);
        return;
      }
      seen.add(job.id);
      this.configJobs.push(job);
    });
  }

  async load(): Promise<void> {
    if (!this.store) return;
    const stored = await this.store.read<unknown[]>('sync-jobs', []);
    this.uiJobs = [];
    for (const raw of stored) {
      const r = configJobSchema.safeParse(raw);
      if (r.success && !this.configJobs.some((j) => j.id === r.data.id)) this.uiJobs.push(r.data as SyncJob);
    }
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

  private async save(): Promise<void> {
    if (!this.store) throw new Error('Persistence is not configured (set DATA_DIR)');
    await this.store.write('sync-jobs', this.uiJobs);
  }

  async create(input: unknown): Promise<SyncJob> {
    if (!this.store) throw new Error('Saving jobs needs persistence: set DATA_DIR to a writable directory');
    const parsed = jobInputSchema.parse(input);
    const job = { id: `job-${randomBytes(5).toString('hex')}`, ...parsed } as SyncJob;
    const problems = referenceProblems(job, this.instances, this.backupDestinations);
    if (problems.length) throw new Error(problems.join('; '));
    this.uiJobs.push(job);
    await this.save();
    return job;
  }

  async update(id: string, input: unknown): Promise<SyncJob> {
    const existing = this.get(id);
    if (!existing) throw new Error('Unknown job');
    if (existing.managedBy === 'config') throw new Error('This job is defined in the config file; change it there');
    const job = { id, ...jobInputSchema.parse(input) } as SyncJob;
    const problems = referenceProblems(job, this.instances, this.backupDestinations);
    if (problems.length) throw new Error(problems.join('; '));
    this.uiJobs = this.uiJobs.map((j) => (j.id === id ? job : j));
    await this.save();
    return job;
  }

  async remove(id: string): Promise<void> {
    const existing = this.get(id);
    if (!existing) return;
    if (existing.managedBy === 'config') throw new Error('This job is defined in the config file; remove it there');
    this.uiJobs = this.uiJobs.filter((j) => j.id !== id);
    await this.save();
  }
}
