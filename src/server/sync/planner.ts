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
  // The agreed state after the last run: key → hash.
  hashes: Record<string, string>;
  // Per instance, what it held after the last run it took part in. An
  // instance that missed later runs (unreachable) keeps its older snapshot,
  // so on its return its stale entries aren't mistaken for edits. Baselines
  // without snapshots (older versions) use `hashes` for every participant.
  snapshots?: Record<string, Record<string, string>>;
}

// What an instance held after the last run it took part in; undefined for an
// instance the baseline doesn't know (new, or never synced).
export function snapshotOf(baseline: Baseline | null, name: string): Record<string, string> | undefined {
  if (!baseline) return undefined;
  const snap = baseline.snapshots ? new Map(Object.entries(baseline.snapshots)).get(name) : undefined;
  if (snap) return snap;
  return baseline.participants.includes(name) ? baseline.hashes : undefined;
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
  // Two-way: what each instance holds once the plan is applied (its next
  // snapshot).
  states?: Record<string, Record<string, string>>;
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

interface KeyState {
  name: string;
  entry: PlanEntry | undefined;
  // The hash this instance held at its last sync (undefined: it didn't hold
  // the key). `known` is false for an instance outside the baseline.
  snap: string | undefined;
  known: boolean;
}

type Held = KeyState & { entry: PlanEntry };

// Two-way: every instance's changes since *its own* last sync spread to the
// others.
//  - An entry changed on exactly one side wins without any conflict rule.
//  - Competing changes are resolved by `conflict` (newest / preferred). An
//    instance that missed runs and changed an entry the fleet changed in the
//    meantime competes with the fleet's version.
//  - A deletion propagates only if nobody else changed the entry (also not
//    while the deleting instance was away).
//  - An instance that missed runs (unreachable) is compared with what it held
//    then: what it still holds unchanged is stale, not an edit, so the fleet's
//    later edits and deletions reach it.
//  - An instance that wasn't part of the baseline never implies a deletion.
//  - An instance that kept only a small part of what it held at its last
//    sync (reflashed Pi, recreated container, restored old backup) is treated
//    as *reset*: like a new instance it gets everything back, and what it
//    lost deletes nothing elsewhere. Tuned by resetBelow / resetMinEntries.
//  - Without a baseline (first run) the result is the union.
export function planTwoWay(views: InstanceView[], baseline: Baseline | null, opts: TwoWayOptions): Plan {
  const agreed = new Map(Object.entries(baseline?.hashes ?? {}));
  const resetBelow = opts.resetBelow ?? 0.2;
  const resetMin = opts.resetMinEntries ?? 3;
  const resets = new Set<string>();
  const snaps = new Map<string, Map<string, string>>();
  for (const v of views) {
    const snap = snapshotOf(baseline, v.name);
    if (!snap) continue;
    const m = new Map(Object.entries(snap));
    if (m.size >= resetMin && resetBelow > 0) {
      const kept = [...m.keys()].filter((k) => v.entries.has(k)).length;
      if (kept / m.size <= resetBelow) {
        resets.add(v.name);
        continue;
      }
    }
    snaps.set(v.name, m);
  }
  const keys = new Set<string>(agreed.keys());
  for (const m of snaps.values()) for (const k of m.keys()) keys.add(k);
  for (const v of views) for (const k of v.entries.keys()) keys.add(k);

  const ops: SyncOp[] = [];
  const conflicts: Conflict[] = [];
  const result = new Map<string, string>();
  const states = new Map<string, Map<string, string>>(views.map((v) => [v.name, new Map<string, string>()]));
  let deletions = 0;

  for (const key of [...keys].sort()) {
    const base = agreed.get(key);
    const ks: KeyState[] = views.map((v) => {
      const snap = snaps.get(v.name);
      return { name: v.name, entry: v.entries.get(key), snap: snap?.get(key), known: snap !== undefined };
    });
    const changedHere = (s: KeyState) => !s.known || s.entry?.hash !== s.snap;
    // Versions that differ from what their instance last synced and from the
    // agreed state: candidates for the new state.
    const competing: Held[] = ks.filter((s): s is Held => s.entry !== undefined && changedHere(s) && s.entry.hash !== base);
    // An instance that missed runs changed an entry the fleet has changed
    // since: the fleet's version competes too.
    if (base !== undefined && competing.some((s) => s.known && s.snap !== base)) {
      for (const s of ks) {
        if (s.entry?.hash === base && !changedHere(s)) competing.push(s as Held);
      }
    }
    const deleters = ks.filter((s) => s.known && s.snap !== undefined && s.entry === undefined);
    const modified = ks.some((s) => s.known && s.snap !== undefined && s.entry !== undefined && s.entry.hash !== s.snap);
    const cleanDeletion = deleters.length > 0 && deleters.every((s) => s.snap === base) && !modified;

    // desired: a hash and an instance holding it now; null = delete
    // everywhere; undefined = leave the key alone (nobody reachable holds the
    // agreed version, so there is nothing to copy).
    let desired: { hash: string; from: string } | null | undefined;
    if (competing.length > 0) {
      const distinct = new Set(competing.map((c) => c.entry.hash));
      if (distinct.size === 1) {
        const only = competing.at(0);
        desired = only ? { hash: only.entry.hash, from: only.name } : undefined;
      } else {
        const winner = pickWinner(competing, opts);
        const holder = competing.find((c) => c.name === winner.name);
        desired = holder ? { hash: holder.entry.hash, from: holder.name } : undefined;
        conflicts.push({ key, winner: winner.name, versions: competing.map((c) => c.name), rule: winner.rule });
      }
    } else if (cleanDeletion && opts.deletions === 'propagate') {
      desired = null;
    } else if (base !== undefined) {
      const holder = ks.find((s) => s.entry?.hash === base);
      desired = holder ? { hash: base, from: holder.name } : undefined;
    } else if (opts.deletions === 'propagate') {
      // Not in the agreed state and nobody added it: deleted by the fleet
      // while the instances still holding it were away.
      desired = ks.some((s) => s.entry) ? null : undefined;
    } else {
      const holder = ks.find((s) => s.entry);
      desired = holder?.entry ? { hash: holder.entry.hash, from: holder.name } : undefined;
    }

    for (const s of ks) {
      const state = states.get(s.name);
      if (desired === undefined) {
        if (s.entry) state?.set(key, s.entry.hash);
      } else if (desired === null) {
        if (s.entry) {
          ops.push({ op: 'delete', instance: s.name, key });
          deletions++;
        }
      } else {
        if (!s.entry || s.entry.hash !== desired.hash) ops.push({ op: 'upsert', instance: s.name, key, from: desired.from });
        state?.set(key, desired.hash);
      }
    }
    if (desired) result.set(key, desired.hash);
    else if (desired === undefined && base !== undefined) result.set(key, base);
  }

  return {
    ops,
    conflicts,
    deletions,
    result: Object.fromEntries(result),
    resets: [...resets],
    states: Object.fromEntries([...states].map(([n, m]) => [n, Object.fromEntries(m)])),
  };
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
      // Only an actual deletion can be a wipe: an instance that simply has no
      // entries of this kind (and loses none) is not one.
      if (del > 0 && del >= floor && del === v.entries.size) {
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
