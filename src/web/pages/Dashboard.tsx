import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { ClientActivity, CombinedStats, CountItem, HistoryPoint, InstanceResult, InstanceStatus } from '../../shared/types.js';
import { own } from '../../shared/safe.js';
import { postJson, type Results } from '../api';
import { assignSlots } from '../chartColours';
import { ErrorBox, fmt, InstanceErrors, ResultsPanel, timeAgo, useBusy } from '../components';
import { useFleet, useInstances, useSiteGet } from '../instances';
import { useConfirmChange } from '../targets';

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
  const get = useSiteGet();
  const instances = useInstances();
  const { sites } = useFleet();
  const site = sites.length > 1 ? sites.find((s) => s.id === instances.at(0)?.site) : undefined;
  const confirm = useConfirmChange();
  const load = useCallback(async () => {
    const seq = ++latest.current;
    const [s, st] = await Promise.all([
      get<CombinedStats>(`/api/stats?range=${range}`),
      get<InstanceStatus[]>('/api/status'),
    ]);
    if (seq !== latest.current) return;
    setLoaded({ range, stats: s });
    setStatus(st);
  }, [get, range]);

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
    const target = await confirm({
      title: blocking ? 'Enable blocking' : `Disable blocking${timer ? ` for ${String(timer / 60)} minutes` : ''}`,
      hosts: instances.map((i) => i.name),
      action: blocking ? 'Enable' : 'Disable',
      danger: !blocking,
    });
    if (!target) return;
    const r = await run(() => postJson<Results>('/api/blocking', { blocking, timer, ...target }));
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
          <strong>Blocking on all{site && ` of ${site.name}`}</strong>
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
          <div className="chart-grid">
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
            <section className="card">
              <h2>Client activity</h2>
              <InstanceErrors errors={stats.clientActivity.errors} />
              <ClientActivityChart activity={stats.clientActivity} />
            </section>
          </div>
          <section className="grid-2 top-lists">
            <TopList
              title="Query types"
              items={stats.queryTypes.types.filter((i) => i.count > 0)}
              errors={stats.queryTypes.errors}
              share
            />
            <TopList title="Upstreams" items={stats.upstreams} />
            <TopList title="Top permitted domains" items={stats.topDomains} depth={stats.topDepth} />
            <TopList title="Top blocked domains" items={stats.topBlocked} depth={stats.topDepth} />
            <TopList title="Top clients" items={stats.topClients} depth={stats.topDepth} />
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

// With `share`, each count also shows its part of the list's total.
function TopList({
  title,
  items,
  depth,
  share,
  errors,
}: {
  title: string;
  items: CountItem[];
  depth?: number;
  share?: boolean;
  errors?: Record<string, string>;
}) {
  const max = Math.max(1, ...items.map((i) => i.count));
  const total = items.reduce((a, i) => a + i.count, 0);
  return (
    <div className="card">
      <h2 title={depth ? `Combined from each instance's top ${depth}` : undefined}>{title}</h2>
      {errors && <InstanceErrors errors={errors} />}
      {items.length === 0 && <p className="muted">No data</p>}
      <ol className="toplist">
        {items.map((i) => (
          <li key={i.key} title={Object.entries(i.perInstance).map(([n, c]) => `${n}: ${fmt.format(c)}`).join('\n')}>
            <span className="bar" ref={(el) => el?.style.setProperty('--w', `${(i.count / max) * 100}%`)} />
            <span className="label">{i.label}</span>
            <span className="num">
              {fmt.format(i.count)}
              {share && total > 0 && <span className="muted"> · {((i.count / total) * 100).toFixed(1)}%</span>}
            </span>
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
  const label = chartTime;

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

// Client series colours. In this order the shared series colours keep
// neighbouring segments apart for colour-blind readers, so segments are
// stacked in slot order too.
const CLIENT_CLASSES = ['s0', 's1', 's3', 's2', 's5', 's4'];

const chartTime = (ts: number) =>
  new Date(ts * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function ClientActivityChart({ activity }: { activity: ClientActivity }) {
  const { clients, history, others } = activity;
  // A client keeps its colour across refreshes while it stays among the
  // busiest, whatever its rank or the other clients do. The stack and the
  // legend follow the colour order; the table stays ranked.
  const slotsRef = useRef<ReadonlyMap<string, number>>(new Map());
  const slots = assignSlots(slotsRef.current, clients.map((c) => c.key), CLIENT_CLASSES.length);
  slotsRef.current = slots;
  if (history.length === 0 || (clients.length === 0 && others === 0)) return <p className="muted">No client activity</p>;
  const slotOf = (key: string) => slots.get(key) ?? 0;
  const bySlot = clients.map((c, k) => ({ c, k })).sort((a, b) => slotOf(a.c.key) - slotOf(b.c.key));
  const classOf = (key: string) => CLIENT_CLASSES.at(slotOf(key));
  const W = 900;
  const H = 180;
  const pad = 4;
  const sumOf = (p: (typeof history)[number]) => p.counts.reduce((a, n) => a + n, 0) + p.others;
  const max = Math.max(1, ...history.map(sumOf));
  const bw = (W - pad * 2) / history.length;
  const y = (v: number) => H - (v / max) * (H - 10);
  const first = history[0]?.timestamp ?? 0;
  const last = history[history.length - 1]?.timestamp ?? 0;
  const total = clients.reduce((a, c) => a + c.count, 0) + others;
  const pct = (n: number) => (total > 0 ? ((n / total) * 100).toFixed(1) : '0.0');

  return (
    <div className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Client activity">
        {history.map((p, idx) => {
          const x = pad + idx * bw;
          const w = Math.max(bw - 1, 0.5);
          let acc = 0;
          const seg = (key: string, cls: string | undefined, v: number) => {
            const top = y(acc + v);
            const h = y(acc) - top;
            acc += v;
            return v > 0 ? <rect key={key} className={cls} x={x} y={top} width={w} height={h} /> : null;
          };
          return (
            <g key={p.timestamp}>
              {bySlot.map(({ c, k }) => seg(c.key, classOf(c.key), p.counts.at(k) ?? 0))}
              {seg('others', 'other', p.others)}
              <title>
                {[
                  chartTime(p.timestamp),
                  ...clients.flatMap((c, k) => ((p.counts.at(k) ?? 0) > 0 ? [`${c.label}: ${fmt.format(p.counts.at(k) ?? 0)}`] : [])),
                  ...(p.others > 0 ? [`other clients: ${fmt.format(p.others)}`] : []),
                ].join('\n')}
              </title>
            </g>
          );
        })}
      </svg>
      <div className="row between tiny muted">
        <span>{chartTime(first)}</span>
        <span className="legend">
          {bySlot.map(({ c }) => (
            <span key={c.key}>
              <i className={classOf(c.key)} /> {c.label}
            </span>
          ))}
          {others > 0 && (
            <span>
              <i className="other" /> other clients
            </span>
          )}
        </span>
        <span>{chartTime(last)}</span>
      </div>
      <table className="compact top-gap">
        <thead>
          <tr>
            <th>Client</th>
            <th className="num">Queries</th>
            <th className="num">%</th>
          </tr>
        </thead>
        <tbody>
          {clients.map((c) => (
            <tr key={c.key} title={Object.entries(c.perInstance).map(([n, v]) => `${n}: ${fmt.format(v)}`).join('\n')}>
              <td>
                <span className="legend">
                  <i className={classOf(c.key)} />
                </span>{' '}
                {c.label}
                {c.label !== c.key && <span className="muted small"> {c.key}</span>}
              </td>
              <td className="num">{fmt.format(c.count)}</td>
              <td className="num">{pct(c.count)}</td>
            </tr>
          ))}
          {others > 0 && (
            <tr>
              <td>
                <span className="legend">
                  <i className="other" />
                </span>{' '}
                other clients
              </td>
              <td className="num">{fmt.format(others)}</td>
              <td className="num">{pct(others)}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
