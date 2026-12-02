import { describe, expect, it } from 'vitest';
import {
  clientKeyOf,
  clientLabelOf,
  domainKeyOf,
  mergeCounts,
  mergeHistory,
  mergeTotals,
  normalizeSummary,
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
