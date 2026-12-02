// Merges per-instance statistics into combined numbers.

import { own, setOwn } from '../../shared/safe.js';
import type { CombinedStats, CountItem, HistoryPoint } from '../../shared/types.js';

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
