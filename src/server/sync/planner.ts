// Pure sync planning: given what each instance holds (and, for two-way, what
// the fleet looked like after the last successful run), work out which
// entries to write or delete where. No I/O here, so the rules are testable.

export interface PlanEntry {
  key: string;
  // Hash of the compared fields; equal hashes mean "the same entry".
  hash: string;
  // Pi-hole's date_modified (epoch seconds) where the resource has one.
  modified?: number;
}

export interface InstanceView {
  name: string;
  entries: ReadonlyMap<string, PlanEntry>;
}

export interface Baseline {
  // Instances that took part in the run that produced this baseline.
  participants: string[];
  // key → hash of every entry the fleet held after that run.
  hashes: Record<string, string>;
}

export type SyncOp =
  | { op: 'upsert'; instance: string; key: string; from: string }
  | { op: 'delete'; instance: string; key: string };

export interface Conflict {
  key: string;
  winner: string;
  versions: string[]; // instances holding competing versions
  rule: 'newest' | 'prefer';
}

export interface Plan {
  ops: SyncOp[];
  conflicts: Conflict[];
  deletions: number;
  // Desired fleet state after the plan: key → hash (for the next baseline).
  result: Record<string, string>;
  // Two-way: instances treated as reset (see planTwoWay).
  resets?: string[];
}

export interface TwoWayOptions {
  deletions: 'propagate' | 'never';
  conflict: 'newest' | 'prefer';
  // Preference order for 'prefer' and as the tie-breaker for 'newest'.
  preference: string[];
  // Reset detection: an instance keeping this fraction (0–1) or less of the
  // last synced entries is treated as reset (default 0.2; 0 disables)…
  resetBelow?: number;
  // …when the last sync had at least this many entries (default 3).
  resetMinEntries?: number;
}

type Status = 'unchanged' | 'modified' | 'added' | 'deleted' | 'absent' | 'new-present' | 'new-absent';

function rank(preference: string[], name: string): number {
  const i = preference.indexOf(name);
  return i === -1 ? Number.MAX_SAFE_INTEGER : i;
}

function pickWinner(
  holders: { name: string; entry: PlanEntry }[],
  opts: TwoWayOptions
): { name: string; rule: 'newest' | 'prefer' } {
  const byPreference = [...holders].sort(
    (a, b) => rank(opts.preference, a.name) - rank(opts.preference, b.name) || a.name.localeCompare(b.name)
  );
  if (opts.conflict === 'newest') {
    const dated = byPreference.filter((h) => typeof h.entry.modified === 'number');
    if (dated.length === holders.length && dated.length > 0) {
      const newest = dated.reduce((best, h) => ((h.entry.modified ?? 0) > (best.entry.modified ?? 0) ? h : best));
      return { name: newest.name, rule: 'newest' };
    }
    // Some versions have no timestamp (e.g. DNS records): fall back to preference.
  }
  const first = byPreference.at(0);
  return { name: first?.name ?? '', rule: 'prefer' };
}

// Two-way: every instance's changes since the baseline spread to the others.
//  - An entry changed on exactly one side wins without any conflict rule.
//  - Competing changes are resolved by `conflict` (newest / preferred).
//  - A deletion propagates only if no other instance modified the entry; an
//    instance that wasn't part of the baseline never implies a deletion.
//  - An instance that kept only a small part of what it held at the last
//    sync (reflashed Pi, recreated container, restored old backup) is treated
//    as *reset*: like a new instance it gets everything back, and what it
//    lost deletes nothing elsewhere. Tuned by resetBelow / resetMinEntries.
//  - Without a baseline (first run) the result is the union.
export function planTwoWay(views: InstanceView[], baseline: Baseline | null, opts: TwoWayOptions): Plan {
  const baseHashes = new Map(Object.entries(baseline?.hashes ?? {}));
  const resetBelow = opts.resetBelow ?? 0.2;
  const resetMin = opts.resetMinEntries ?? 3;
  const resets = new Set<string>();
  if (baseHashes.size >= resetMin && resetBelow > 0) {
    for (const v of views) {
      if (!(baseline?.participants ?? []).includes(v.name)) continue;
      const kept = [...baseHashes.keys()].filter((k) => v.entries.has(k)).length;
      if (kept / baseHashes.size <= resetBelow) resets.add(v.name);
    }
  }
  const participants = new Set((baseline?.participants ?? []).filter((p) => !resets.has(p)));
  const keys = new Set<string>(baseHashes.keys());
  for (const v of views) for (const k of v.entries.keys()) keys.add(k);

  const ops: SyncOp[] = [];
  const conflicts: Conflict[] = [];
  const result = new Map<string, string>();
  let deletions = 0;

  for (const key of [...keys].sort()) {
    const base = baseHashes.get(key);
    const statuses = views.map((v) => {
      const entry = v.entries.get(key);
      let status: Status;
      if (!participants.has(v.name)) status = entry ? 'new-present' : 'new-absent';
      else if (base === undefined) status = entry ? 'added' : 'absent';
      else if (!entry) status = 'deleted';
      else status = entry.hash === base ? 'unchanged' : 'modified';
      return { name: v.name, entry, status };
    });

    // Versions that differ from the baseline and could become the new state.
    const changed = statuses.filter(
      (s): s is typeof s & { entry: PlanEntry } =>
        s.entry !== undefined && (s.status === 'modified' || s.status === 'added' || s.status === 'new-present') && s.entry.hash !== base
    );
    const deleted = statuses.some((s) => s.status === 'deleted');
    const modifiedSomewhere = statuses.some((s) => s.status === 'modified');

    let desired: { hash: string; from: string } | null;
    if (deleted && !modifiedSomewhere && changed.length === 0 && opts.deletions === 'propagate') {
      desired = null; // delete everywhere
    } else if (changed.length === 0) {
      const holder = statuses.find((s) => s.entry);
      desired = holder?.entry ? { hash: holder.entry.hash, from: holder.name } : null;
    } else {
      const distinct = new Map<string, typeof changed>();
      for (const c of changed) distinct.set(c.entry.hash, [...(distinct.get(c.entry.hash) ?? []), c]);
      if (distinct.size === 1) {
        const only = changed.at(0);
        desired = only ? { hash: only.entry.hash, from: only.name } : null;
      } else {
        const winner = pickWinner(changed, opts);
        const holder = changed.find((c) => c.name === winner.name);
        desired = holder ? { hash: holder.entry.hash, from: holder.name } : null;
        conflicts.push({ key, winner: winner.name, versions: changed.map((c) => c.name), rule: winner.rule });
      }
    }

    for (const s of statuses) {
      if (desired === null) {
        if (s.entry) {
          ops.push({ op: 'delete', instance: s.name, key });
          deletions++;
        }
      } else if (!s.entry || s.entry.hash !== desired.hash) {
        ops.push({ op: 'upsert', instance: s.name, key, from: desired.from });
      }
    }
    if (desired) result.set(key, desired.hash);
  }

  return { ops, conflicts, deletions, result: Object.fromEntries(result), resets: [...resets] };
}

// One-way: targets mirror the source (deleting extras only when allowed).
export function planOneWay(
  source: InstanceView,
  targets: InstanceView[],
  deletionsMode: 'propagate' | 'never'
): Plan {
  const ops: SyncOp[] = [];
  let deletions = 0;
  for (const t of targets) {
    for (const [key, entry] of source.entries) {
      const cur = t.entries.get(key);
      if (!cur || cur.hash !== entry.hash) ops.push({ op: 'upsert', instance: t.name, key, from: source.name });
    }
    if (deletionsMode === 'propagate') {
      for (const key of t.entries.keys()) {
        if (!source.entries.has(key)) {
          ops.push({ op: 'delete', instance: t.name, key });
          deletions++;
        }
      }
    }
  }
  const result = Object.fromEntries([...source.entries].map(([k, e]) => [k, e.hash]));
  return { ops, conflicts: [], deletions, result };
}

export interface DeletionLimit {
  // Abort when a run would delete more than this many entries in total…
  maxCount?: number;
  // …or more than this fraction (0–1) of the entries an instance holds…
  maxFraction?: number;
  // …counting the fraction only once at least this many entries would go
  // (so tidying a two-entry list isn't blocked). Default 3.
  fractionFloor?: number;
  // Allow a run to remove *every* entry of a kind from an instance. Off by
  // default: that is almost always an empty source, not an intention.
  allowWipe?: boolean;
}

// Returns a reason when the plan exceeds the configured deletion limit.
export function exceedsDeletionLimit(plan: Plan, views: InstanceView[], limit: DeletionLimit): string | null {
  const floor = limit.fractionFloor ?? 3;
  if (!limit.allowWipe) {
    for (const v of views) {
      const del = plan.ops.filter((o) => o.op === 'delete' && o.instance === v.name).length;
      if (del >= floor && del === v.entries.size) {
        return `would delete all ${del} entries on ${v.name} (the source may be empty; allow it with deletionLimit.allowWipe)`;
      }
    }
  }
  if (limit.maxCount !== undefined && plan.deletions > limit.maxCount) {
    return `would delete ${plan.deletions} entries (limit ${limit.maxCount})`;
  }
  if (limit.maxFraction !== undefined) {
    for (const v of views) {
      const del = plan.ops.filter((o) => o.op === 'delete' && o.instance === v.name).length;
      if (del >= floor && v.entries.size > 0 && del / v.entries.size > limit.maxFraction) {
        return `would delete ${del} of ${v.entries.size} entries on ${v.name} (limit ${Math.round(limit.maxFraction * 100)}%)`;
      }
    }
  }
  return null;
}
