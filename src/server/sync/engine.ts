// Runs a sync job: read every participant, plan per resource, check the
// deletion limit, then write in dependency order (group additions, entries,
// DNS records, group removals), followed by settings and gravity. Every run —
// dry or real — holds the fleet-wide rolling lock, so runs never overlap with
// each other or with settings changes and DNS restarts.

import { randomBytes } from 'node:crypto';
import type { AuditLog } from '../audit.js';
import type { AppConfig } from '../config.js';
import { isIgnored, isSecretItem } from '../fleet/diff.js';
import { errorResult, type Fleet } from '../fleet/fleet.js';
import { GravityFailedError, readGravityOutput } from '../pihole/gravity.js';
import {
  applySettingsPlanLocked,
  type FlatConfigRead,
  planSettings,
  readFlatConfig,
  type SettingChange,
  type SettingsPlan,
} from '../fleet/settings.js';
import type { Store } from '../store.js';
import type { BackupService } from '../backups/service.js';
import {
  SYNC_RESOURCES,
  type InstanceResult,
  type SyncJob,
  type SyncResource,
  type SyncResourceSummary,
  type SyncRun,
} from '../../shared/types.js';
import {
  type Baseline,
  exceedsDeletionLimit,
  type InstanceView,
  type Plan,
  planOneWay,
  planTwoWay,
  snapshotOf,
} from './planner.js';
import { handlerFor, keyFilter, type SyncItem } from './resources.js';
import { field, own, setOwn } from '../../shared/safe.js';

type Reads = Map<string, Map<string, SyncItem>>; // instance → key → item

interface ResourcePlan {
  resource: SyncResource;
  reads: Reads;
  plan: Plan;
  participants: string[];
}

// Per job: two-way baselines per resource, and instances whose gravity update
// is still due (an adlist change whose gravity run failed or didn't happen).
type StateDoc = Partial<Record<SyncResource, Baseline>> & { pendingGravity?: string[] };

interface SettingsWork {
  plan: SettingsPlan;
  targets: string[];
  count: number;
}

// What went wrong during the writes of one run. Work that was held back
// (skipped) counts as failed, so baselines never advance past it.
interface WriteState {
  failedResources: Set<SyncResource | 'settings'>;
  failedInstances: Set<string>;
  // Set once a rolling (restart-capable) write failed: later rolling writes
  // in the same run are skipped, so a second resolver is never restarted
  // while one may still be down.
  halted: string | null;
}

const MAX_SAMPLES = 8;

// Local DNS and CNAME records are resources of their own (with filters,
// deletion handling and limits); settings sync never writes them wholesale.
const NEVER_SYNCED_SETTINGS = new Set(['dns.hosts', 'dns.cnameRecords']);

export interface EngineDeps {
  cfg: AppConfig;
  fleet: Fleet;
  store: Store | null;
  audit: AuditLog;
  backups: BackupService | null;
}

export class SyncEngine {
  // Without DATA_DIR, pending gravity updates are remembered in memory.
  private readonly pendingGravity = new Map<string, string[]>();

  constructor(private readonly deps: EngineDeps) {}

  run(job: SyncJob, opts: { dryRun: boolean; trigger: 'schedule' | 'manual'; user: string }): Promise<SyncRun> {
    return this.deps.fleet.exclusive(() => this.runLocked(job, opts));
  }

  private async runLocked(
    job: SyncJob,
    opts: { dryRun: boolean; trigger: 'schedule' | 'manual'; user: string }
  ): Promise<SyncRun> {
    const run: SyncRun = {
      id: `run-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      jobId: job.id,
      jobName: job.name,
      trigger: opts.trigger,
      dryRun: opts.dryRun,
      startedAt: new Date().toISOString(),
      finishedAt: '',
      status: 'ok',
      resources: [],
      gravity: [],
      errors: [],
    };
    try {
      if (job.mode === 'teleporter') await this.teleporter(job, run, opts.dryRun);
      else await this.entries(job, run, opts.dryRun);
    } catch (err) {
      run.status = 'failed';
      run.message = err instanceof Error ? err.message : String(err);
    }
    run.finishedAt = new Date().toISOString();
    if (!opts.dryRun) {
      const results = this.participants(job).map((instance): InstanceResult => {
        const errs = run.errors.filter((e) => e.instance === instance);
        return errs.length ? { instance, ok: false, error: errs.map((e) => e.error).join('; ') } : { instance, ok: true, data: null };
      });
      this.deps.audit.record(opts.user, `sync.${job.mode}`, `${job.name}: ${run.status}${run.message ? ` — ${run.message}` : ''}`, results);
    }
    return run;
  }

  // The instances the job writes to (all when none are listed). Always a
  // fresh array: callers may extend it without touching the job.
  private participants(job: SyncJob): string[] {
    return job.instances.length ? [...job.instances] : this.deps.fleet.names();
  }

  private async readState(job: SyncJob): Promise<StateDoc> {
    const { store } = this.deps;
    if (store) return store.read<StateDoc>(stateName(job.id), {});
    const pending = this.pendingGravity.get(job.id);
    return pending ? { pendingGravity: pending } : {};
  }

  private async writeState(job: SyncJob, state: StateDoc): Promise<void> {
    const { store } = this.deps;
    if (store) await store.write(stateName(job.id), state);
    else if (state.pendingGravity?.length) this.pendingGravity.set(job.id, state.pendingGravity);
    else this.pendingGravity.delete(job.id);
  }

  // ── List resources, DNS records, settings ──────────────────────────────────

  private async entries(job: SyncJob, run: SyncRun, dryRun: boolean): Promise<void> {
    const { fleet, store } = this.deps;
    if (job.mode === 'two-way' && !store) {
      throw new Error('Two-way sync remembers the last synced state and needs DATA_DIR to be set to a writable directory.');
    }
    const targets = this.participants(job);
    // One-way reads its source even when it isn't one of the targets.
    const readers = [...targets];
    if (job.mode === 'one-way' && job.source && !readers.includes(job.source)) readers.push(job.source);
    const resources = SYNC_RESOURCES.filter((r) => field(job.resources, r).enabled);
    const settingsSource = job.settings.enabled ? (job.settings.source ?? job.source) : null;

    // Read everything first — lists, records and settings — and decide about
    // unreachable instances before anything is written.
    const allReads = new Map<SyncResource, Reads>();
    const unreachable = new Set<string>();
    for (const resource of resources) {
      const reads: Reads = new Map();
      for (const res of await fleet.runAll((c) => handlerFor(resource).read(c), readers)) {
        if (res.ok) reads.set(res.instance, res.data);
        else {
          unreachable.add(res.instance);
          run.errors.push({ instance: res.instance, resource, error: res.error });
        }
      }
      allReads.set(resource, reads);
    }
    let settingsRead: FlatConfigRead | null = null;
    if (settingsSource) {
      settingsRead = await readFlatConfig(fleet, [...new Set([settingsSource, ...targets])]);
      for (const [instance, error] of Object.entries(settingsRead.errors)) {
        unreachable.add(instance);
        run.errors.push({ instance, resource: 'settings', error });
      }
    }
    const sourceDown = job.mode === 'one-way' && job.source !== null && unreachable.has(job.source);
    if (unreachable.size && (job.requireAllReachable || sourceDown)) {
      run.status = 'skipped';
      run.message = `Not run: ${[...unreachable].join(', ')} could not be read${sourceDown ? ' (including the source)' : ''}.`;
      return;
    }
    const active = readers.filter((p) => !unreachable.has(p));
    run.errors = []; // unreachable instances are reported via the message below
    if (unreachable.size) run.message = `${[...unreachable].join(', ')} skipped (unreachable).`;

    // Plan per resource.
    const state = await this.readState(job);
    const plans: ResourcePlan[] = [];
    const notes: string[] = [];
    for (const resource of resources) {
      const reads = allReads.get(resource) ?? new Map<string, Map<string, SyncItem>>();
      const resFilter = field(job.resources, resource);
      const filter = keyFilter(resFilter.include, resFilter.exclude);
      const views: InstanceView[] = active.map((name) => ({
        name,
        entries: new Map(
          [...(reads.get(name) ?? new Map<string, SyncItem>())]
            .filter(([key]) => filter(key))
            .map(([key, item]) => [key, { key, hash: item.hash, modified: item.modified }])
        ),
      }));
      let plan: Plan;
      if (job.mode === 'one-way') {
        const source = views.find((v) => v.name === job.source);
        if (!source) throw new Error(`Source ${job.source ?? ''} is not part of this run`);
        plan = planOneWay(source, views.filter((v) => v.name !== job.source), job.deletions);
      } else {
        plan = planTwoWay(views, field(state, resource) ?? null, {
          deletions: job.deletions,
          conflict: job.conflict,
          preference: job.preference.length ? job.preference : active,
          resetBelow: job.deletionLimit.resetBelow,
          resetMinEntries: job.deletionLimit.resetMinEntries,
        });
        if (plan.resets?.length) {
          notes.push(`${plan.resets.join(', ')} looked reset for ${resource} (kept little of the last synced state); refilled instead of deleting elsewhere.`);
        }
      }
      // The count limit applies to the whole run (below); the per-instance
      // limits apply per resource.
      const tooMany = exceedsDeletionLimit(plan, views, { ...job.deletionLimit, maxCount: undefined });
      if (tooMany) {
        run.status = 'aborted';
        run.message = `Stopped before writing anything: ${resource} ${tooMany}. Raise the job's deletion limit if this is intended.`;
        run.resources = plans.map(summarize).concat(summarize({ resource, reads, plan, participants: active }));
        return;
      }
      plans.push({ resource, reads, plan, participants: active });
    }
    run.resources = plans.map(summarize);
    const totalDeletions = plans.reduce((n, p) => n + p.plan.deletions, 0);
    const maxCount = job.deletionLimit.maxCount;
    if (maxCount !== undefined && totalDeletions > maxCount) {
      run.status = 'aborted';
      run.message = `Stopped before writing anything: the run would delete ${totalDeletions} entries in total (limit ${maxCount}). Raise the job's deletion limit if this is intended.`;
      return;
    }
    if (notes.length) run.message = [run.message, ...notes].filter(Boolean).join(' ');

    // Settings plan (always one-way from a settings source) to the job's own
    // targets — never to a list source that was only read.
    if (job.settings.enabled && !settingsSource) {
      run.errors.push({ resource: 'settings', error: 'Settings sync needs a settings source instance.' });
    }
    const work = settingsRead ? await this.planSettingsForJob(job, settingsSource, targets, active, settingsRead, run) : null;

    // Gravity still due from earlier runs (only for on-adlist-change).
    const pending =
      job.gravity === 'on-adlist-change' ? (state.pendingGravity ?? []).filter((n) => targets.includes(n)) : [];
    const listOps = new Set((plans.find((p) => p.resource === 'lists')?.plan.ops ?? []).map((o) => o.instance));
    const dueOnly = pending.filter((n) => active.includes(n) && !listOps.has(n));

    const changes = plans.reduce((n, p) => n + p.plan.ops.length, 0) + (work?.count ?? 0) + dueOnly.length;
    if (dryRun) {
      run.status = finalStatus(changes, run.errors.length);
      run.message = [
        run.message,
        changes === 0 ? 'Dry run: nothing to change.' : `Dry run: ${changes} change(s) would be made.`,
        dueOnly.length ? `Gravity is still due on ${dueOnly.join(', ')}.` : '',
      ]
        .filter(Boolean)
        .join(' ');
      return;
    }

    // Back up what this run will change, before changing anything.
    const changing = new Set<string>();
    for (const p of plans) for (const o of p.plan.ops) changing.add(o.instance);
    for (const [inst, list] of Object.entries(work?.plan.perInstance ?? {})) if (list.length) changing.add(inst);
    if (!(await this.preRunBackup(job, [...changing], run))) return;

    // Gravity is due wherever adlists change; remember that before writing,
    // so a crash or a failed gravity run is retried by the next run.
    const nextPending = new Set(job.gravity === 'on-adlist-change' ? [...pending, ...listOps] : []);
    const trackPending = nextPending.size > 0 || Boolean(state.pendingGravity?.length);
    if (trackPending) {
      await this.writeState(job, { ...state, pendingGravity: [...nextPending] });
    }

    // Write: group additions first (entries reference groups), group removals last.
    const ws: WriteState = { failedResources: new Set(), failedInstances: new Set(), halted: null };
    const order: { resource: SyncResource; phase: 'upserts' | 'deletes' | 'all' }[] = [
      { resource: 'groups', phase: 'upserts' },
      ...(['domains', 'lists', 'clients', 'dnsHosts', 'dnsCnames'] as const).map((resource) => ({ resource, phase: 'all' as const })),
      { resource: 'groups', phase: 'deletes' },
    ];
    for (const step of order) {
      const rp = plans.find((p) => p.resource === step.resource);
      if (rp) await this.execute(rp, step.phase, run, ws);
    }

    if (work) await this.applySettings(work, run, ws);

    // Gravity
    const gravityTargets =
      job.gravity === 'always' ? active : job.gravity === 'on-adlist-change' ? active.filter((i) => nextPending.has(i)) : [];
    for (const name of gravityTargets) {
      try {
        await runGravity(fleet, name);
        run.gravity.push(name);
        nextPending.delete(name);
      } catch (err) {
        const e = errorResult(name, err);
        run.errors.push({ instance: name, resource: 'gravity', error: e.ok ? 'failed' : e.error });
      }
    }

    // Remember the synced state for two-way, per resource, for every resource
    // whose writes all succeeded (a settings or gravity problem must not keep
    // the list state from being saved, or deletions would never settle).
    const next: StateDoc = { ...state, pendingGravity: [...nextPending] };
    if (job.mode === 'two-way') {
      for (const p of plans) {
        if (ws.failedResources.has(p.resource)) continue;
        setOwn(next, p.resource, nextBaseline(p, field(state, p.resource) ?? null, targets));
      }
    }
    if (!next.pendingGravity?.length) delete next.pendingGravity;
    if (job.mode === 'two-way' || trackPending) await this.writeState(job, next);

    run.status = finalStatus(changes, run.errors.length);
  }

  // Executes one resource's ops (or one phase of them) per instance.
  private async execute(rp: ResourcePlan, phase: 'upserts' | 'deletes' | 'all', run: SyncRun, ws: WriteState): Promise<void> {
    const handler = handlerFor(rp.resource);
    const ops = rp.plan.ops.filter((o) => phase === 'all' || (phase === 'upserts' ? o.op === 'upsert' : o.op === 'delete'));
    const byInstance = new Map<string, { upserts: unknown[]; deletes: unknown[] }>();
    for (const o of ops) {
      const slot = byInstance.get(o.instance) ?? { upserts: [], deletes: [] };
      if (o.op === 'upsert') {
        const item = rp.reads.get(o.from)?.get(o.key);
        if (item) slot.upserts.push(item.value);
      } else {
        const item = rp.reads.get(o.instance)?.get(o.key);
        if (item) slot.deletes.push(item.value);
      }
      byInstance.set(o.instance, slot);
    }
    let names = [...byInstance.keys()];
    const skip = (instances: string[], why: string) => {
      for (const instance of instances) run.errors.push({ instance, resource: rp.resource, error: why });
      if (instances.length) ws.failedResources.add(rp.resource);
    };
    // Group removals wait until the entries that used the groups have moved:
    // on an instance where those writes failed, removing groups could leave
    // its filtering half migrated.
    if (rp.resource === 'groups' && phase === 'deletes') {
      const held = names.filter((n) => ws.failedInstances.has(n));
      skip(held, 'Group deletions held back: other changes on this instance failed in this run.');
      names = names.filter((n) => !held.includes(n));
    }
    if (handler.rolling && ws.halted) {
      skip(names, `Skipped: ${ws.halted}`);
      return;
    }
    if (!names.length) return;
    const work = (c: Parameters<typeof handler.apply>[0]) => {
      const slot = byInstance.get(c.name) ?? { upserts: [], deletes: [] };
      return handler.apply(c, slot.upserts, slot.deletes);
    };
    const results = handler.rolling
      ? await this.deps.fleet.runSequentialLocked(work, names, { healthCheck: true })
      : await this.deps.fleet.runAll(work, names);
    for (const r of results) {
      if (r.ok) continue;
      run.errors.push({ instance: r.instance, resource: rp.resource, error: r.error });
      ws.failedResources.add(rp.resource);
      ws.failedInstances.add(r.instance);
      if (handler.rolling && !ws.halted && !r.skipped) ws.halted = `${r.instance} failed earlier in this run (${rp.resource}).`;
    }
  }

  private async applySettings(work: SettingsWork, run: SyncRun, ws: WriteState): Promise<void> {
    const changing = work.targets.filter((t) => (own(work.plan.perInstance, t) ?? []).length > 0);
    if (ws.halted) {
      for (const instance of changing) run.errors.push({ instance, resource: 'settings', error: `Skipped: ${ws.halted}` });
      if (changing.length) ws.failedResources.add('settings');
      return;
    }
    const results = await applySettingsPlanLocked(this.deps.fleet, work.plan, work.targets);
    for (const r of results) {
      if (r.ok) continue;
      run.errors.push({ instance: r.instance, resource: 'settings', error: r.error });
      ws.failedResources.add('settings');
      ws.failedInstances.add(r.instance);
      if (!ws.halted && !r.skipped) ws.halted = `${r.instance} failed earlier in this run (settings).`;
    }
  }

  private async planSettingsForJob(
    job: SyncJob,
    source: string | null,
    targets: string[],
    active: string[],
    read: FlatConfigRead,
    run: SyncRun
  ): Promise<SettingsWork | null> {
    if (!source) return null;
    const sourceError = own(read.errors, source);
    if (sourceError) {
      run.errors.push({ instance: source, resource: 'settings', error: `Settings source ${source} could not be read: ${sourceError}` });
      return null;
    }
    if (job.settings.include.length === 0) {
      run.errors.push({
        resource: 'settings',
        error: 'Settings sync is on but no settings are selected: add include patterns such as dns.upstreams or dns.*.',
      });
      return null;
    }
    // Only the job's targets that could be read; never the settings source.
    const settingsTargets = targets.filter((t) => t !== source && active.includes(t) && !own(read.errors, t));
    const items = new Map(Object.entries(read.flat)).get(source) ?? new Map();
    const filter = keyFilter(job.settings.include, job.settings.exclude);
    const changes: SettingChange[] = [...items.keys()]
      .filter(
        (path) =>
          filter(path) &&
          !isSecretItem(path, items.get(path)) &&
          !NEVER_SYNCED_SETTINGS.has(path) &&
          !isIgnored(path, this.deps.cfg.settingsDiff.ignore)
      )
      .map((path) => ({ path, fromInstance: source }));
    const plan = await planSettings(this.deps.fleet, changes, settingsTargets, read);
    // Settings that can't be written (env-locked, missing on a version) are
    // reported but don't stop the rest of the job.
    for (const p of plan.problems) run.errors.push({ resource: 'settings', error: p });
    const perInstance: Record<string, { upserts: number; deletes: number }> = {};
    const samples: string[] = [];
    let count = 0;
    for (const [inst, list] of Object.entries(plan.perInstance)) {
      setOwn(perInstance, inst, { upserts: list.length, deletes: 0 });
      count += list.length;
      for (const ch of list) if (samples.length < MAX_SAMPLES) samples.push(`set ${ch.path} on ${inst}`);
    }
    run.resources.push({ resource: 'settings', upserts: count, deletes: 0, conflicts: 0, perInstance, samples });
    return { plan, targets: settingsTargets, count };
  }

  // Pre-run backups (see SyncJob.backup). Returns false when the run must
  // stop before writing; then run.status / run.message explain why.
  private async preRunBackup(job: SyncJob, instances: string[], run: SyncRun): Promise<boolean> {
    const mode = job.backup.beforeRun;
    if (mode === 'never' || instances.length === 0) return true;
    const svc = this.deps.backups;
    const stop = (why: string) => {
      run.status = 'aborted';
      run.message = [run.message, `Stopped before writing: ${why}`].filter(Boolean).join(' ');
      return false;
    };
    if (!svc?.configured) {
      return mode === 'always' ? stop('this job requires a backup first, but no backup destination is configured.') : true;
    }
    let results;
    try {
      const destinations = job.backup.destinations.length ? job.backup.destinations : undefined;
      results = (await svc.backup(instances, `pre-sync-${job.id}`, destinations, 'sync')).results;
    } catch (err) {
      return stop(`the backup failed (${err instanceof Error ? err.message : String(err)}).`);
    }
    run.backups = results;
    const missing = instances.filter((i) => !results.some((r) => r.instance === i && r.ok));
    const notPermitted = missing.filter((i) => results.some((r) => r.instance === i && r.notPermitted));
    const failed = missing.filter((i) => !notPermitted.includes(i));
    if (mode === 'always' && missing.length) return stop(`no backup of ${missing.join(', ')} could be stored.`);
    if (failed.length) return stop(`no backup of ${failed.join(', ')} could be stored (see the backup results).`);
    if (notPermitted.length) {
      run.message = [
        run.message,
        `Not backed up first: ${notPermitted.join(', ')} (its app password may not export; enable webserver.api.app_sudo).`,
      ]
        .filter(Boolean)
        .join(' ');
    }
    return true;
  }

  // ── Teleporter ─────────────────────────────────────────────────────────────

  private async teleporter(job: SyncJob, run: SyncRun, dryRun: boolean): Promise<void> {
    const { fleet } = this.deps;
    const source = job.source;
    if (!source) throw new Error('Teleporter jobs need a source instance.');
    const configured = this.participants(job).filter((i) => i !== source);

    // Contact every participant before the first import, so the reachability
    // guard holds: imports run one by one and can't be undone.
    const unreachable: string[] = [];
    for (const r of await fleet.runAll((c) => c.getBlocking(), [source, ...configured])) {
      if (!r.ok) unreachable.push(r.instance);
    }
    const sourceDown = unreachable.includes(source);
    if (unreachable.length && (job.requireAllReachable || sourceDown)) {
      run.status = 'skipped';
      run.message = `Not run: ${unreachable.join(', ')} could not be reached${sourceDown ? ' (including the source)' : ''}.`;
      return;
    }
    const targets = configured.filter((t) => !unreachable.includes(t));
    if (unreachable.length) run.message = `${unreachable.join(', ')} skipped (unreachable).`;

    const gravityTables = Object.entries(job.teleporter.gravity)
      .filter(([, on]) => on)
      .map(([t]) => t);
    const parts = [
      job.teleporter.config && 'config',
      job.teleporter.dhcpLeases && 'DHCP leases',
      gravityTables.length && `gravity tables (${gravityTables.join(', ')})`,
    ].filter(Boolean);
    run.resources = [
      {
        resource: 'settings',
        upserts: targets.length,
        deletes: 0,
        conflicts: 0,
        perInstance: Object.fromEntries(targets.map((t) => [t, { upserts: 1, deletes: 0 }])),
        samples: targets.map((t) => `import ${parts.join(', ')} from ${source} into ${t}`),
      },
    ];
    if (dryRun) {
      run.message = [run.message, `Dry run: would import ${parts.join(', ')} from ${source} into ${targets.join(', ')}.`]
        .filter(Boolean)
        .join(' ');
      return;
    }
    if (targets.length === 0) {
      run.status = unreachable.length ? 'skipped' : 'no-changes';
      return;
    }
    if (!(await this.preRunBackup(job, targets, run))) return;
    const zip = await fleet.get(source).exportTeleporter();
    const results = await fleet.runSequentialLocked(
      (c) =>
        c.importTeleporter(zip, {
          config: job.teleporter.config,
          dhcp_leases: job.teleporter.dhcpLeases,
          gravity: job.teleporter.gravity,
        }),
      targets,
      { healthCheck: true }
    );
    for (const r of results) if (!r.ok) run.errors.push({ instance: r.instance, error: r.error });
    if (gravityTables.length && job.gravity !== 'never') {
      for (const r of results.filter((x) => x.ok)) {
        try {
          await runGravity(fleet, r.instance);
          run.gravity.push(r.instance);
        } catch (err) {
          const e = errorResult(r.instance, err);
          run.errors.push({ instance: r.instance, resource: 'gravity', error: e.ok ? 'failed' : e.error });
        }
      }
    }
    run.status = run.errors.length ? (run.errors.length < targets.length ? 'partial' : 'failed') : 'ok';
  }
}

function stateName(jobId: string): string {
  return `sync-state-${jobId}`;
}

function finalStatus(changes: number, errors: number): SyncRun['status'] {
  if (errors) return changes > 0 && errors < changes ? 'partial' : 'failed';
  return changes === 0 ? 'no-changes' : 'ok';
}

// The two-way baseline after a successful run of one resource: the agreed
// state, plus what each instance holds. Instances that weren't reachable keep
// the snapshot of their last run; instances no longer in the job are dropped.
// Instances whose snapshot equals the agreed state are listed as participants
// instead of being stored twice.
function nextBaseline(p: ResourcePlan, previous: Baseline | null, members: string[]): Baseline {
  const hashes = p.plan.result;
  const states = new Map(Object.entries(p.plan.states ?? {}));
  const participants: string[] = [];
  const snapshots: Record<string, Record<string, string>> = {};
  for (const name of members) {
    const snap = states.get(name) ?? snapshotOf(previous, name);
    if (!snap) continue;
    if (sameHashes(snap, hashes)) participants.push(name);
    else setOwn(snapshots, name, snap);
  }
  return Object.keys(snapshots).length ? { participants, hashes, snapshots } : { participants, hashes };
}

function sameHashes(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  const mb = new Map(Object.entries(b));
  return ka.every((k) => mb.get(k) === own(a, k));
}

function summarize(rp: ResourcePlan): SyncResourceSummary {
  const perInstance: Record<string, { upserts: number; deletes: number }> = {};
  const samples: string[] = [];
  let upserts = 0;
  let deletes = 0;
  for (const o of rp.plan.ops) {
    const slot = own(perInstance, o.instance) ?? { upserts: 0, deletes: 0 };
    if (o.op === 'upsert') {
      slot.upserts++;
      upserts++;
    } else {
      slot.deletes++;
      deletes++;
    }
    setOwn(perInstance, o.instance, slot);
    if (samples.length < MAX_SAMPLES) {
      samples.push(o.op === 'upsert' ? `copy ${o.key} from ${o.from} to ${o.instance}` : `delete ${o.key} on ${o.instance}`);
    }
  }
  return { resource: rp.resource, upserts, deletes, conflicts: rp.plan.conflicts.length, perInstance, samples };
}

// Runs gravity on one instance and waits for it to finish. The update streams
// its output; reading it to the end is what tells us it finished, and whether
// it failed after starting.
async function runGravity(fleet: Fleet, name: string): Promise<void> {
  const res = await fleet.get(name).runGravity();
  try {
    await readGravityOutput(res);
  } catch (err) {
    if (err instanceof GravityFailedError) throw new Error(`Gravity update on ${name} failed (see its gravity output)`, { cause: err });
    throw new Error(`Gravity update on ${name} was interrupted: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}
