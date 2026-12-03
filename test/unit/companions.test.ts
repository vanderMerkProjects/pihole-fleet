import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mergeSettings } from '../../src/server/admin/settings.js';
import { loadConfig } from '../../src/server/config.js';
import { loadCompanions } from '../../src/server/companions/config.js';
import { evaluate, kindDef, metricNames, parseMetrics, promql, type Reading } from '../../src/server/companions/metrics.js';
import { CompanionMonitor } from '../../src/server/companions/monitor.js';
import { Prometheus } from '../../src/server/companions/prometheus.js';

// Made-up readings in the formats of unbound_exporter and dnsdist.
function unboundPage(n: { queries: number; hits: number; misses: number; servfail: number; up?: number; sum?: number; count?: number }): string {
  return [
    '# HELP unbound_up Whether scraping Unbound\'s metrics was successful.',
    '# TYPE unbound_up gauge',
    `unbound_up ${n.up ?? 1}`,
    '# TYPE unbound_queries_total counter',
    `unbound_queries_total{thread="0"} ${n.queries}`,
    `unbound_cache_hits_total ${n.hits}`,
    `unbound_cache_misses_total ${n.misses}`,
    `unbound_answer_rcodes_total{rcode="NOERROR"} ${n.queries - n.servfail}`,
    `unbound_answer_rcodes_total{rcode="SERVFAIL"} ${n.servfail}`,
    `unbound_response_time_seconds_sum ${n.sum ?? 0}`,
    `unbound_response_time_seconds_count ${n.count ?? 0}`,
    'unbound_memory_caches_bytes{cache="message"} 1000',
    'unbound_memory_caches_bytes{cache="rrset"} 2000',
    'unbound_unrelated_metric 5',
    '',
  ].join('\n');
}

function dnsdistPage(queries: number, backendQueries: [number, number]): string {
  return [
    '# TYPE dnsdist_queries counter',
    `dnsdist_queries ${queries}`,
    'dnsdist_cache_hits 30',
    'dnsdist_cache_misses 70',
    'dnsdist_latency_avg1000 2500.5',
    'dnsdist_acl_drops 1',
    'dnsdist_info{version="9.9.9"} 1',
    'dnsdist_server_status{server="local",address="192.0.2.1:53"} 1',
    'dnsdist_server_status{server="remote",address="192.0.2.2:53"} 0',
    `dnsdist_server_queries{server="local",address="192.0.2.1:53"} ${backendQueries[0]}`,
    `dnsdist_server_queries{server="remote",address="192.0.2.2:53"} ${backendQueries[1]}`,
    'dnsdist_server_latency{server="local",address="192.0.2.1:53"} 1.5',
    'dnsdist_server_latency{server="remote",address="192.0.2.2:53"} 0',
    '',
  ].join('\n');
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const reading = (at: number, text: string, kind: 'unbound' | 'dnsdist' = 'unbound'): Reading => ({ at, metrics: parseMetrics(text, metricNames(kind)) });
const formula = (kind: 'unbound' | 'dnsdist', id: string) => {
  const f = kindDef(kind).stats.find((s) => s.id === id)?.formula;
  if (!f) throw new Error(id);
  return f;
};

describe('companion config', () => {
  it('reads endpoints, credentials and the Prometheus server', () => {
    const cfg = loadCompanions(
      {
        prometheus: { url: 'http://prom.example:9090', auth: { header: 'Authorization', value: 'Bearer prom-token' } },
        endpoints: [
          { name: 'u1', kind: 'unbound', instances: ['a', 'a'], scrape: { url: 'http://192.0.2.1:9167/metrics', auth: { username: 'me', password: 'pw-secret' } } },
          { name: 'd1', kind: 'dnsdist', prometheus: { labels: { job: 'dnsdist', instance: 'host:9101' } } },
        ],
      },
      {}
    );
    expect(cfg.prometheus?.headers).toEqual([['Authorization', 'Bearer prom-token']]);
    expect(cfg.prometheus?.secrets).toContain('prom-token');
    const [u1, d1] = cfg.endpoints;
    expect(u1?.instances).toEqual(['a']);
    expect(u1?.source.type === 'scrape' && u1.source.secrets).toContain('pw-secret');
    expect(d1?.instances).toEqual([]);
    expect(d1?.source).toEqual({ type: 'prometheus', labels: [['job', 'dnsdist'], ['instance', 'host:9101']] });
  });

  it('refuses what would not work', () => {
    const e = (x: unknown) => () => loadCompanions({ endpoints: [{ name: 'x', kind: 'unbound', ...(x as object) }] }, {});
    expect(e({})).toThrow(/exactly one/);
    expect(e({ scrape: { url: 'ftp://h/metrics' } })).toThrow(/http/);
    expect(e({ scrape: { url: 'http://me:pw@h/metrics' } })).toThrow(/credentials/);
    // Without a server it is only a warning: the server may be set in the app.
    expect(e({ prometheus: { labels: { instance: 'h' } } })).not.toThrow();
    expect(e({ prometheus: { labels: { 'bad-name': 'h' } } })).toThrow(/label name/);
    expect(() =>
      loadCompanions({ endpoints: [{ name: 'x', kind: 'unbound', scrape: { url: 'http://h/m' } }, { name: 'x', kind: 'dnsdist', scrape: { url: 'http://h/m' } }] }, {})
    ).toThrow(/twice/);
  });

  it('is read from the config file, and warns about unknown Pi-holes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-companions-'));
    const file = join(dir, 'config.yml');
    // The sample config, with its companions block switched on.
    const sample = readFileSync('config.example.yml', 'utf8').replace(/^# companions:[\s\S]*$/m, (block) => block.replace(/^# ?/gm, ''));
    writeFileSync(file, sample.replace(/passwordFile: \S+/g, 'password: x'));
    const cfg = loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true' });
    expect(cfg.companions.endpoints.map((e) => e.name)).toEqual(['unbound-primary', 'dnsdist']);
    writeFileSync(file, 'companions:\n  endpoints:\n    - { name: u, kind: unbound, instances: [ghost], scrape: { url: "http://h/metrics" } }\n');
    const merged = mergeSettings(loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true' }), null);
    expect(merged.warnings.join(' ')).toMatch(/Companion "u" names Pi-hole instance\(s\) that don't exist: ghost/);
  });

  it('takes the Prometheus URL from the environment', () => {
    const cfg = loadCompanions(undefined, { PROMETHEUS_URL: 'http://prom.example:9090' });
    expect(cfg.prometheus?.url).toBe('http://prom.example:9090');
    expect(loadCompanions(undefined, {}).endpoints).toEqual([]);
  });
});

describe('metrics', () => {
  it('parses the text format, escapes included', () => {
    const m = parseMetrics('a{x="q\\"uo,te",y="b\\\\s"} 1.5 1700000000\nb NaN\nb{} +Inf\n# c 1\nc 2\n', new Set(['a', 'b']));
    expect(m.get('a')?.[0]?.labels.get('x')).toBe('q"uo,te');
    expect(m.get('a')?.[0]?.labels.get('y')).toBe('b\\s');
    expect(m.get('a')?.[0]?.value).toBe(1.5);
    expect(m.get('b')).toHaveLength(2);
    expect(m.has('c')).toBe(false);
  });

  it('computes rates, shares and quotients between two readings', () => {
    const a = reading(1000, unboundPage({ queries: 100, hits: 60, misses: 40, servfail: 1, sum: 1, count: 10 }));
    const b = reading(1060, unboundPage({ queries: 160, hits: 105, misses: 55, servfail: 4, sum: 2.2, count: 30 }));
    expect(evaluate(formula('unbound', 'queries'), b, a)).toBeCloseTo(1);
    expect(evaluate(formula('unbound', 'cacheHit'), b, a)).toBeCloseTo(75);
    expect(evaluate(formula('unbound', 'servfail'), b, a)).toBeCloseTo(0.05);
    expect(evaluate(formula('unbound', 'recursion'), b, a)).toBeCloseTo(60);
    expect(evaluate(formula('unbound', 'cacheMemory'), b, null)).toBe(3000);
    // Rates need two readings; a restart (counter went down) gives no rate.
    expect(evaluate(formula('unbound', 'queries'), b, null)).toBeNull();
    expect(evaluate(formula('unbound', 'queries'), a, b)).toBeNull();
    // A metric the exporter doesn't have is "no value", not an error.
    expect(evaluate(formula('unbound', 'prefetches'), b, a)).toBeNull();
  });

  it('notices a restart in one thread even when the sum still grows', () => {
    const page = (t0: number, t1: number) =>
      `unbound_queries_total{thread="0"} ${String(t0)}\nunbound_queries_total{thread="1"} ${String(t1)}\n`;
    const q = formula('unbound', 'queries');
    expect(evaluate(q, reading(1060, page(10, 250)), reading(1000, page(100, 100)))).toBeNull();
    expect(evaluate(q, reading(1060, page(130, 190)), reading(1000, page(100, 100)))).toBeCloseTo(2);
    // No series to compare with (labels changed): unknown, not zero. A new
    // series next to known ones waits for its second reading.
    const other = 'unbound_queries_total{thread="7"} 5\n';
    expect(evaluate(q, reading(1060, other), reading(1000, page(100, 100)))).toBeNull();
    expect(evaluate(q, reading(1060, page(130, 190) + other), reading(1000, page(100, 100)))).toBeCloseTo(2);
  });

  it('builds PromQL with escaped label values', () => {
    const q = promql(formula('unbound', 'cacheHit'), [['instance', 'h"x\\'], ['job', 'unbound']], 300);
    expect(q).toBe(
      '100 * sum(rate(unbound_cache_hits_total{instance="h\\"x\\\\",job="unbound"}[300s])) / (sum(rate(unbound_cache_hits_total{instance="h\\"x\\\\",job="unbound"}[300s])) + sum(rate(unbound_cache_misses_total{instance="h\\"x\\\\",job="unbound"}[300s])))'
    );
    expect(promql(formula('unbound', 'servfail'), [['job', 'u']], 60)).toBe('sum(rate(unbound_answer_rcodes_total{job="u",rcode="SERVFAIL"}[60s]))');
    expect(promql(formula('dnsdist', 'latency'), [['job', 'd']], 60)).toBe('sum(dnsdist_latency_avg1000{job="d"}) * 0.001');
    expect(promql(formula('dnsdist', 'drops'), [['job', 'd']], 60)).toBe(
      '((sum(rate(dnsdist_acl_drops{job="d"}[60s])) or vector(0)) + (sum(rate(dnsdist_rule_drop{job="d"}[60s])) or vector(0))) and on() (count(dnsdist_acl_drops{job="d"}) or count(dnsdist_rule_drop{job="d"}))'
    );
  });
});

describe('direct scraping', () => {
  it('reads an exporter, keeps history and reports backends', async () => {
    let nd = 0;
    let nu = 0;
    const url = await serve((req, res) => {
      if (req.url === '/dnsdist') {
        nd++;
        res.end(dnsdistPage(1000 + nd * 120, [500 + nd * 120, 10]));
        return;
      }
      nu++;
      res.end(unboundPage({ queries: nu * 120, hits: nu * 30, misses: nu * 30, servfail: 0 }));
    });
    let now = 10_000;
    const mon = new CompanionMonitor(
      loadCompanions(
        {
          endpoints: [
            { name: 'u', kind: 'unbound', instances: ['a'], scrape: { url: `${url}/metrics` } },
            { name: 'd', kind: 'dnsdist', instances: ['a', 'b'], scrape: { url: `${url}/dnsdist` } },
          ],
        },
        {}
      ),
      { now: () => now }
    );
    expect((await mon.list())[0]?.state).toBe('waiting');
    await mon.scrapeAll();
    now += 60;
    await mon.scrapeAll();
    const [u, d] = await mon.list();
    expect(u?.state).toBe('ok');
    expect(u?.stats.find((s) => s.id === 'queries')?.value).toBeCloseTo(2); // 120 queries in 60 s
    expect(u?.stats.find((s) => s.id === 'cacheHit')?.value).toBeCloseTo(50);
    expect(u?.ranges).toEqual(['1h', '24h']);
    expect(d?.version).toBe('9.9.9');
    expect(d?.stats.find((s) => s.id === 'latency')?.value).toBeCloseTo(2.5005);
    expect(d?.backends).toEqual([
      { name: 'local', address: '192.0.2.1:53', up: true, latencyMs: 1.5, queriesPerSecond: 2 },
      { name: 'remote', address: '192.0.2.2:53', up: false, latencyMs: 0, queriesPerSecond: 0 },
    ]);
    const h = await mon.history('u', '24h');
    expect(h?.series.map((s) => s.id)).toEqual(['queries', 'cacheHit', 'recursion']);
    expect(h?.points).toHaveLength(1);
    expect(h?.points[0]?.values[0]).toBeCloseTo(2);
    expect(await mon.history('nope', '1h')).toBeNull();
  });

  it('marks a failed reading as a gap and says why', async () => {
    let mode = 'ok';
    const url = await serve((req, res) => {
      if (mode === 'reset') {
        req.socket.destroy();
        return;
      }
      if (mode === '401') {
        res.writeHead(401).end();
        return;
      }
      if (mode === 'redirect') {
        res.writeHead(302, { location: 'http://elsewhere.example/metrics' }).end();
        return;
      }
      if (mode === 'echo') {
        res.writeHead(500).end(`bad key ${req.headers['x-api-key'] ?? ''}`);
        return;
      }
      if (mode === 'html') {
        res.end('<html>login</html>');
        return;
      }
      res.end(unboundPage({ queries: 10, hits: 1, misses: 1, servfail: 0, up: 0 }));
    });
    let now = 50_000;
    const mon = new CompanionMonitor(
      loadCompanions({ endpoints: [{ name: 'u', kind: 'unbound', scrape: { url: `${url}/metrics`, auth: { header: 'X-API-Key', value: 'key-secret-1' } } }] }, {}),
      { now: () => now }
    );
    const state = async () => (await mon.list())[0];
    await mon.scrapeAll();
    expect((await state())?.state).toBe('down');
    for (const [m, text] of [
      ['reset', /closed the connection.*access list/],
      ['401', /asks for credentials/],
      ['redirect', /redirects to http:\/\/elsewhere\.example\/metrics; use the final URL/],
      ['html', /doesn't look like unbound_exporter/],
      ['echo', /HTTP 500 — bad key …/],
    ] as const) {
      mode = m;
      now += 60;
      await mon.scrapeAll();
      const v = await state();
      expect(v?.state).toBe('error');
      expect(v?.error).toMatch(text);
      expect(v?.error).not.toContain('key-secret-1');
    }
    const h = await mon.history('u', '1h');
    expect(h?.points.length).toBeGreaterThan(0);
    expect(h?.points.every((p) => p.values.every((v) => v === null))).toBe(true);
  });

  it('keeps history when the settings around it change', async () => {
    let n = 0;
    const url = await serve((_req, res) => {
      n++;
      res.end(unboundPage({ queries: n * 60, hits: n, misses: n, servfail: 0 }));
    });
    let now = 90_000;
    const cfg = (u: string) => loadCompanions({ endpoints: [{ name: 'u', kind: 'unbound', scrape: { url: u } }] }, {});
    const mon = new CompanionMonitor(cfg(`${url}/metrics`), { now: () => now });
    await mon.scrapeAll();
    now += 60;
    await mon.scrapeAll();
    mon.reconfigure(cfg(`${url}/metrics`));
    expect((await mon.history('u', '1h'))?.points).toHaveLength(1);
    // A different URL is a different endpoint: its history starts over.
    mon.reconfigure(cfg(`${url}/metrics?other`));
    expect((await mon.history('u', '1h'))?.points).toHaveLength(0);
  });
});

describe('Prometheus endpoints', () => {
  it('queries current values, backends and history', async () => {
    const seen: string[] = [];
    const url = await serve((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      expect(req.headers.authorization).toBe('Bearer prom-token');
      const q = u.searchParams.get('query') ?? '';
      seen.push(q);
      const vec = (items: [Record<string, string>, number][]) =>
        res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: items.map(([metric, v]) => ({ metric, value: [1, String(v)] })) } }));
      if (u.pathname === '/prom/api/v1/query_range') {
        res.end(
          JSON.stringify({
            status: 'success',
            data: { resultType: 'matrix', result: [{ metric: {}, values: [[100, '1'], [160, q.includes('cache') ? '50' : '2']] }] },
          })
        );
        return;
      }
      if (q.startsWith('max(up')) return vec([[{}, 1]]);
      if (q.startsWith('max by (version)')) return vec([[{ version: '9.9.9' }, 1]]);
      if (q.startsWith('max by (server, address)')) return vec([[{ server: 'local', address: '192.0.2.1:53' }, 1]]);
      if (q.startsWith('max by (server)')) return vec([[{ server: 'local' }, 2]]);
      if (q.startsWith('sum by (server)')) return vec([[{ server: 'local' }, 0.5]]);
      if (q.includes('dnsdist_queries')) return vec([[{}, 3]]);
      return vec([]);
    });
    let now = 1_000_000;
    const mon = new CompanionMonitor(
      loadCompanions(
        {
          prometheus: { url: `${url}/prom`, auth: { header: 'Authorization', value: 'Bearer prom-token' } },
          endpoints: [{ name: 'd', kind: 'dnsdist', prometheus: { labels: { instance: 'host:9101' } } }],
        },
        {}
      ),
      { now: () => now }
    );
    const [d] = await mon.list();
    expect(d?.state).toBe('ok');
    expect(d?.version).toBe('9.9.9');
    expect(d?.stats.find((s) => s.id === 'queries')?.value).toBe(3);
    expect(d?.stats.find((s) => s.id === 'cacheHit')?.value).toBeNull();
    expect(d?.backends).toEqual([{ name: 'local', address: '192.0.2.1:53', up: true, latencyMs: 2, queriesPerSecond: 0.5 }]);
    expect(d?.ranges).toEqual(['1h', '24h', '7d']);
    expect(seen.every((q) => !q.includes('instance=') || q.includes('instance="host:9101"'))).toBe(true);
    // Answers are reused for a short while.
    const before = seen.length;
    await mon.list();
    expect(seen.length).toBe(before);
    now += 31;
    await mon.list();
    expect(seen.length).toBeGreaterThan(before);

    const h = await mon.history('d', '7d');
    expect(h?.step).toBe(2520);
    expect(h?.points).toEqual([
      { t: 100, values: [1, 1, 1] },
      { t: 160, values: [2, 50, 2] },
    ]);
  });

  it('says when Prometheus has nothing for the labels', async () => {
    const url = await serve((req, res) => {
      // Like Prometheus with no matching series: a constant such as vector(0)
      // still has a value, unless `and on() (count(…))` of nothing empties it.
      const q = new URL(req.url ?? '/', 'http://x').searchParams.get('query') ?? '';
      const result = q.includes('vector(') && !q.includes(' and on() ') ? [{ metric: {}, value: [1, '0'] }] : [];
      res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }));
    });
    const mon = new CompanionMonitor(
      loadCompanions(
        {
          prometheus: { url },
          endpoints: [
            { name: 'u', kind: 'unbound', prometheus: { labels: { instance: 'gone:9167' } } },
            { name: 'd', kind: 'dnsdist', prometheus: { labels: { instance: 'gone:9101' } } },
          ],
        },
        {}
      )
    );
    const [u, d] = await mon.list();
    expect(u?.state).toBe('error');
    expect(u?.error).toBe('Prometheus has no data for instance="gone:9167"');
    expect(d?.state).toBe('error');
    expect(d?.error).toBe('Prometheus has no data for instance="gone:9101"');
  });

  it('reports a JSON answer that is not a Prometheus response', async () => {
    const url = await serve((_req, res) => {
      res.end('null');
    });
    const p = new Prometheus({ url, headers: [], insecureTls: false, secrets: [] }, 5000);
    await expect(p.query('up')).rejects.toThrow(/did not answer with JSON/);
  });

  it("does not call a target healthy when it has none of its kind's metrics", async () => {
    const url = await serve((req, res) => {
      // Only `up` matches: the labels point at some other exporter.
      const q = new URL(req.url ?? '/', 'http://x').searchParams.get('query') ?? '';
      const result = q.startsWith('max(up') ? [{ metric: {}, value: [1, '1'] }] : [];
      res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }));
    });
    const mon = new CompanionMonitor(
      loadCompanions({ prometheus: { url }, endpoints: [{ name: 'u', kind: 'unbound', prometheus: { labels: { job: 'node' } } }] }, {})
    );
    const [u] = await mon.list();
    expect(u?.state).toBe('error');
    expect(u?.error).toBe('Prometheus scrapes this target, but it has no unbound metrics: check the labels');
  });
});
