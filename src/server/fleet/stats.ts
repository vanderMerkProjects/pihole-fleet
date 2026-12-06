// Merges per-instance statistics into combined numbers.

import { own, setOwn } from '../../shared/safe.js';
import type { ClientActivity, ClientActivityPoint, CombinedStats, CountItem, HistoryPoint } from '../../shared/types.js';

type Raw = Record<string, unknown>;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? (v as Raw[]) : []);

export interface NormalizedSummary {
  queries: number;
  blocked: number;
  forwarded: number | null;
  cached: number | null;
  activeClients: number | null;
}

// Accepts both /stats/summary and /stats/database/summary shapes.
export function normalizeSummary(s: Raw): NormalizedSummary {
  if ('sum_queries' in s) {
    return {
      queries: num(s.sum_queries),
      blocked: num(s.sum_blocked),
      forwarded: null,
      cached: null,
      activeClients: typeof s.total_clients === 'number' ? s.total_clients : null,
    };
  }
  const q = obj(s.queries);
  const c = obj(s.clients);
  return {
    queries: num(q.total),
    blocked: num(q.blocked),
    forwarded: typeof q.forwarded === 'number' ? q.forwarded : null,
    cached: typeof q.cached === 'number' ? q.cached : null,
    activeClients: typeof c.active === 'number' ? c.active : null,
  };
}

const pct = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 10000) / 100 : 0);

export function mergeTotals(perInstance: Record<string, NormalizedSummary>): CombinedStats['totals'] {
  const entries = Object.entries(perInstance);
  const sumNullable = (pick: (s: NormalizedSummary) => number | null) => {
    const vals = entries.map(([, s]) => pick(s));
    return vals.every((v) => v === null) ? null : vals.reduce<number>((a, v) => a + (v ?? 0), 0);
  };
  const queries = entries.reduce((a, [, s]) => a + s.queries, 0);
  const blocked = entries.reduce((a, [, s]) => a + s.blocked, 0);
  return {
    queries,
    blocked,
    percentBlocked: pct(blocked, queries),
    forwarded: sumNullable((s) => s.forwarded),
    cached: sumNullable((s) => s.cached),
    activeClients: sumNullable((s) => s.activeClients),
    perInstance: Object.fromEntries(
      entries.map(([i, s]) => [i, { queries: s.queries, blocked: s.blocked, percentBlocked: pct(s.blocked, s.queries) }])
    ),
  };
}

// Sums counts of the same key across instances and returns the top `limit`.
export function mergeCounts(
  perInstance: Record<string, Raw>,
  listField: string,
  keyOf: (item: Raw) => string,
  labelOf: (item: Raw) => string,
  limit: number
): CountItem[] {
  const merged = new Map<string, CountItem>();
  for (const [inst, data] of Object.entries(perInstance)) {
    for (const item of arr(own(data, listField))) {
      const key = keyOf(item);
      let m = merged.get(key);
      if (!m) {
        m = { key, label: labelOf(item), count: 0, perInstance: {} };
        merged.set(key, m);
      }
      const count = num(item.count);
      m.count += count;
      setOwn(m.perInstance, inst, (own(m.perInstance, inst) ?? 0) + count);
      // Prefer a real name over a bare IP when one instance knows it.
      const label = labelOf(item);
      if (label !== key && m.label === key) m.label = label;
    }
  }
  return [...merged.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)).slice(0, limit);
}

export const domainKeyOf = (i: Raw) => String(i.domain ?? '');
export const clientKeyOf = (i: Raw) => String(i.ip ?? i.name ?? '');
export const clientLabelOf = (i: Raw) => (i.name ? String(i.name) : String(i.ip ?? ''));
export const upstreamKeyOf = (i: Raw) => `${String(i.ip ?? i.name ?? '')}#${num(i.port)}`;
export const upstreamLabelOf = (i: Raw) => {
  const name = i.name ? String(i.name) : String(i.ip ?? '');
  const port = num(i.port);
  // Pi-hole reports blocklist/cache pseudo-upstreams with port -1.
  return port > 0 ? `${name}#${port}` : name;
};

export function mergeHistory(perInstance: Record<string, Raw>): HistoryPoint[] {
  const byTs = new Map<number, HistoryPoint>();
  for (const [inst, data] of Object.entries(perInstance)) {
    for (const p of arr(data.history)) {
      const ts = num(p.timestamp);
      let h = byTs.get(ts);
      if (!h) {
        h = { timestamp: ts, total: 0, blocked: 0, cached: 0, forwarded: 0, perInstance: {} };
        byTs.set(ts, h);
      }
      h.total += num(p.total);
      h.blocked += num(p.blocked);
      h.cached += num(p.cached);
      h.forwarded += num(p.forwarded);
      setOwn(h.perInstance, inst, { total: num(p.total), blocked: num(p.blocked) });
    }
  }
  return [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export const RANGES: Record<string, number | null> = {
  '24h': null, // live in-memory data
  '7d': 7 * 86400,
  '30d': 30 * 86400,
  '90d': 90 * 86400,
};

// ── Client activity and query types ─────────────────────────────────────────
// These parsers are strict: a response without the expected list is a bad
// response (and the instance is reported as failing), never "no queries".

const isRecord = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function bad(what: string): never {
  throw new Error(`Bad response from Pi-hole: ${what}`);
}

// /stats/query_types and /stats/database/query_types: { types: { A: n, … } }.
export function parseQueryTypes(raw: Raw): Map<string, number> {
  const types = raw.types;
  if (!isRecord(types)) bad('no query types');
  const out = new Map<string, number>();
  for (const [type, count] of Object.entries(types)) {
    if (!isCount(count)) bad(`query type ${type} has no count`);
    out.set(type, count);
  }
  return out;
}

export function mergeQueryTypes(perInstance: Record<string, Map<string, number>>): CountItem[] {
  const merged = new Map<string, CountItem>();
  for (const [inst, types] of Object.entries(perInstance)) {
    for (const [type, count] of types) {
      let m = merged.get(type);
      if (!m) {
        m = { key: type, label: type, count: 0, perInstance: {} };
        merged.set(type, m);
      }
      m.count += count;
      setOwn(m.perInstance, inst, (own(m.perInstance, inst) ?? 0) + count);
    }
  }
  return [...merged.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

// The key the live endpoint uses for clients beyond its N; requested with N=0
// it is always 0, but it is still sent.
const OTHERS_KEY = 'others';

export interface ParsedClientHistory {
  // Client address → name ('' when unknown).
  names: Map<string, string>;
  slots: { timestamp: number; counts: Map<string, number> }[];
}

// /history/clients and /history/database/clients:
// { history: [{ timestamp, data: { <ip>: n, … } }], clients: { <ip>: { name, total } } }.
// The database variant is newest first and only has slots with queries.
export function parseClientHistory(raw: Raw): ParsedClientHistory {
  const history = raw.history;
  const clients = raw.clients;
  if (!Array.isArray(history)) bad('no client history');
  if (!isRecord(clients)) bad('no client list');
  const names = new Map<string, string>();
  for (const [ip, c] of Object.entries(clients)) {
    if (ip === OTHERS_KEY) continue;
    names.set(ip, isRecord(c) && typeof c.name === 'string' ? c.name : '');
  }
  // Every client counted in the history is in the client list. FTL before
  // v6.8 keys its long-term client history by an internal id instead, which
  // cannot be matched to an address.
  const unnamed = (ip: string) => ip !== OTHERS_KEY && !names.has(ip);
  const slots = history.map((p: unknown) => {
    if (!isRecord(p) || !isCount(p.timestamp) || !isRecord(p.data)) bad('client history slot without timestamp or data');
    const counts = new Map<string, number>();
    for (const [ip, n] of Object.entries(p.data)) {
      if (!isCount(n)) bad(`client history count for ${ip} is not a number`);
      if (unnamed(ip)) {
        bad(`client history counts "${ip}", which its client list does not name (long-term client activity needs FTL v6.8 or later)`);
      }
      counts.set(ip, n);
    }
    return { timestamp: p.timestamp, counts };
  });
  return { names, slots };
}

// Folds every instance's client history into one: clients are matched by
// address across instances, the `limit` busiest are kept and the rest (plus
// the live endpoint's own "others") become "other clients". With a grid, slots
// are combined into `step`-second buckets from `from` to `until`, empty ones
// included; without one, the instances' own slots are kept.
export function mergeClientActivity(
  perInstance: Record<string, ParsedClientHistory>,
  limit: number,
  grid?: { from: number; until: number; step: number }
): ClientActivity {
  const bucketOf = (ts: number) => (grid ? Math.floor(ts / grid.step) * grid.step : ts);
  const totals = new Map<string, number>();
  const perClientInstance = new Map<string, Record<string, number>>();
  const names = new Map<string, string>();
  // bucket → client → count
  const buckets = new Map<number, Map<string, number>>();
  if (grid) {
    for (let t = bucketOf(grid.from); t <= bucketOf(grid.until); t += grid.step) buckets.set(t, new Map());
  }
  for (const [inst, parsed] of Object.entries(perInstance)) {
    for (const [ip, name] of parsed.names) {
      // Prefer a real name when one instance knows it.
      if (name && !names.get(ip)) names.set(ip, name);
    }
    for (const slot of parsed.slots) {
      const b = bucketOf(slot.timestamp);
      if (grid && !buckets.has(b)) continue; // outside the requested window
      let counts = buckets.get(b);
      if (!counts) {
        counts = new Map();
        buckets.set(b, counts);
      }
      for (const [ip, n] of slot.counts) {
        if (n === 0) continue;
        counts.set(ip, (counts.get(ip) ?? 0) + n);
        if (ip === OTHERS_KEY) continue;
        totals.set(ip, (totals.get(ip) ?? 0) + n);
        let pi = perClientInstance.get(ip);
        if (!pi) {
          pi = {};
          perClientInstance.set(ip, pi);
        }
        setOwn(pi, inst, (own(pi, inst) ?? 0) + n);
      }
    }
  }
  const top = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([ip]) => ip);
  const shown = new Set(top);
  const clients: CountItem[] = top.map((ip) => ({
    key: ip,
    label: names.get(ip) || ip,
    count: totals.get(ip) ?? 0,
    perInstance: perClientInstance.get(ip) ?? {},
  }));
  let othersTotal = 0;
  const history: ClientActivityPoint[] = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([timestamp, counts]) => {
      let others = 0;
      for (const [ip, n] of counts) if (!shown.has(ip)) others += n;
      othersTotal += others;
      return { timestamp, counts: top.map((ip) => counts.get(ip) ?? 0), others };
    });
  return { clients, others: othersTotal, step: grid?.step ?? null, history, errors: {} };
}

// Bucket size of the client activity chart per range, so a long range still
// draws a readable number of bars (Pi-hole's database slots are 10 minutes).
export const CLIENT_ACTIVITY_STEP: Record<string, number> = {
  '7d': 3600,
  '30d': 4 * 3600,
  '90d': 12 * 3600,
};
