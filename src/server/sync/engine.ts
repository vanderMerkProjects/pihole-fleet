// Runs a sync job: read every participant, plan per resource, check the
// deletion limit, then write in dependency order (group additions, entries,
// DNS records, group removals), followed by settings and gravity. Every run —
// dry or real — holds the fleet-wide rolling lock, so runs never overlap with
// each other or with settings changes and DNS restarts.

import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { AuditLog } from '../audit.js';
import type { AppConfig } from '../config.js';
import { isIgnored, isSecretPath } from '../fleet/diff.js';
import { errorResult, type Fleet } from '../fleet/fleet.js';
import { applySettingsPlanLocked, planSettings, readFlatConfig, type SettingChange } from '../fleet/settings.js';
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
import { type Baseline, exceedsDeletionLimit, type InstanceView, type Plan, planOneWay, planTwoWay } from './planner.js';
import { handlerFor, keyFilter, type SyncItem } from './resources.js';
import { field, own, setOwn } from '../../shared/safe.js';

type Reads = Map<string, Map<string, SyncItem>>; // instance → key → item

interface ResourcePlan {
  resource: SyncResource;
  reads: Reads;
  plan: Plan;
  participants: string[];
}

type BaselineDoc = Partial<Record<SyncResource, Baseline>>;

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

  // Always a fresh array: callers may extend it without touching the job.
  private participants(job: SyncJob): string[] {
    return job.instances.length ? [...job.instances] : this.deps.fleet.names();
  }

  // ── List resources, DNS records, settings ──────────────────────────────────

  private async entries(job: SyncJob, run: SyncRun, dryRun: boolean): Promise<void> {
    const { fleet, store } = this.deps;
    if (job.mode === 'two-way' && !store) {
      throw new Error('Two-way sync remembers the last synced state and needs DATA_DIR to be set to a writable directory.');
    }
    const participants = this.participants(job);
    if (job.mode === 'one-way' && job.source && !participants.includes(job.source)) participants.push(job.source);
    const resources = SYNC_RESOURCES.filter((r) => field(job.resources, r).enabled);

    // Read everything first.
    const allReads = new Map<SyncResource, Reads>();
    const unreachable = new Set<string>();
    for (const resource of resources) {
      const reads: Reads = new Map();
      for (const res of await fleet.runAll((c) => handlerFor(resource).read(c), participants)) {
        if (res.ok) reads.set(res.instance, res.data);
        else {
          unreachable.add(res.instance);
          run.errors.push({ instance: res.instance, resource, error: res.error });
        }
      }
      allReads.set(resource, reads);
    }
    if (unreachable.size && (job.requireAllReachable || (job.source && unreachable.has(job.source)))) {
      run.status = 'skipped';
      run.message = `Not run: ${[...unreachable].join(', ')} could not be read${
        job.source && unreachable.has(job.source) ? ' (including the source)' : ''
      }.`;
      return;
    }
    const active = participants.filter((p) => !unreachable.has(p));
    run.errors = []; // unreachable instances are reported via the message below
    if (unreachable.size) run.message = `${[...unreachable].join(', ')} skipped (unreachable).`;

    // Plan per resource.
    const baselines: BaselineDoc = store && job.mode === 'two-way' ? await store.read<BaselineDoc>(stateName(job.id), {}) : {};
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
        plan = planTwoWay(views, field(baselines, resource) ?? null, {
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
      const tooMany = exceedsDeletionLimit(plan, views, job.deletionLimit);
      if (tooMany) {
        run.status = 'aborted';
        run.message = `Stopped before writing anything: ${resource} ${tooMany}. Raise the job's deletion limit if this is intended.`;
        run.resources = plans.map(summarize).concat(summarize({ resource, reads, plan, participants: active }));
        return;
      }
      plans.push({ resource, reads, plan, participants: active });
    }
    run.resources = plans.map(summarize);
    if (notes.length) run.message = [run.message, ...notes].filter(Boolean).join(' ');

    // Settings plan (always one-way from a settings source).
    const settingsWork = job.settings.enabled ? await this.planSettingsForJob(job, active, run) : null;

    const changes = plans.reduce((n, p) => n + p.plan.ops.length, 0) + (settingsWork?.count ?? 0);
    if (dryRun) {
      run.status = changes === 0 ? 'no-changes' : 'ok';
      run.message = [run.message, changes === 0 ? 'Dry run: nothing to change.' : `Dry run: ${changes} change(s) would be made.`]
        .filter(Boolean)
        .join(' ');
      return;
    }

    // Back up what this run will change, before changing anything.
    const changing = new Set<string>();
    for (const p of plans) for (const o of p.plan.ops) changing.add(o.instance);
    for (const [inst, list] of Object.entries(settingsWork?.plan.perInstance ?? {})) if (list.length) changing.add(inst);
    if (!(await this.preRunBackup(job, [...changing], run))) return;

    // Write: group additions first (entries reference groups), group removals last.
    const listsChanged = new Set<string>();
    const order: { resource: SyncResource; phase: 'upserts' | 'deletes' | 'all' }[] = [
      { resource: 'groups', phase: 'upserts' },
      ...(['domains', 'lists', 'clients', 'dnsHosts', 'dnsCnames'] as const).map((resource) => ({ resource, phase: 'all' as const })),
      { resource: 'groups', phase: 'deletes' },
    ];
    for (const step of order) {
      const rp = plans.find((p) => p.resource === step.resource);
      if (!rp) continue;
      const touched = await this.execute(rp, step.phase, run);
      if (step.resource === 'lists') for (const i of touched) listsChanged.add(i);
    }

    if (settingsWork) {
      const results = await applySettingsPlanLocked(fleet, settingsWork.plan, settingsWork.targets);
      for (const r of results) if (!r.ok) run.errors.push({ instance: r.instance, resource: 'settings', error: r.error });
    }

    // Gravity
    const gravityTargets =
      job.gravity === 'always' ? active : job.gravity === 'on-adlist-change' ? active.filter((i) => listsChanged.has(i)) : [];
    for (const name of gravityTargets) {
      try {
        await runGravity(fleet, name);
        run.gravity.push(name);
      } catch (err) {
        const e = errorResult(name, err);
        run.errors.push({ instance: name, resource: 'gravity', error: e.ok ? 'failed' : e.error });
      }
    }

    // Remember the synced state for two-way, per resource, for every resource
    // whose writes all succeeded (a settings or gravity problem must not keep
    // the list state from being saved, or deletions would never settle).
    if (job.mode === 'two-way' && store) {
      const next: BaselineDoc = { ...baselines };
      let changed = false;
      for (const p of plans) {
        if (run.errors.some((e) => e.resource === p.resource)) continue;
        setOwn(next, p.resource, { participants: p.participants, hashes: p.plan.result });
        changed = true;
      }
      if (changed) await store.write(stateName(job.id), next);
    }

    if (run.errors.length) run.status = changes > 0 && run.errors.length < changes ? 'partial' : 'failed';
    else run.status = changes === 0 ? 'no-changes' : 'ok';
  }

  // Executes one resource's ops (or one phase of them) per instance.
  private async execute(rp: ResourcePlan, phase: 'upserts' | 'deletes' | 'all', run: SyncRun): Promise<string[]> {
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
    const names = [...byInstance.keys()];
    if (!names.length) return [];
    const work = (c: Parameters<typeof handler.apply>[0]) => {
      const slot = byInstance.get(c.name) ?? { upserts: [], deletes: [] };
      return handler.apply(c, slot.upserts, slot.deletes);
    };
    const results = handler.rolling
      ? await this.deps.fleet.runSequentialLocked(work, names, { healthCheck: true })
      : await this.deps.fleet.runAll(work, names);
    const ok: string[] = [];
    for (const r of results) {
      if (r.ok) ok.push(r.instance);
      else run.errors.push({ instance: r.instance, resource: rp.resource, error: r.error });
    }
    return ok;
  }

  private async planSettingsForJob(job: SyncJob, active: string[], run: SyncRun) {
    const source = job.settings.source ?? job.source;
    if (!source) {
      run.errors.push({ resource: 'settings', error: 'Settings sync needs a settings source instance.' });
      return null;
    }
    if (!active.includes(source)) {
      run.errors.push({ resource: 'settings', error: `Settings source ${source} is not reachable.` });
      return null;
    }
    if (job.settings.include.length === 0) {
      run.errors.push({
        resource: 'settings',
        error: 'Settings sync is on but no settings are selected: add include patterns such as dns.upstreams or dns.*.',
      });
      return null;
    }
    const targets = active.filter((i) => i !== source);
    const { flat } = await readFlatConfig(this.deps.fleet, [source]);
    const items = new Map(Object.entries(flat)).get(source) ?? new Map();
    const filter = keyFilter(job.settings.include, job.settings.exclude);
    const changes: SettingChange[] = [...items.keys()]
      .filter(
        (path) =>
          filter(path) &&
          !isSecretPath(path) &&
          !NEVER_SYNCED_SETTINGS.has(path) &&
          !isIgnored(path, this.deps.cfg.settingsDiff.ignore)
      )
      .map((path) => ({ path, fromInstance: source }));
    const plan = await planSettings(this.deps.fleet, changes, targets);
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
    return { plan, targets, count };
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
    const targets = this.participants(job).filter((i) => i !== source);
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
      run.message = `Dry run: would import ${parts.join(', ')} from ${source} into ${targets.join(', ')}.`;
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

// Runs gravity on one instance and waits for it to finish.
async function runGravity(fleet: Fleet, name: string): Promise<void> {
  const res = await fleet.get(name).runGravity();
  if (res.body) {
    for await (const chunk of Readable.fromWeb(res.body as NodeReadableStream)) void chunk;
  }
}
