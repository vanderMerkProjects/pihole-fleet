// Reads the companion endpoints.
//
//  - Direct (`scrape`) endpoints are read once a minute; rates come from two
//    readings in a row, and the last 24 hours of the charted values are kept
//    in memory (lost on restart).
//  - Prometheus endpoints are queried when the page asks, with a short cache;
//    their history comes from Prometheus (up to 7 days).
//
// The monitor outlives app rebuilds (instance or backup changes), so the
// history isn't lost when other settings are saved.

import { own } from '../../shared/safe.js';
import type {
  CompanionBackendView,
  CompanionHistoryView,
  CompanionRange,
  CompanionStatView,
  CompanionView,
  PrometheusStatusView,
} from '../../shared/types.js';
import type { CompanionEndpoint, CompanionsConfig, HttpTarget } from './config.js';
import { FetchError, getText } from './http.js';
import { evaluate, kindDef, type KindDef, metricNames, parseMetrics, promql, type Reading, selector, total } from './metrics.js';
import { Prometheus } from './prometheus.js';

export const SCRAPE_INTERVAL_MS = 60_000;
const DAY = 86_400;
const rangeSeconds = (r: CompanionRange) => (r === '1h' ? 3600 : r === '24h' ? DAY : 7 * DAY);
// Points drawn per chart, at most.
const POINTS = 240;
// Prometheus answers are reused this long (seconds).
const CACHE_SECONDS = 30;
// Series listed per kind on the settings page, at most.
const MAX_FOUND = 50;

export interface MonitorOptions {
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number; // Unix seconds
}

interface Sample {
  t: number;
  // The kind's charted stats in order; null for a failed reading.
  values: (number | null)[] | null;
}

class ScrapeState {
  prev: Reading | null = null;
  cur: Reading | null = null;
  error: string | null = null;
  checkedAt: number | null = null;
  samples: Sample[] = [];
  running = false;
  constructor(
    // Replaced when only its Pi-holes change: the readings stay.
    public endpoint: CompanionEndpoint,
    readonly key: string
  ) {}
}

const chartStats = (def: KindDef) => def.stats.filter((s) => s.chart);

// Identity of what is read: a changed URL, credential or label set starts a
// new history.
function keyOf(e: CompanionEndpoint, prometheus: HttpTarget | null): string {
  const s = e.source;
  const src =
    s.type === 'scrape'
      ? ['scrape', s.url, s.headers, s.insecureTls]
      : ['prometheus', prometheus?.url ?? '', prometheus?.headers ?? [], s.labels];
  return JSON.stringify([e.name, e.kind, src]);
}

const errorText = (err: unknown) => (err instanceof FetchError ? err.message : `Reading failed: ${err instanceof Error ? err.message : String(err)}`);

export class CompanionMonitor {
  private cfg: CompanionsConfig;
  private states = new Map<string, ScrapeState>();
  private prometheus: Prometheus | null = null;
  private cache = new Map<string, { at: number; view: Promise<CompanionView> }>();
  private timer: NodeJS.Timeout | null = null;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(cfg: CompanionsConfig, opts: MonitorOptions = {}) {
    this.intervalMs = opts.intervalMs ?? SCRAPE_INTERVAL_MS;
    this.timeoutMs = opts.timeoutMs ?? Math.min(10_000, this.intervalMs / 2);
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.cfg = cfg;
    this.apply(cfg);
  }

  get configured(): boolean {
    return this.cfg.endpoints.length > 0;
  }

  // New settings; endpoints whose source is unchanged keep their history.
  reconfigure(cfg: CompanionsConfig): void {
    this.cfg = cfg;
    this.apply(cfg);
    if (this.timer) this.tick();
  }

  private apply(cfg: CompanionsConfig): void {
    this.prometheus = cfg.prometheus ? new Prometheus(cfg.prometheus, this.timeoutMs) : null;
    this.cache.clear();
    const next = new Map<string, ScrapeState>();
    for (const e of cfg.endpoints) {
      if (e.source.type !== 'scrape') continue;
      const key = keyOf(e, cfg.prometheus);
      const old = this.states.get(e.name);
      if (old && old.key === key) {
        old.endpoint = e;
        next.set(e.name, old);
      } else {
        next.set(e.name, new ScrapeState(e, key));
      }
    }
    this.states = next;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick();
    }, this.intervalMs);
    this.timer.unref();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    for (const s of this.states.values()) void this.scrape(s);
  }

  // Reads one direct endpoint (skipped while the previous read still runs).
  async scrape(s: ScrapeState): Promise<void> {
    if (s.running || s.endpoint.source.type !== 'scrape') return;
    s.running = true;
    const def = kindDef(s.endpoint.kind);
    try {
      const text = await getText(s.endpoint.source.url, s.endpoint.source, this.timeoutMs);
      const reading: Reading = { at: this.now(), metrics: parseMetrics(text, metricNames(s.endpoint.kind)) };
      if (reading.metrics.size === 0) {
        throw new FetchError(`This doesn't look like ${s.endpoint.kind === 'unbound' ? 'unbound_exporter' : 'dnsdist'}'s /metrics page: none of its metrics are there`);
      }
      s.prev = s.cur;
      s.cur = reading;
      s.error = null;
      s.checkedAt = reading.at;
      if (s.prev) push(s, { t: reading.at, values: chartStats(def).map((d) => evaluate(d.formula, reading, s.prev)) });
    } catch (err) {
      s.prev = null;
      s.cur = null;
      s.error = errorText(err);
      s.checkedAt = this.now();
      push(s, { t: s.checkedAt, values: null });
    } finally {
      s.running = false;
    }
  }

  // Reads every direct endpoint now (tests, and right after a change).
  async scrapeAll(): Promise<void> {
    await Promise.all([...this.states.values()].map((s) => this.scrape(s)));
  }

  // The Pi-holes an endpoint serves; undefined when there is no such endpoint.
  instancesOf(name: string): string[] | undefined {
    return this.cfg.endpoints.find((e) => e.name === name)?.instances;
  }

  async list(): Promise<CompanionView[]> {
    return Promise.all(this.cfg.endpoints.map((e) => this.view(e)));
  }

  // Asks the Prometheus server now, without the cache; null when none is set.
  async prometheusStatus(): Promise<PrometheusStatusView | null> {
    const p = this.prometheus;
    if (!p) return null;
    try {
      await p.check();
    } catch (err) {
      return { ok: false, error: errorText(err), checkedAt: this.now(), found: [] };
    }
    // Any one of these marks a target: an exporter that can't reach Unbound
    // has only the first.
    const kinds = [
      { kind: 'unbound', metrics: '__name__=~"unbound_up|unbound_queries_total"' },
      { kind: 'dnsdist', metrics: '__name__=~"dnsdist_info|dnsdist_queries"' },
    ] as const;
    const targets = async (metrics: string, labels: [string, string][] = []) => {
      const only = labels.length ? `,${selector('', labels).slice(1, -1)}` : '';
      const rows = await p.query(`count by (job, instance) ({${metrics}${only}})`);
      return rows.map((r) =>
        (['job', 'instance'] as const).flatMap((k): [string, string][] => {
          const v = own(r.metric, k);
          return v ? [[k, v]] : [];
        })
      );
    };
    try {
      const found = await Promise.all(
        kinds.map(async ({ kind, metrics }) => {
          // Prometheus itself says which targets each endpoint reads.
          const readers = this.cfg.endpoints.flatMap((e) =>
            e.kind === kind && e.source.type === 'prometheus' ? [{ name: e.name, labels: e.source.labels }] : []
          );
          const [all, read] = await Promise.all([
            targets(metrics),
            Promise.all(readers.map(async (e) => ({ name: e.name, keys: (await targets(metrics, e.labels)).map((l) => JSON.stringify(l)) }))),
          ]);
          return all
            .filter((labels) => labels.length > 0)
            .slice(0, MAX_FOUND)
            .map((labels) => ({ kind, labels, usedBy: read.find((e) => e.keys.includes(JSON.stringify(labels)))?.name ?? null }));
        })
      );
      return { ok: true, error: null, checkedAt: this.now(), found: found.flat() };
    } catch (err) {
      return { ok: false, error: errorText(err), checkedAt: this.now(), found: [] };
    }
  }

  private view(e: CompanionEndpoint): Promise<CompanionView> {
    if (e.source.type === 'scrape') {
      const s = this.states.get(e.name);
      return Promise.resolve(s ? scrapeView(s) : base(e, ['1h', '24h']));
    }
    const hit = this.cache.get(e.name);
    const now = this.now();
    if (hit && now - hit.at < CACHE_SECONDS) return hit.view;
    const view = this.promView(e);
    this.cache.set(e.name, { at: now, view });
    return view;
  }

  private async promView(e: CompanionEndpoint): Promise<CompanionView> {
    const v = base(e, ['1h', '24h', '7d']);
    const p = this.prometheus;
    if (!p || e.source.type !== 'prometheus') return { ...v, state: 'error', error: 'No Prometheus server is set' };
    const labels = e.source.labels;
    const def = kindDef(e.kind);
    const window = 300;
    const one = async (expr: string): Promise<number | null> => (await p.query(expr)).at(0)?.value ?? null;
    try {
      const [targetUp, serviceUp, version, values, backends] = await Promise.all([
        one(`max(${selector('up', labels)})`),
        def.up ? one(`min(${selector(def.up, labels)})`) : Promise.resolve(null),
        def.version
          ? p.query(`max by (${def.version.label}) (${selector(def.version.metric, labels)})`).then((r) => {
              const first = r.at(0);
              return first ? (own(first.metric, def.version?.label ?? '') ?? null) : null;
            })
          : Promise.resolve(null),
        Promise.all(def.stats.map((d) => one(promql(d.formula, labels, window)))),
        def.backends ? this.promBackends(p, def.backends, labels, window) : Promise.resolve([]),
      ]);
      v.checkedAt = this.now();
      v.version = version;
      v.stats = def.stats.map((d, i) => stat(d, values.at(i) ?? null));
      v.backends = backends;
      // A target that is up but has none of this kind's metrics is the wrong
      // target (labels), not a healthy one.
      const kindData = values.some((x) => x !== null) || serviceUp !== null || version !== null || backends.length > 0;
      if (!kindData && targetUp === null) {
        v.state = 'error';
        v.error = `Prometheus has no data for ${labels.map(([k, val]) => `${k}="${val}"`).join(', ')}`;
      } else if (targetUp === 0) {
        v.state = 'down';
        v.error = 'Prometheus can’t scrape this target (up = 0)';
      } else if (!kindData) {
        v.state = 'error';
        v.error = `Prometheus scrapes this target, but it has no ${e.kind} metrics: check the labels`;
      } else if (serviceUp === 0) {
        v.state = 'down';
        v.error = 'The exporter runs, but can’t reach Unbound';
      } else {
        v.state = 'ok';
      }
    } catch (err) {
      v.state = 'error';
      v.error = errorText(err);
      v.checkedAt = this.now();
    }
    return v;
  }

  private async promBackends(
    p: Prometheus,
    b: NonNullable<KindDef['backends']>,
    labels: [string, string][],
    window: number
  ): Promise<CompanionBackendView[]> {
    const [status, latency, queries] = await Promise.all([
      p.query(`max by (server, address) (${selector(b.status, labels)})`),
      p.query(`max by (server) (${selector(b.latencyMs, labels)})`),
      p.query(`sum by (server) (rate(${selector(b.queries, labels)}[${window}s]))`),
    ]);
    const by = (list: { metric: Record<string, string>; value: number }[], server: string) =>
      list.find((x) => own(x.metric, 'server') === server)?.value ?? null;
    return status
      .map((s) => {
        const server = own(s.metric, 'server') ?? '';
        return {
          name: server,
          address: own(s.metric, 'address') ?? null,
          up: s.value > 0,
          latencyMs: by(latency, server),
          queriesPerSecond: by(queries, server),
        };
      })
      .sort((a, c) => a.name.localeCompare(c.name));
  }

  async history(name: string, range: CompanionRange): Promise<CompanionHistoryView | null> {
    const e = this.cfg.endpoints.find((x) => x.name === name);
    if (!e) return null;
    const def = kindDef(e.kind);
    const charted = chartStats(def);
    const series = charted.map((d) => ({ id: d.id, label: d.label, unit: d.unit }));
    const seconds = rangeSeconds(range);
    const end = this.now();
    if (e.source.type === 'scrape') {
      const capped = Math.min(seconds, DAY);
      const step = Math.max(this.intervalMs / 1000, Math.ceil(capped / POINTS / 60) * 60);
      const samples = this.states.get(name)?.samples.filter((s) => s.t > end - capped) ?? [];
      return { range, step, series, points: bucket(samples, step, charted.length) };
    }
    const p = this.prometheus;
    if (!p) return { range, step: 60, series, points: [] };
    const step = Math.max(60, Math.ceil(seconds / POINTS / 60) * 60);
    const window = Math.max(2 * step, 300);
    const labels = e.source.labels;
    const results = await Promise.all(charted.map((d) => p.queryRange(promql(d.formula, labels, window), end - seconds, end, step)));
    const columns = results.map((r) => new Map(r.at(0)?.values ?? []));
    const times = [...new Set(columns.flatMap((c) => [...c.keys()]))].sort((a, b) => a - b);
    const points = times.map((t) => ({ t, values: columns.map((c) => c.get(t) ?? null) }));
    return { range, step, series, points };
  }
}

function push(s: ScrapeState, sample: Sample): void {
  s.samples.push(sample);
  const cutoff = sample.t - DAY;
  while (s.samples.length && (s.samples[0]?.t ?? 0) <= cutoff) s.samples.shift();
}

function base(e: CompanionEndpoint, ranges: CompanionRange[]): CompanionView {
  return {
    name: e.name,
    kind: e.kind,
    instances: [...e.instances],
    source: e.source.type,
    state: 'waiting',
    error: null,
    checkedAt: null,
    version: null,
    stats: kindDef(e.kind).stats.map((d) => stat(d, null)),
    backends: [],
    ranges,
  };
}

const stat = (d: KindDef['stats'][number], value: number | null): CompanionStatView => ({ id: d.id, label: d.label, unit: d.unit, value });

function scrapeView(s: ScrapeState): CompanionView {
  const e = s.endpoint;
  const def = kindDef(e.kind);
  const v = base(e, ['1h', '24h']);
  v.checkedAt = s.checkedAt;
  if (s.error) return { ...v, state: 'error', error: s.error };
  const cur = s.cur;
  if (!cur) return v;
  v.stats = def.stats.map((d) => stat(d, evaluate(d.formula, cur, s.prev)));
  if (def.version) {
    const label = def.version.label;
    v.version = cur.metrics.get(def.version.metric)?.[0]?.labels.get(label) ?? null;
  }
  if (def.backends) v.backends = scrapeBackends(def.backends, cur, s.prev);
  const up = def.up ? total(cur, def.up) : null;
  if (up === 0) return { ...v, state: 'down', error: 'The exporter runs, but can’t reach Unbound' };
  return { ...v, state: 'ok' };
}

function scrapeBackends(b: NonNullable<KindDef['backends']>, cur: Reading, prev: Reading | null): CompanionBackendView[] {
  const find = (r: Reading | null, metric: string, server: string) => r?.metrics.get(metric)?.find((x) => x.labels.get('server') === server)?.value ?? null;
  const dt = prev ? cur.at - prev.at : 0;
  return (cur.metrics.get(b.status) ?? [])
    .map((s) => {
      const server = s.labels.get('server') ?? '';
      const q1 = find(cur, b.queries, server);
      const q0 = find(prev, b.queries, server);
      const latency = find(cur, b.latencyMs, server);
      return {
        name: server,
        address: s.labels.get('address') ?? null,
        up: s.value > 0,
        latencyMs: latency !== null && Number.isFinite(latency) ? latency : null,
        queriesPerSecond: q1 !== null && q0 !== null && q1 >= q0 && dt > 0 ? (q1 - q0) / dt : null,
      };
    })
    .sort((a, c) => a.name.localeCompare(c.name));
}

// Averages samples into steps of `step` seconds; a step with only failed
// readings has null values, a step without readings is left out.
function bucket(samples: Sample[], step: number, width: number): CompanionHistoryView['points'] {
  const buckets = new Map<number, number[][]>();
  for (const s of samples) {
    const t = Math.floor(s.t / step) * step;
    let cols = buckets.get(t);
    if (!cols) buckets.set(t, (cols = Array.from({ length: width }, () => [])));
    const row = cols;
    s.values?.forEach((v, i) => {
      if (v !== null) row.at(i)?.push(v);
    });
  }
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null);
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, cols]) => ({ t, values: cols.map(mean) }));
}
