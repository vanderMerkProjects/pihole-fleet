import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { CompanionHistoryView, CompanionRange, CompanionUnit, CompanionView } from '../../shared/types.js';
import { getJson } from '../api';
import { ErrorBox, fmt, timeAgo, useBusy } from '../components';
import { useInstances } from '../instances';
import { latestOnly } from '../latest';

const RANGES: [CompanionRange, string][] = [
  ['1h', 'Last hour'],
  ['24h', 'Last 24 hours'],
  ['7d', '7 days'],
];

const rangeSeconds = (r: CompanionRange) => (r === '1h' ? 3600 : r === '24h' ? 86_400 : 604_800);

// Dot and words for each state.
export const COMPANION_STATE = {
  ok: { dot: 'ok', text: 'up' },
  down: { dot: 'bad', text: 'down' },
  error: { dot: 'bad', text: 'no reading' },
  waiting: { dot: 'warn', text: 'waiting for the first reading' },
} as const;

const KIND_LABEL = { unbound: 'Unbound', dnsdist: 'dnsdist' } as const;

// Unbound and dnsdist stats, next to the Pi-holes they serve.
// `managed`: endpoints can be added in the app.
export function Companions({ managed }: { managed: boolean }) {
  const instances = useInstances();
  const [list, setList] = useState<CompanionView[] | null>(null);
  const [only, setOnly] = useState('');
  const [range, setRange] = useState<CompanionRange>('24h');
  const { busy, run } = useBusy();
  // Only the newest answer counts, so a slow timed refresh can't put older
  // readings over a newer manual one. A failed refresh keeps the last cards
  // and says so; the next good one clears it.
  const [error, setError] = useState<unknown>(null);
  const [startLoad] = useState(latestOnly);
  const load = useCallback(async () => {
    const latest = startLoad();
    try {
      const l = await getJson<CompanionView[]>('/api/companions');
      if (!latest()) return;
      setList(l);
      setError(null);
    } catch (e) {
      if (latest()) setError(e);
    }
  }, [startLoad]);
  useEffect(() => {
    void run(load);
    const t = setInterval(() => void load(), 30_000);
    return () => { clearInterval(t); };
  }, [load, run]);

  // Endpoints that serve every Pi-hole, or one of those shown.
  const wanted = only ? [only] : instances.map((i) => i.name);
  const shown = (list ?? []).filter((c) => c.instances.length === 0 || c.instances.some((n) => wanted.includes(n)));

  return (
    <>
      <header className="page-head">
        <h1>Unbound &amp; dnsdist</h1>
        <div className="row gap">
          {instances.length > 1 && (
            <select value={only} onChange={(e) => { setOnly(e.target.value); }} aria-label="Pi-hole">
              <option value="">All Pi-holes</option>
              {instances.map((i) => (
                <option key={i.name} value={i.name}>
                  {i.name}
                </option>
              ))}
            </select>
          )}
          <select value={range} onChange={(e) => { setRange(e.target.value as CompanionRange); }} aria-label="Time range">
            {RANGES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => void run(load)} disabled={busy}>
            Refresh
          </button>
        </div>
      </header>
      <ErrorBox error={error} />
      {list?.length === 0 && (
        <p className="muted">
          No Unbound or dnsdist endpoints are set up. Add them{' '}
          {managed && (
            <>
              on the <Link to="/companion-settings">settings page</Link>, or{' '}
            </>
          )}
          under <code>companions:</code> in the config file.
        </p>
      )}
      {shown.map((c) => (
        <CompanionCard key={c.name} c={c} range={c.ranges.includes(range) ? range : '24h'} wanted={range} />
      ))}
    </>
  );
}

function CompanionCard({ c, range, wanted }: { c: CompanionView; range: CompanionRange; wanted: CompanionRange }) {
  const [history, setHistory] = useState<{ range: CompanionRange; view: CompanionHistoryView; at: number } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const latest = useRef(0);
  const loadHistory = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const view = await getJson<CompanionHistoryView>(`/api/companions/${encodeURIComponent(c.name)}/history?range=${range}`);
      if (seq !== latest.current) return;
      setHistory({ range, view, at: Date.now() / 1000 });
      setHistoryError(null);
    } catch (e) {
      if (seq === latest.current) setHistoryError(e instanceof Error ? e.message : String(e));
    }
  }, [c.name, range]);
  useEffect(() => {
    void loadHistory();
    const t = setInterval(() => void loadHistory(), 60_000);
    return () => { clearInterval(t); };
  }, [loadHistory]);
  const h = history?.range === range ? history.view : null;
  const end = history?.at ?? 0;

  const { dot, text: stateText } = COMPANION_STATE[c.state];
  return (
    <section className={`card companion ${c.state === 'ok' || c.state === 'waiting' ? '' : 'down'}`}>
      <div className="row between wrap">
        <h2>
          <span className={`dot ${dot}`} />
          {c.name}
          <span className="tag">{KIND_LABEL[c.kind]}</span>
          {c.version && <span className="tag">{c.version}</span>}
        </h2>
        <span className="muted small">
          {stateText} · {c.source === 'prometheus' ? 'via Prometheus' : 'read directly'}
          {c.checkedAt ? ` · ${timeAgo(c.checkedAt)}` : ''}
        </span>
      </div>
      <p className="muted small">Serves {c.instances.length ? c.instances.join(', ') : 'the whole fleet'}</p>
      {c.error && <p className="warn-text small">{c.error}</p>}
      <dl className="companion-stats">
        {c.stats.map((s) => (
          <div key={s.id}>
            <dt>{s.label}</dt>
            <dd>{format(s.value, s.unit)}</dd>
          </div>
        ))}
      </dl>
      {c.backends.length > 0 && (
        <div className="table-wrap top-gap">
          <table className="compact">
            <thead>
              <tr>
                <th>Backend</th>
                <th>Address</th>
                <th>State</th>
                <th className="num">Queries</th>
                <th className="num">Latency</th>
              </tr>
            </thead>
            <tbody>
              {c.backends.map((b) => (
                <tr key={b.name}>
                  <td>{b.name}</td>
                  <td className="mono">{b.address ?? '—'}</td>
                  <td>
                    <span className={`dot ${b.up === null ? 'warn' : b.up ? 'ok' : 'bad'}`} />
                    {b.up === null ? '—' : b.up ? 'up' : 'down'}
                  </td>
                  <td className="num">{format(b.queriesPerSecond, 'perSecond')}</td>
                  <td className="num">{format(b.latencyMs, 'ms')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {range !== wanted && (
        <p className="muted small top-gap">
          Read directly, so the app only keeps the last 24 hours: the chart shows those. Read it through Prometheus for a longer history.
        </p>
      )}
      {historyError && <p className="warn-text small top-gap">History: {historyError}</p>}
      {h && !h.points.some((p) => p.values.some((v) => v !== null)) && <p className="muted small top-gap">No history in this range yet.</p>}
      {h?.points.some((p) => p.values.some((v) => v !== null)) && (
        <div className="companion-charts top-gap">
          {h.series.map((s, i) => (
            <LineChart
              key={s.id}
              label={s.label}
              unit={s.unit}
              step={h.step}
              span={rangeSeconds(range)}
              end={end}
              points={h.points.map((p) => [p.t, p.values.at(i) ?? null])}
              k={i}
            />
          ))}
        </div>
      )}
    </section>
  );
}

// The whole range is drawn, up to when it was loaded, so a short history
// sits at its time.
function LineChart({
  label,
  unit,
  step,
  span,
  end,
  points,
  k,
}: {
  label: string;
  unit: CompanionUnit;
  step: number;
  span: number;
  // When the history was loaded (Unix seconds).
  end: number;
  points: [number, number | null][];
  k: number;
}) {
  const W = 300;
  const H = 80;
  const values = points.flatMap(([, v]) => (v === null ? [] : [v]));
  const last = values.at(-1) ?? null;
  const t1 = Math.max(end, points.at(-1)?.[0] ?? 0);
  const t0 = t1 - span;
  const max = unit === 'percent' ? 100 : Math.max(0, ...values) * 1.1 || 1;
  const x = (t: number) => ((t - t0) / span) * W;
  const y = (v: number) => H - 2 - (v / max) * (H - 4);
  // Separate segments: a gap (no reading) is not drawn over.
  const segments: string[] = [];
  let cur: string[] = [];
  let prevT: number | null = null;
  for (const [t, v] of points) {
    if (v === null || (prevT !== null && t - prevT > step * 1.5)) {
      if (cur.length) segments.push(cur.join(' '));
      cur = [];
    }
    if (v !== null) cur.push(`${x(t).toFixed(1)},${y(v).toFixed(1)}`);
    prevT = t;
  }
  if (cur.length) segments.push(cur.join(' '));
  return (
    <div className="line-chart">
      <div className="row between small">
        <span className="muted">{label}</span>
        <span>{format(last, unit)}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${label} over time`}>
        {segments.map((pts) =>
          pts.includes(' ') ? (
            <polyline key={pts} className={`s${k % 6}`} points={pts} />
          ) : (
            <circle key={pts} className={`s${k % 6}`} cx={pts.split(',')[0]} cy={pts.split(',')[1]} r="1.5" />
          )
        )}
      </svg>
      <div className="row between tiny muted">
        <span>{new Date(t0 * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
        <span>max {format(values.length ? Math.max(...values) : null, unit)}</span>
      </div>
    </div>
  );
}

const dec = (v: number, digits: number) => v.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits });

export function format(v: number | null, unit: CompanionUnit): string {
  if (v === null) return '—';
  switch (unit) {
    case 'perSecond':
      // Home networks see a few queries a second at most: per minute reads better there.
      return v < 1 ? `${dec(v * 60, 1)}/min` : `${dec(v, 1)}/s`;
    case 'percent':
      return `${dec(v, 1)} %`;
    case 'ms':
      return `${dec(v, v < 10 ? 2 : 1)} ms`;
    case 'bytes':
      return v >= 1024 * 1024 ? `${dec(v / 1024 / 1024, 1)} MB` : `${dec(v / 1024, 0)} KB`;
    case 'seconds': {
      const d = Math.floor(v / 86400);
      const h = Math.floor((v % 86400) / 3600);
      const m = Math.floor((v % 3600) / 60);
      return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
    }
    case 'count':
      return fmt.format(Math.round(v));
  }
}
