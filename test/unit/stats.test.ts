import { describe, expect, it } from 'vitest';
import {
  clientKeyOf,
  clientLabelOf,
  domainKeyOf,
  mergeClientActivity,
  mergeCounts,
  mergeHistory,
  mergeQueryTypes,
  mergeTotals,
  normalizeSummary,
  parseClientHistory,
  parseQueryTypes,
  upstreamKeyOf,
  upstreamLabelOf,
} from '../../src/server/fleet/stats.js';

describe('stats merging', () => {
  it('normalizes live and database summaries', () => {
    expect(normalizeSummary({ queries: { total: 100, blocked: 20, forwarded: 50, cached: 30 }, clients: { active: 4 } })).toEqual({
      queries: 100,
      blocked: 20,
      forwarded: 50,
      cached: 30,
      activeClients: 4,
    });
    expect(normalizeSummary({ sum_queries: 1000, sum_blocked: 100, percent_blocked: 10, total_clients: 8 })).toEqual({
      queries: 1000,
      blocked: 100,
      forwarded: null,
      cached: null,
      activeClients: 8,
    });
  });

  it('sums totals and recomputes the percentage', () => {
    const t = mergeTotals({
      a: { queries: 100, blocked: 10, forwarded: 60, cached: 30, activeClients: 3 },
      b: { queries: 300, blocked: 90, forwarded: null, cached: null, activeClients: 5 },
    });
    expect(t.queries).toBe(400);
    expect(t.blocked).toBe(100);
    expect(t.percentBlocked).toBe(25);
    expect(t.forwarded).toBe(60);
    expect(t.activeClients).toBe(8);
    expect(t.perInstance.b?.percentBlocked).toBe(30);
  });

  it('merges top lists by key and keeps per-instance counts', () => {
    const merged = mergeCounts(
      {
        a: { domains: [{ domain: 'x.com', count: 5 }, { domain: 'y.com', count: 9 }] },
        b: { domains: [{ domain: 'x.com', count: 7 }] },
      },
      'domains',
      domainKeyOf,
      domainKeyOf,
      10
    );
    expect(merged.map((m) => [m.key, m.count])).toEqual([
      ['x.com', 12],
      ['y.com', 9],
    ]);
    expect(merged[0]?.perInstance).toEqual({ a: 5, b: 7 });
  });

  it('prefers a client name over an IP when one instance knows it', () => {
    const merged = mergeCounts(
      {
        a: { clients: [{ ip: '10.0.0.2', name: '', count: 1 }] },
        b: { clients: [{ ip: '10.0.0.2', name: 'laptop.lan', count: 2 }] },
      },
      'clients',
      clientKeyOf,
      clientLabelOf,
      10
    );
    expect(merged[0]?.label).toBe('laptop.lan');
  });

  it('labels upstreams with their port', () => {
    expect(upstreamKeyOf({ ip: '1.1.1.1', port: 53 })).toBe('1.1.1.1#53');
    expect(upstreamLabelOf({ ip: 'blocklist', name: 'blocklist', port: -1 })).toBe('blocklist');
  });

  it('merges history buckets by timestamp', () => {
    const h = mergeHistory({
      a: { history: [{ timestamp: 600, total: 10, blocked: 2, cached: 1, forwarded: 7 }] },
      b: {
        history: [
          { timestamp: 600, total: 5, blocked: 1, cached: 0, forwarded: 4 },
          { timestamp: 1200, total: 3, blocked: 0, cached: 0, forwarded: 3 },
        ],
      },
    });
    expect(h).toHaveLength(2);
    expect(h[0]).toMatchObject({ timestamp: 600, total: 15, blocked: 3 });
    expect(h[0]?.perInstance).toEqual({ a: { total: 10, blocked: 2 }, b: { total: 5, blocked: 1 } });
  });
});

describe('query types', () => {
  it('sums each type across instances, busiest first', () => {
    const merged = mergeQueryTypes({
      a: parseQueryTypes({ types: { A: 10, AAAA: 4, PTR: 0 } }),
      b: parseQueryTypes({ types: { A: 5, AAAA: 8, PTR: 0 }, took: 0.001 }),
    });
    expect(merged.map((t) => [t.key, t.count])).toEqual([
      ['A', 15],
      ['AAAA', 12],
      ['PTR', 0],
    ]);
    expect(merged[1]?.perInstance).toEqual({ a: 4, b: 8 });
  });

  it('treats a missing or broken type list as an error, not as zero', () => {
    expect(() => parseQueryTypes({})).toThrow(/no query types/);
    expect(() => parseQueryTypes({ types: [] })).toThrow(/no query types/);
    expect(() => parseQueryTypes({ types: { A: '3' } })).toThrow(/A has no count/);
  });
});

describe('client activity', () => {
  // Live shape: every slot, data keyed by address plus "others", names may be null.
  const live = (data: Record<string, number>[], clients: Record<string, string | null>) => ({
    history: data.map((d, i) => ({ timestamp: 300 + i * 600, data: { ...d, others: 0 } })),
    clients: Object.fromEntries(Object.entries(clients).map(([ip, name]) => [ip, { name, total: 0 }])),
  });

  it('treats missing lists as an error, and empty lists as no activity', () => {
    expect(() => parseClientHistory({ clients: {} })).toThrow(/no client history/);
    expect(() => parseClientHistory({ history: [] })).toThrow(/no client list/);
    expect(() => parseClientHistory({ history: [{ timestamp: 600 }], clients: {} })).toThrow(/without timestamp or data/);
    expect(() => parseClientHistory({ history: [{ timestamp: 600, data: { x: null } }], clients: {} })).toThrow(/not a number/);
    const empty = mergeClientActivity({ a: parseClientHistory({ history: [], clients: {} }) }, 6);
    expect(empty).toEqual({ clients: [], others: 0, step: null, history: [], errors: {} });
  });

  it('rejects long-term history keyed by internal client ids (FTL before v6.8)', () => {
    const old = {
      history: [{ timestamp: 3600.5, data: { '3': 2, '7': 1 } }],
      clients: { '10.0.0.1': { name: 'laptop', total: 2 }, '10.0.0.2': { name: '', total: 1 } },
    };
    expect(() => parseClientHistory(old)).toThrow(/does not name.*FTL v6\.8/);
  });

  it('matches clients by address across instances and keeps the busiest', () => {
    const merged = mergeClientActivity(
      {
        a: parseClientHistory(live([{ '10.0.0.1': 5, '10.0.0.2': 1 }, { '10.0.0.1': 2 }], { '10.0.0.1': null, '10.0.0.2': 'tv' })),
        b: parseClientHistory(live([{ '10.0.0.1': 1, '10.0.0.3': 4 }, { '10.0.0.3': 3 }], { '10.0.0.1': 'laptop', '10.0.0.3': '' })),
      },
      2
    );
    expect(merged.clients.map((c) => [c.key, c.label, c.count])).toEqual([
      ['10.0.0.1', 'laptop', 8],
      ['10.0.0.3', '10.0.0.3', 7],
    ]);
    expect(merged.clients[0]?.perInstance).toEqual({ a: 7, b: 1 });
    // 10.0.0.2 is folded into the other clients.
    expect(merged.others).toBe(1);
    expect(merged.history).toEqual([
      { timestamp: 300, counts: [6, 4], others: 1 },
      { timestamp: 900, counts: [2, 3], others: 0 },
    ]);
  });

  it('counts the live endpoint\'s own "others" as other clients', () => {
    const merged = mergeClientActivity(
      { a: parseClientHistory({ history: [{ timestamp: 300, data: { '10.0.0.1': 2, others: 3 } }], clients: { '10.0.0.1': { name: null, total: 2 }, others: { name: 'other clients', total: 3 } } }) },
      6
    );
    expect(merged.clients.map((c) => c.key)).toEqual(['10.0.0.1']);
    expect(merged.others).toBe(3);
    expect(merged.history).toEqual([{ timestamp: 300, counts: [2], others: 3 }]);
  });

  it('buckets sparse, newest-first database slots onto the whole window', () => {
    // Database shape: newest first, only slots with queries, no "others".
    const db = {
      history: [
        { timestamp: 7800, data: { '10.0.0.1': 2 } },
        { timestamp: 4200, data: { '10.0.0.1': 1, '10.0.0.2': 5 } },
        { timestamp: 3600, data: { '10.0.0.1': 3 } },
      ],
      clients: { '10.0.0.1': { name: '', total: 6 }, '10.0.0.2': { name: 'nas', total: 5 } },
    };
    const merged = mergeClientActivity({ a: parseClientHistory(db) }, 6, { from: 0, until: 10_000, step: 3600 });
    expect(merged.step).toBe(3600);
    expect(merged.clients.map((c) => [c.key, c.label, c.count])).toEqual([
      ['10.0.0.1', '10.0.0.1', 6],
      ['10.0.0.2', 'nas', 5],
    ]);
    expect(merged.history).toEqual([
      { timestamp: 0, counts: [0, 0], others: 0 },
      { timestamp: 3600, counts: [4, 5], others: 0 },
      { timestamp: 7200, counts: [2, 0], others: 0 },
    ]);
  });
});
