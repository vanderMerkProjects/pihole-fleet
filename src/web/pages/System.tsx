import { type ReactNode, useCallback, useEffect, useState } from 'react';
import type { InstanceSystem, PiVersionPart, SystemOverview } from '../../shared/system.js';
import { field, own } from '../../shared/safe.js';
import type { InstanceResult } from '../../shared/types.js';
import { postJson, type Results } from '../api';
import { ErrorBox, fmt, InstanceErrors, ResultsPanel, useBusy } from '../components';
import { useSiteGet } from '../instances';
import { latestOnly } from '../latest';
import { TargetPicker, useConfirmChange, useTargets } from '../targets';

// Pi-hole's Settings → System page for every instance, side by side.

type Row = [label: string, value: (s: InstanceSystem) => ReactNode];

const pct = (part: number, whole: number) => (whole > 0 ? ` (${((100 * part) / whole).toFixed(1)}%)` : '');

// KiB → a readable size.
function size(kib: number): string {
  if (kib >= 1024 * 1024) return `${(kib / 1024 / 1024).toFixed(1)} GiB`;
  if (kib >= 1024) return `${(kib / 1024).toFixed(0)} MiB`;
  return `${fmt.format(kib)} KiB`;
}

function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${String(d)} ${d === 1 ? 'day' : 'days'} ${String(h)} h`;
  if (h) return `${String(h)} h ${String(m)} min`;
  return `${String(m)} min`;
}

function Version({ v }: { v: PiVersionPart }) {
  if (!v.local) return <span className="muted">—</span>;
  return (
    <>
      {v.local}
      {v.remote && v.remote !== v.local && <span className="warn-text small"> (update: {v.remote})</span>}
    </>
  );
}

function Temperature({ s }: { s: InstanceSystem }) {
  const t = s.sensors;
  if (t.cpuTemp === null) return <span className="muted">no sensor</span>;
  const text = `${t.cpuTemp.toFixed(1)} ${t.unit === 'K' ? 'K' : `°${t.unit}`}`;
  return t.cpuTemp >= t.hotLimit ? <span className="warn-text">{text} (hot)</span> : <>{text}</>;
}

const HOST: Row[] = [
  ['Hostname', (s) => s.host.hostname],
  ['Model', (s) => s.host.model ?? <span className="muted">—</span>],
  ['Kernel', (s) => <span className="small">{s.host.kernel}</span>],
  ['Uptime', (s) => duration(s.system.uptime)],
  ['CPU', (s) => `${String(s.system.cpu.cores)} cores, ${s.system.cpu.percent.toFixed(1)}% used (FTL ${s.ftl.cpuPercent.toFixed(1)}%)`],
  ['Load (1, 5, 15 min)', (s) => s.system.cpu.load.map((l) => l.toFixed(2)).join(' · ')],
  [
    'Memory',
    (s) =>
      `${size(s.system.memory.used)} of ${size(s.system.memory.total)} (${s.system.memory.percentUsed.toFixed(1)}%), FTL ${s.ftl.memPercent.toFixed(1)}%`,
  ],
  ['Swap', (s) => (s.system.swap.total ? `${size(s.system.swap.used)} of ${size(s.system.swap.total)} (${s.system.swap.percentUsed.toFixed(1)}%)` : 'none')],
  ['Temperature', (s) => <Temperature s={s} />],
  ['Processes', (s) => fmt.format(s.system.procs)],
];

const PIHOLE: Row[] = [
  ['Pi-hole', (s) => <Version v={s.versions.core} />],
  ['FTL', (s) => <Version v={s.versions.ftl} />],
  ['Web interface', (s) => <Version v={s.versions.web} />],
  ['Docker image', (s) => <Version v={s.versions.docker} />],
  [
    'FTL process',
    (s) => (
      <>
        PID {s.ftl.pid}, started {new Date(Date.now() - s.ftl.uptime * 1000).toLocaleString()}
      </>
    ),
  ],
  ['Clients (active / total)', (s) => `${fmt.format(s.ftl.clients.active)} / ${fmt.format(s.ftl.clients.total)}`],
  ['Domains on the blocklists', (s) => fmt.format(s.ftl.gravity)],
  ['Queries per second', (s) => s.ftl.queryFrequency.toFixed(2)],
  ['Privacy level', (s) => String(s.ftl.privacyLevel)],
  ['Restarts and flushes allowed', (s) => (s.ftl.allowDestructive ? 'yes' : <span className="warn-text">no</span>)],
];

const cacheUsed = (s: InstanceSystem) => s.metrics.cache.content.reduce((n, c) => n + c.valid + c.stale, 0);

const CACHE: Row[] = [
  ['Cache size', (s) => fmt.format(s.metrics.cache.size)],
  ['In use', (s) => `${fmt.format(cacheUsed(s))}${pct(cacheUsed(s), s.metrics.cache.size)}`],
  ['Inserted', (s) => fmt.format(s.metrics.cache.inserted)],
  ['Evicted while still valid', (s) => fmt.format(s.metrics.cache.evicted)],
  ['Expired', (s) => fmt.format(s.metrics.cache.expired)],
  ['Immortal (local records)', (s) => fmt.format(s.metrics.cache.immortal)],
];

// One row per record type found in any cache, the biggest first, "other" last.
function cacheTypeRows(systems: InstanceSystem[]): Row[] {
  const totals = new Map<string, number>();
  for (const s of systems) {
    for (const c of s.metrics.cache.content) totals.set(c.name, (totals.get(c.name) ?? 0) + c.valid + c.stale);
  }
  const names = [...totals.keys()].sort((a, b) =>
    a === 'OTHER' ? 1 : b === 'OTHER' ? -1 : (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || a.localeCompare(b)
  );
  return names.map((name): Row => [
    name === 'OTHER' ? 'Other records' : `${name} records`,
    (s) => {
      const c = s.metrics.cache.content.find((x) => x.name === name);
      if (!c) return '0';
      return c.stale ? `${fmt.format(c.valid)} (+${fmt.format(c.stale)} stale)` : fmt.format(c.valid);
    },
  ]);
}

const reply = (key: 'local' | 'forwarded' | 'optimized' | 'unanswered' | 'auth') => (s: InstanceSystem) =>
  `${fmt.format(field(s.metrics.replies, key))}${pct(field(s.metrics.replies, key), s.metrics.replies.sum)}`;

const REPLIES: Row[] = [
  ['Answered locally', reply('local')],
  ['Forwarded', reply('forwarded')],
  ['Answered from stale cache', reply('optimized')],
  ['Unanswered', reply('unanswered')],
  ['Authoritative', reply('auth')],
  ['Total', (s) => fmt.format(s.metrics.replies.sum)],
];

const dhcp = (key: Exclude<keyof InstanceSystem['metrics']['dhcp'], 'leases'>) => (s: InstanceSystem) => fmt.format(field(s.metrics.dhcp, key));

const DHCP: Row[] = [
  ['DISCOVER', dhcp('discover')],
  ['OFFER', dhcp('offer')],
  ['REQUEST', dhcp('request')],
  ['ACK', dhcp('ack')],
  ['NAK', dhcp('nak')],
  ['DECLINE', dhcp('decline')],
  ['INFORM', dhcp('inform')],
  ['RELEASE', dhcp('release')],
  ['Not answered', dhcp('noanswer')],
  ['BOOTP', dhcp('bootp')],
  ['PXE', dhcp('pxe')],
  ['IPv4 leases (allocated / pruned)', (s) => `${fmt.format(s.metrics.dhcp.leases.allocated4)} / ${fmt.format(s.metrics.dhcp.leases.pruned4)}`],
  ['IPv6 leases (allocated / pruned)', (s) => `${fmt.format(s.metrics.dhcp.leases.allocated6)} / ${fmt.format(s.metrics.dhcp.leases.pruned6)}`],
];

function Section({ title, rows, names, data }: { title: string; rows: Row[]; names: string[]; data: SystemOverview }) {
  return (
    <section className="card">
      <h2>{title}</h2>
      <div className="table-wrap">
        <table className="compact">
          <thead>
            <tr>
              <th />
              {names.map((n) => (
                <th key={n}>{n}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, value]) => (
              <tr key={label}>
                <th>{label}</th>
                {names.map((n) => {
                  const s = own(data.systems, n);
                  return <td key={n}>{s ? value(s) : null}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const ACTIONS = {
  restartdns: {
    title: 'Restart DNS',
    confirm: 'The DNS resolver restarts on one Pi-hole at a time. The DNS cache is emptied.',
  },
  flushlogs: {
    title: 'Flush logs',
    confirm: 'Empties the DNS log (pihole.log). The queries in Pi-hole\'s database and query log stay.',
  },
  flushnetwork: {
    title: 'Flush network table',
    confirm: 'Deletes every device and address from the network table. Pi-hole fills it again as devices send queries.',
  },
} as const;
type Action = keyof typeof ACTIONS;

export function System() {
  const [data, setData] = useState<SystemOverview | null>(null);
  const targets = useTargets();
  const confirm = useConfirmChange();
  const [results, setResults] = useState<{ title: string; results: InstanceResult[] } | null>(null);
  const { busy, error, run } = useBusy();
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();
  const load = useCallback(
    () =>
      run(async () => {
        const latest = startLoad();
        const d = await get<SystemOverview>('/api/system');
        if (latest()) setData(d);
      }),
    [get, run, startLoad]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (action: Action) => {
    const a = field(ACTIONS, action);
    const target = await confirm({ title: a.title, hosts: targets.names, detail: a.confirm, action: a.title, danger: true });
    if (!target) return;
    const r = await run(() => postJson<Results>(`/api/actions/${action}`, target));
    if (!r) return;
    setResults({ title: a.title, results: r.results });
    await load();
  };

  const names = data ? data.instances.filter((n) => Object.hasOwn(data.systems, n)) : [];
  const systems = names.map((n) => own(data?.systems, n)).filter((s): s is InstanceSystem => Boolean(s));
  const refused = names.filter((n) => own(data?.systems, n)?.ftl.allowDestructive === false);

  return (
    <>
      <header className="page-head">
        <h1>System</h1>
        <button type="button" onClick={() => void load()} disabled={busy}>
          Refresh
        </button>
      </header>
      <ErrorBox error={error} />
      {results && <ResultsPanel title={results.title} results={results.results} onClose={() => { setResults(null); }} />}

      <section className="card">
        <h2>Actions</h2>
        <div className="row gap wrap">
          <TargetPicker targets={targets} label="Instances" />
          {(Object.keys(ACTIONS) as Action[]).map((a) => (
            <button key={a} type="button" className="danger" onClick={() => void act(a)} disabled={busy || targets.names.length === 0}>
              {field(ACTIONS, a).title}…
            </button>
          ))}
        </div>
        <p className="muted small">DNS restarts run one instance at a time; the next waits until the previous answers again.</p>
        {refused.length > 0 && (
          <p className="warn-text small">
            {refused.join(', ')} {refused.length === 1 ? 'refuses' : 'refuse'} restarts and flushes: turn on
            webserver.api.allow_destructive in its settings first.
          </p>
        )}
      </section>

      {data && <InstanceErrors errors={data.errors} />}
      {data && names.length > 0 && (
        <>
          <Section title="Host" rows={HOST} names={names} data={data} />
          <Section title="Pi-hole" rows={PIHOLE} names={names} data={data} />
          <Section title="DNS cache" rows={[...CACHE, ...cacheTypeRows(systems)]} names={names} data={data} />
          <Section title="DNS replies" rows={REPLIES} names={names} data={data} />
          <Section title="DHCP" rows={DHCP} names={names} data={data} />
        </>
      )}
    </>
  );
}
