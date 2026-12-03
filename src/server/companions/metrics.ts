// What the app reads from each kind of companion, and how: the same
// definitions are evaluated on two scrapes of a /metrics page (direct) and
// turned into PromQL (Prometheus).
//
// Metric names follow unbound_exporter and dnsdist's built-in /metrics. A
// metric an exporter doesn't have gives "no value", never an error: versions
// and build options differ.

import type { CompanionKind, CompanionUnit } from '../../shared/types.js';

// A metric, optionally narrowed to series with these label values.
export interface Sel {
  name: string;
  labels?: [string, string][];
}

export type Formula =
  // Sum of the per-second rates of counters.
  | { op: 'rate'; of: Sel[] }
  // Current value (summed over series), times `scale`.
  | { op: 'gauge'; of: Sel; scale?: number }
  // 100 × part / (part + rest), of rates.
  | { op: 'share'; part: Sel; rest: Sel }
  // rate(num) / rate(den) × scale.
  | { op: 'quotient'; num: Sel; den: Sel; scale: number };

export interface StatDef {
  id: string;
  label: string;
  unit: CompanionUnit;
  formula: Formula;
  // Drawn in the history chart.
  chart?: boolean;
}

export interface KindDef {
  // A gauge that is 0 when the exporter can't reach the service.
  up?: Sel;
  // A metric whose `label` holds the version.
  version?: { metric: string; label: string };
  stats: StatDef[];
  // dnsdist backends: series of these metrics, keyed by the `server` label.
  backends?: { status: string; latencyMs: string; queries: string };
}

const m = (name: string, labels?: [string, string][]): Sel => (labels ? { name, labels } : { name });

export const KINDS: Record<CompanionKind, KindDef> = {
  unbound: {
    up: m('unbound_up'),
    stats: [
      { id: 'queries', label: 'Queries', unit: 'perSecond', chart: true, formula: { op: 'rate', of: [m('unbound_queries_total')] } },
      {
        id: 'cacheHit',
        label: 'Cache hits',
        unit: 'percent',
        chart: true,
        formula: { op: 'share', part: m('unbound_cache_hits_total'), rest: m('unbound_cache_misses_total') },
      },
      {
        id: 'recursion',
        label: 'Recursion time',
        unit: 'ms',
        chart: true,
        formula: { op: 'quotient', num: m('unbound_response_time_seconds_sum'), den: m('unbound_response_time_seconds_count'), scale: 1000 },
      },
      { id: 'prefetches', label: 'Prefetches', unit: 'perSecond', formula: { op: 'rate', of: [m('unbound_prefetches_total')] } },
      { id: 'servfail', label: 'SERVFAIL answers', unit: 'perSecond', formula: { op: 'rate', of: [m('unbound_answer_rcodes_total', [['rcode', 'SERVFAIL']])] } },
      { id: 'nxdomain', label: 'NXDOMAIN answers', unit: 'perSecond', formula: { op: 'rate', of: [m('unbound_answer_rcodes_total', [['rcode', 'NXDOMAIN']])] } },
      { id: 'requestList', label: 'Queries waiting', unit: 'count', formula: { op: 'gauge', of: m('unbound_request_list_current_all') } },
      { id: 'cacheMemory', label: 'Cache memory', unit: 'bytes', formula: { op: 'gauge', of: m('unbound_memory_caches_bytes') } },
      { id: 'uptime', label: 'Uptime', unit: 'seconds', formula: { op: 'gauge', of: m('unbound_time_up_seconds_total') } },
    ],
  },
  dnsdist: {
    version: { metric: 'dnsdist_info', label: 'version' },
    stats: [
      { id: 'queries', label: 'Queries', unit: 'perSecond', chart: true, formula: { op: 'rate', of: [m('dnsdist_queries')] } },
      { id: 'cacheHit', label: 'Cache hits', unit: 'percent', chart: true, formula: { op: 'share', part: m('dnsdist_cache_hits'), rest: m('dnsdist_cache_misses') } },
      // Average over the last 1000 queries, reported in microseconds.
      { id: 'latency', label: 'Latency', unit: 'ms', chart: true, formula: { op: 'gauge', of: m('dnsdist_latency_avg1000'), scale: 0.001 } },
      { id: 'servfail', label: 'SERVFAIL answers', unit: 'perSecond', formula: { op: 'rate', of: [m('dnsdist_servfail_responses')] } },
      { id: 'drops', label: 'Dropped queries', unit: 'perSecond', formula: { op: 'rate', of: [m('dnsdist_acl_drops'), m('dnsdist_rule_drop')] } },
      { id: 'timeouts', label: 'Backend timeouts', unit: 'perSecond', formula: { op: 'rate', of: [m('dnsdist_downstream_timeouts')] } },
      { id: 'memory', label: 'Memory', unit: 'bytes', formula: { op: 'gauge', of: m('dnsdist_real_memory_usage') } },
      { id: 'uptime', label: 'Uptime', unit: 'seconds', formula: { op: 'gauge', of: m('dnsdist_uptime') } },
    ],
    backends: { status: 'dnsdist_server_status', latencyMs: 'dnsdist_server_latency', queries: 'dnsdist_server_queries' },
  },
};

export function kindDef(kind: CompanionKind): KindDef {
  return kind === 'unbound' ? KINDS.unbound : KINDS.dnsdist;
}

// Every metric name a kind reads, so a scrape keeps only those.
export function metricNames(kind: CompanionKind): Set<string> {
  const def = kindDef(kind);
  const names = new Set<string>();
  const add = (s: Sel) => names.add(s.name);
  if (def.up) add(def.up);
  if (def.version) names.add(def.version.metric);
  for (const s of def.stats) {
    const f = s.formula;
    if (f.op === 'rate') f.of.forEach(add);
    else if (f.op === 'gauge') add(f.of);
    else if (f.op === 'share') {
      add(f.part);
      add(f.rest);
    } else {
      add(f.num);
      add(f.den);
    }
  }
  if (def.backends) {
    names.add(def.backends.status);
    names.add(def.backends.latencyMs);
    names.add(def.backends.queries);
  }
  return names;
}

// ── Prometheus text format ───────────────────────────────────────────────────

export interface Series {
  labels: Map<string, string>;
  value: number;
}

// Parses the Prometheus text exposition format (and OpenMetrics), keeping
// only the metrics in `keep`. Lines it can't read are skipped.
export function parseMetrics(text: string, keep: ReadonlySet<string>): Map<string, Series[]> {
  const out = new Map<string, Series[]>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const nameEnd = line.search(/[{\s]/);
    if (nameEnd <= 0) continue;
    const name = line.slice(0, nameEnd);
    if (!keep.has(name)) continue;
    let rest = line.slice(nameEnd);
    const labels = new Map<string, string>();
    if (rest.startsWith('{')) {
      const parsed = parseLabels(rest);
      if (!parsed) continue;
      for (const [k, v] of parsed.labels) labels.set(k, v);
      rest = rest.slice(parsed.end);
    }
    const value = parseValue(rest.trim().split(/\s+/)[0] ?? '');
    if (value === null) continue;
    let list = out.get(name);
    if (!list) out.set(name, (list = []));
    list.push({ labels, value });
  }
  return out;
}

function parseValue(v: string): number | null {
  if (v === 'NaN') return Number.NaN;
  if (v === '+Inf' || v === 'Inf') return Number.POSITIVE_INFINITY;
  if (v === '-Inf') return Number.NEGATIVE_INFINITY;
  if (v === '') return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

// `{a="x",b="y"}` at the start of `s`; `end` is the index after `}`.
function parseLabels(s: string): { labels: [string, string][]; end: number } | null {
  const labels: [string, string][] = [];
  let i = 1;
  for (;;) {
    while (s.charAt(i) === ' ' || s.charAt(i) === ',') i++;
    if (s.charAt(i) === '}') return { labels, end: i + 1 };
    const eq = s.indexOf('=', i);
    if (eq < 0 || s.charAt(eq + 1) !== '"') return null;
    const key = s.slice(i, eq).trim();
    let value = '';
    let j = eq + 2;
    for (; j < s.length && s.charAt(j) !== '"'; j++) {
      if (s.charAt(j) === '\\' && j + 1 < s.length) {
        j++;
        value += s.charAt(j) === 'n' ? '\n' : s.charAt(j);
      } else {
        value += s.charAt(j);
      }
    }
    if (j >= s.length) return null;
    labels.push([key, value]);
    i = j + 1;
  }
}

// ── Direct evaluation (two scrapes) ──────────────────────────────────────────

export interface Reading {
  at: number; // Unix seconds
  metrics: Map<string, Series[]>;
}

const matches = (s: Series, sel: Sel) => (sel.labels ?? []).every(([k, v]) => s.labels.get(k) === v);

const selected = (r: Reading, sel: Sel) => (r.metrics.get(sel.name) ?? []).filter((s) => matches(s, sel));

// Sum over the series `sel` selects; null when there are none.
export function total(r: Reading, sel: Sel): number | null {
  const list = selected(r, sel);
  if (list.length === 0) return null;
  return list.reduce((a, s) => a + s.value, 0);
}

const seriesKey = (s: Series) =>
  [...s.labels]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\u0000');

// Increase of a counter between two readings, series by series (Unbound has
// one per thread). Null when the counter is missing, or when any series went
// backwards (a restart), even if the sum still grew, or when none of them has
// an earlier reading. A single new series doesn't count until its second
// reading, as with Prometheus' rate().
function delta(prev: Reading, cur: Reading, sel: Sel): number | null {
  const before = new Map(selected(prev, sel).map((s) => [seriesKey(s), s.value]));
  const now = selected(cur, sel);
  if (before.size === 0 || now.length === 0) return null;
  let sum = 0;
  let compared = 0;
  for (const s of now) {
    const b = before.get(seriesKey(s));
    if (b === undefined) continue;
    if (s.value < b) return null;
    sum += s.value - b;
    compared++;
  }
  return compared ? sum : null;
}

const finite = (n: number | null): number | null => (n === null || !Number.isFinite(n) ? null : n);

// A stat from the latest reading and the one before it (rates need both).
export function evaluate(f: Formula, cur: Reading, prev: Reading | null): number | null {
  if (f.op === 'gauge') {
    const v = total(cur, f.of);
    return finite(v === null ? null : v * (f.scale ?? 1));
  }
  if (!prev) return null;
  const dt = cur.at - prev.at;
  if (dt <= 0) return null;
  if (f.op === 'rate') {
    const parts = f.of.map((s) => delta(prev, cur, s));
    // A metric this exporter lacks doesn't count; one that went backwards
    // (restart) leaves the rate unknown.
    if (parts.every((p) => p === null)) return null;
    if (f.of.some((s, i) => parts.at(i) === null && total(cur, s) !== null)) return null;
    return parts.reduce<number>((a, p) => a + (p ?? 0), 0) / dt;
  }
  if (f.op === 'share') {
    const p = delta(prev, cur, f.part);
    const r = delta(prev, cur, f.rest);
    if (p === null || r === null || p + r <= 0) return null;
    return (100 * p) / (p + r);
  }
  const n = delta(prev, cur, f.num);
  const d = delta(prev, cur, f.den);
  if (n === null || d === null || d <= 0) return null;
  return finite((n / d) * f.scale);
}

// ── PromQL ───────────────────────────────────────────────────────────────────

const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

// `name{a="x",…}` with the endpoint's labels and the metric's own. Label
// names are validated in the config; values are escaped here.
export function selector(sel: Sel | string, endpoint: [string, string][]): string {
  const s = typeof sel === 'string' ? { name: sel } : sel;
  const all = [...endpoint, ...(s.labels ?? [])];
  return `${s.name}{${all.map(([k, v]) => `${k}="${esc(v)}"`).join(',')}}`;
}

// PromQL for a stat; `window` is the rate window in seconds.
export function promql(f: Formula, endpoint: [string, string][], window: number): string {
  const rate = (s: Sel) => `sum(rate(${selector(s, endpoint)}[${window}s]))`;
  switch (f.op) {
    case 'gauge':
      return `sum(${selector(f.of, endpoint)})${f.scale && f.scale !== 1 ? ` * ${f.scale}` : ''}`;
    case 'rate': {
      if (f.of.length === 1) return rate(f.of.at(0) as Sel);
      // A missing metric counts as 0, but the sum only has a value when at
      // least one of them exists: no data must stay "no data".
      const sum = f.of.map((s) => `(${rate(s)} or vector(0))`).join(' + ');
      const exists = f.of.map((s) => `count(${selector(s, endpoint)})`).join(' or ');
      return `(${sum}) and on() (${exists})`;
    }
    case 'share':
      return `100 * ${rate(f.part)} / (${rate(f.part)} + ${rate(f.rest)})`;
    case 'quotient':
      return `${rate(f.num)} / ${rate(f.den)} * ${f.scale}`;
  }
}
