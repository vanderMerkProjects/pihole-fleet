import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { CombinedStats, CountItem, HistoryPoint, InstanceResult, InstanceStatus } from '../../shared/types.js';
import { own } from '../../shared/safe.js';
import { getJson, postJson, type Results } from '../api';
import { ErrorBox, fmt, InstanceErrors, ResultsPanel, timeAgo, useBusy } from '../components';

const RANGES = [
  ['24h', 'Last 24 hours'],
  ['7d', '7 days'],
  ['30d', '30 days'],
  ['90d', '90 days'],
] as const;

export function Dashboard() {
  const [range, setRange] = useState<string>('24h');
  // Statistics carry the range they were loaded for and only show under that
  // range: a late or failed load can never put one range's numbers under
  // another's name.
  const [loaded, setLoaded] = useState<{ range: string; stats: CombinedStats } | null>(null);
  const stats = loaded?.range === range ? loaded.stats : null;
  const [status, setStatus] = useState<InstanceStatus[] | null>(null);
  const [results, setResults] = useState<InstanceResult[] | null>(null);
  const [perInstance, setPerInstance] = useState(false);
  const { busy, error, run } = useBusy();

  // Each load gets a sequence number; a response from an older load (e.g. a
  // slow 90-day request after switching to 24 h) is dropped.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const seq = ++latest.current;
    const [s, st] = await Promise.all([
      getJson<CombinedStats>(`/api/stats?range=${range}`),
      getJson<InstanceStatus[]>('/api/status'),
    ]);
    if (seq !== latest.current) return;
    setLoaded({ range, stats: s });
    setStatus(st);
  }, [range]);

  useEffect(() => {
    void run(load);
    const t = setInterval(() => void load().catch(() => undefined), 30_000);
    return () => { clearInterval(t); };
  }, [load, run]);

  // Always reload with the *current* range, even if it changed while a write
  // was in flight.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  const setBlocking = async (blocking: boolean, timer: number | null) => {
    const r = await run(() => postJson<Results>('/api/blocking', { blocking, timer }));
    if (r) {
      setResults(r.results);
      // A failed reload shows its error; the blocking change itself is done.
      await run(() => loadRef.current());
    }
  };

  return (
    <>
      <header className="page-head">
        <h1>Dashboard</h1>
        <div className="row gap">
          <select value={range} onChange={(e) => { setRange(e.target.value); }} aria-label="Time range">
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
      {results && <ResultsPanel title="Blocking" results={results} onClose={() => { setResults(null); }} />}

      <section className="cards">
        {status?.map((s) => (
          <div key={s.name} className={`card instance ${s.reachable ? '' : 'down'}`}>
            <div className="row between">
              <strong>{s.name}</strong>
              <span className={`badge ${!s.reachable ? 'missing' : s.blocking === 'enabled' ? 'same' : 'differs'}`}>
                {!s.reachable ? 'unreachable' : `blocking ${s.blocking}`}
              </span>
            </div>
            {s.reachable ? (
              <dl>
                <dt>Version</dt>
                <dd>{s.version ?? '—'}</dd>
                <dt>Gravity</dt>
                <dd>
                  {s.domainsBlocked != null ? fmt.format(s.domainsBlocked) : '—'} domains · {timeAgo(s.gravityLastUpdate)}
                </dd>
                {s.blockingTimer ? (
                  <>
                    <dt>Re-enables in</dt>
                    <dd>{Math.round(s.blockingTimer / 60)} min</dd>
                  </>
                ) : null}
                {s.messages ? (
                  <>
                    <dt>Messages</dt>
                    <dd>
                      <Link to="/messages" className="warn-text">
                        {s.messages} diagnosis message(s)
                      </Link>
                    </dd>
                  </>
                ) : null}
              </dl>
            ) : (
              <p className="muted small">{s.error}</p>
            )}
          </div>
        ))}
        <div className="card">
          <strong>Blocking on all</strong>
          <div className="row gap wrap top-gap">
            <button type="button" onClick={() => void setBlocking(true, null)} disabled={busy}>
              Enable
            </button>
            <button type="button" onClick={() => void setBlocking(false, 300)} disabled={busy}>
              Disable 5 min
            </button>
            <button type="button" onClick={() => void setBlocking(false, 1800)} disabled={busy}>
              30 min
            </button>
            <button type="button" className="danger" onClick={() => void setBlocking(false, null)} disabled={busy}>
              Disable
            </button>
          </div>
        </div>
      </section>

      {stats && (
        <>
          <InstanceErrors errors={stats.errors} />
          <section className="stat-row">
            <Stat label="Total queries" value={fmt.format(stats.totals.queries)} />
            <Stat label="Blocked" value={fmt.format(stats.totals.blocked)} />
            <Stat label="Blocked %" value={`${stats.totals.percentBlocked.toFixed(1)}%`} />
            {stats.totals.activeClients != null && (
              <Stat label="Active clients" value={fmt.format(stats.totals.activeClients)} note="summed per instance" />
            )}
          </section>
          <section className="card">
            <div className="row between">
              <h2>Queries over time</h2>
              <label className="small">
                <input type="checkbox" checked={perInstance} onChange={(e) => { setPerInstance(e.target.checked); }} /> per
                instance
              </label>
            </div>
            <HistoryChart points={stats.history} instances={stats.instances} perInstance={perInstance} />
            <table className="compact top-gap">
              <thead>
                <tr>
                  <th>Instance</th>
                  <th className="num">Queries</th>
                  <th className="num">Blocked</th>
                  <th className="num">%</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(stats.totals.perInstance).map(([i, t]) => (
                  <tr key={i}>
                    <td>{i}</td>
                    <td className="num">{fmt.format(t.queries)}</td>
                    <td className="num">{fmt.format(t.blocked)}</td>
                    <td className="num">{t.percentBlocked.toFixed(1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="grid-2">
            <TopList title="Top permitted domains" items={stats.topDomains} depth={stats.topDepth} />
            <TopList title="Top blocked domains" items={stats.topBlocked} depth={stats.topDepth} />
            <TopList title="Top clients" items={stats.topClients} depth={stats.topDepth} />
            <TopList title="Upstreams" items={stats.upstreams} />
          </section>
        </>
      )}
    </>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="card stat">
      <div className="muted small">{label}</div>
      <div className="stat-value">{value}</div>
      {note && <div className="muted tiny">{note}</div>}
    </div>
  );
}

function TopList({ title, items, depth }: { title: string; items: CountItem[]; depth?: number }) {
  const max = Math.max(1, ...items.map((i) => i.count));
  return (
    <div className="card">
      <h2 title={depth ? `Combined from each instance's top ${depth}` : undefined}>{title}</h2>
      {items.length === 0 && <p className="muted">No data</p>}
      <ol className="toplist">
        {items.map((i) => (
          <li key={i.key} title={Object.entries(i.perInstance).map(([n, c]) => `${n}: ${fmt.format(c)}`).join('\n')}>
            <span className="bar" ref={(el) => el?.style.setProperty('--w', `${(i.count / max) * 100}%`)} />
            <span className="label">{i.label}</span>
            <span className="num">{fmt.format(i.count)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

const SERIES_CLASSES = ['s0', 's1', 's2', 's3', 's4', 's5'];

function HistoryChart({
  points,
  instances,
  perInstance,
}: {
  points: HistoryPoint[];
  instances: string[];
  perInstance: boolean;
}) {
  if (points.length === 0) return <p className="muted">No history</p>;
  const W = 900;
  const H = 180;
  const pad = 4;
  const max = Math.max(1, ...points.map((p) => p.total));
  const bw = (W - pad * 2) / points.length;
  const y = (v: number) => H - (v / max) * (H - 10);
  const first = points[0]?.timestamp ?? 0;
  const last = points[points.length - 1]?.timestamp ?? 0;
  const label = (ts: number) =>
    new Date(ts * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  return (
    <div className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Queries over time">
        {points.map((p, idx) => {
          const x = pad + idx * bw;
          const w = Math.max(bw - 1, 0.5);
          if (perInstance) {
            let acc = 0;
            return (
              <g key={p.timestamp}>
                {instances.map((inst, k) => {
                  const v = own(p.perInstance, inst)?.total ?? 0;
                  const top = y(acc + v);
                  const h = y(acc) - top;
                  acc += v;
                  return <rect key={inst} className={SERIES_CLASSES[k % SERIES_CLASSES.length]} x={x} y={top} width={w} height={h} />;
                })}
                <title>{`${label(p.timestamp)}\n${instances.map((i) => `${i}: ${own(p.perInstance, i)?.total ?? 0}`).join('\n')}`}</title>
              </g>
            );
          }
          const allowed = p.total - p.blocked;
          return (
            <g key={p.timestamp}>
              <rect className="allowed" x={x} y={y(allowed)} width={w} height={H - y(allowed)} />
              <rect className="blocked" x={x} y={y(p.total)} width={w} height={y(allowed) - y(p.total)} />
              <title>{`${label(p.timestamp)}\ntotal ${p.total}, blocked ${p.blocked}`}</title>
            </g>
          );
        })}
      </svg>
      <div className="row between tiny muted">
        <span>{label(first)}</span>
        <span className="legend">
          {perInstance ? (
            instances.map((i, k) => (
              <span key={i}>
                <i className={SERIES_CLASSES[k % SERIES_CLASSES.length]} /> {i}
              </span>
            ))
          ) : (
            <>
              <span>
                <i className="allowed" /> permitted
              </span>
              <span>
                <i className="blocked" /> blocked
              </span>
            </>
          )}
        </span>
        <span>{label(last)}</span>
      </div>
    </div>
  );
}
