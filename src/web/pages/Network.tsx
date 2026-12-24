import { useCallback, useEffect, useMemo, useState } from 'react';
import type { InstanceResult, NetworkDevice, NetworkDevices } from '../../shared/types.js';
import { postJson, type Results } from '../api';
import { ErrorBox, fmt, InstanceErrors, ResultsPanel, timeAgo, useBusy } from '../components';
import { useSiteGet } from '../instances';
import { latestOnly } from '../latest';
import { useConfirmChange } from '../targets';

const DAY = 86400;

const fullTime = (t: number) => (t ? new Date(t * 1000).toLocaleString() : 'never');

// As on Pi-hole's own Network page: active within a day, seen before, or a
// device that never sent a query through this Pi-hole.
function activity(d: NetworkDevice): { cls: 'ok' | 'warn' | 'bad'; label: string } {
  if (!d.lastQuery) return { cls: 'bad', label: 'Never queried this Pi-hole' };
  if (Date.now() / 1000 - d.lastQuery < DAY) return { cls: 'ok', label: 'Queried within the last 24 hours' };
  return { cls: 'warn', label: 'No queries in the last 24 hours' };
}

function matches(d: NetworkDevice, q: string): boolean {
  if (!q) return true;
  return [d.hwaddr, d.macVendor, d.interface, ...d.ips.flatMap((a) => [a.ip, a.name ?? ''])].some((s) =>
    s.toLowerCase().includes(q)
  );
}

// The devices each Pi-hole has seen (Pi-hole's Tools → Network page), all
// instances in one table.
export function Network() {
  const [data, setData] = useState<NetworkDevices | null>(null);
  const [failed, setFailed] = useState<InstanceResult[] | null>(null);
  const [search, setSearch] = useState('');
  const [instance, setInstance] = useState('');
  const { busy, error, run } = useBusy();
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();
  const confirm = useConfirmChange();
  const load = useCallback(
    () =>
      run(async () => {
        const latest = startLoad();
        const d = await get<NetworkDevices>('/api/network/devices');
        if (latest()) setData(d);
      }),
    [get, run, startLoad]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.devices ?? []).filter((d) => (!instance || d.instance === instance) && matches(d, q));
  }, [data, search, instance]);

  const remove = async (d: NetworkDevice) => {
    // Pi-hole adds a device again when it shows up, but its address and
    // query history is gone for good.
    const target = await confirm({
      title: `Delete ${d.hwaddr || 'this device'} from the network table`,
      hosts: [d.instance],
      detail: "Its addresses and query history there can't be restored.",
      action: 'Delete',
      danger: true,
    });
    if (!target) return;
    const r = await run(() => postJson<Results>('/api/network/devices/delete', { instance: d.instance, id: d.id }));
    if (!r) return;
    // A deleted device simply leaves the list; only a failure is reported.
    setFailed(r.results.some((x) => !x.ok) ? r.results : null);
    await load();
  };

  return (
    <>
      <header className="page-head">
        <h1>Network</h1>
        <button type="button" onClick={() => void load()} disabled={busy}>
          Refresh
        </button>
      </header>
      <ErrorBox error={error} />
      {failed && <ResultsPanel title="Delete device" results={failed} onClose={() => { setFailed(null); }} />}
      {!data && busy && <div className="muted top-gap">Loading…</div>}
      {data && <InstanceErrors errors={data.errors} />}
      {data && data.truncated.length > 0 && (
        <div className="note">
          {data.truncated.join(', ')}: only the most recently active devices are shown.
        </div>
      )}
      {data && (
        <div className="toolbar">
          <input
            type="search"
            placeholder="Search addresses, names or vendors"
            value={search}
            onChange={(e) => { setSearch(e.target.value); }}
          />
          {data.instances.length > 1 && (
            <select value={instance} onChange={(e) => { setInstance(e.target.value); }} aria-label="Instance">
              <option value="">All instances</option>
              {data.instances.map((i) => (
                <option key={i} value={i}>
                  {i}
                </option>
              ))}
            </select>
          )}
          <span className="muted small">
            {shown.length === data.devices.length
              ? `${fmt.format(data.devices.length)} devices`
              : `${fmt.format(shown.length)} of ${fmt.format(data.devices.length)} devices`}
          </span>
        </div>
      )}
      {data && shown.length === 0 && (
        <div className="card muted top-gap">
          {data.devices.length ? 'No devices match.' : 'No devices.'}
        </div>
      )}
      {shown.length > 0 && (
        <div className="table-wrap top-gap">
          <table className="matrix">
            <thead>
              <tr>
                <th>Instance</th>
                <th>Hardware address</th>
                <th>Interface</th>
                <th>IP addresses</th>
                <th>First seen</th>
                <th>Last query</th>
                <th className="num">Queries</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((d) => {
                const act = activity(d);
                return (
                  <tr key={`${d.instance}:${String(d.id)}`}>
                    <td>{d.instance}</td>
                    <td>
                      <div className="nowrap">
                        <span className={`dot ${act.cls}`} title={act.label} />
                        <span className="mono">{d.hwaddr}</span>
                      </div>
                      {d.macVendor && <div className="small muted">{d.macVendor}</div>}
                    </td>
                    <td className="mono">{d.interface}</td>
                    <td>
                      {d.ips.map((a) => (
                        <div key={a.ip} title={a.lastSeen ? `Last seen ${fullTime(a.lastSeen)}` : undefined}>
                          <span className="mono wrap-any">{a.ip}</span>
                          {a.name && <span className="muted"> ({a.name})</span>}
                        </div>
                      ))}
                      {d.ipsTruncated && <div className="small muted">Older addresses not shown</div>}
                    </td>
                    <td className="nowrap" title={fullTime(d.firstSeen)}>
                      {timeAgo(d.firstSeen)}
                    </td>
                    <td className="nowrap" title={fullTime(d.lastQuery)}>
                      {d.lastQuery ? timeAgo(d.lastQuery) : 'never'}
                    </td>
                    <td className="num">{fmt.format(d.numQueries)}</td>
                    <td>
                      <button type="button" onClick={() => void remove(d)} disabled={busy}>
                        Delete
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
