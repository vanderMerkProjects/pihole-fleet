import { useCallback, useEffect, useState } from 'react';
import type { DhcpLeases as DhcpLeasesData, FleetDhcpLease } from '../../shared/system.js';
import { own } from '../../shared/safe.js';
import type { InstanceResult } from '../../shared/types.js';
import { postJson, type Results } from '../api';
import { ErrorBox, InstanceErrors, ResultsPanel, useBusy } from '../components';
import { useSiteGet } from '../instances';
import { latestOnly } from '../latest';
import { useConfirmChange } from '../targets';

// Pi-hole's "Currently active DHCP leases" (Settings → DHCP) for every
// instance. The DHCP server itself is set up on the settings pages.

// How long until the lease ends; the exact time is in the cell's tooltip.
function expiresIn(epochSeconds: number): string {
  if (epochSeconds === 0) return 'never';
  const left = epochSeconds - Date.now() / 1000;
  if (left <= 0) return 'expired';
  if (left < 5400) return `in ${String(Math.max(1, Math.round(left / 60)))} min`;
  if (left < 129600) return `in ${String(Math.round(left / 3600))} h`;
  return `in ${String(Math.round(left / 86400))} days`;
}

export function DhcpLeases() {
  const [data, setData] = useState<DhcpLeasesData | null>(null);
  const [failed, setFailed] = useState<InstanceResult[] | null>(null);
  const { busy, error, run } = useBusy();
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();
  const confirm = useConfirmChange();
  const load = useCallback(
    () =>
      run(async () => {
        const latest = startLoad();
        const d = await get<DhcpLeasesData>('/api/dhcp/leases');
        if (latest()) setData(d);
      }),
    [get, run, startLoad]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (l: FleetDhcpLease) => {
    const who = l.name ? `${l.ip} (${l.name})` : l.ip;
    const target = await confirm({
      title: `Delete the lease of ${who}`,
      hosts: [l.instance],
      detail: 'The device gets a new lease, maybe with another address, when it next asks.',
      action: 'Delete',
      danger: true,
    });
    if (!target) return;
    const r = await run(() => postJson<Results>('/api/dhcp/leases/delete', { instance: l.instance, ip: l.ip }));
    if (!r) return;
    // A deleted lease simply leaves the list; only a failure is reported.
    setFailed(r.results.some((x) => !x.ok) ? r.results : null);
    await load();
  };

  const answered = data ? data.instances.filter((n) => Object.hasOwn(data.dhcpActive, n)) : [];
  const off = answered.filter((n) => own(data?.dhcpActive, n) === false);
  const allOff = answered.length > 0 && off.length === answered.length;

  return (
    <>
      <header className="page-head">
        <h1>DHCP leases</h1>
        <button type="button" onClick={() => void load()} disabled={busy}>
          Refresh
        </button>
      </header>
      <ErrorBox error={error} />
      {failed && <ResultsPanel title="Delete lease" results={failed} onClose={() => { setFailed(null); }} />}
      {data && <InstanceErrors errors={data.errors} />}
      {data && off.length > 0 && (
        <div className="card muted">
          {allOff
            ? `The DHCP server is off on ${answered.length === 1 ? answered[0] ?? '' : `every instance (${answered.join(', ')})`}.`
            : `The DHCP server is off on ${off.join(', ')}.`}
          {data.leases.some((l) => off.includes(l.instance)) && ' Leases listed for an instance whose server is off are left over from when it was on.'}
        </div>
      )}
      {data && answered.length > 0 && data.leases.length === 0 && !allOff && (
        <div className="card muted">No active DHCP leases.</div>
      )}
      {data && data.leases.length > 0 && (
        <div className="table-wrap">
          <table className="matrix">
            <thead>
              <tr>
                <th>Instance</th>
                <th>IP address</th>
                <th>Hostname</th>
                <th>MAC address</th>
                <th>Expires</th>
                <th>Client ID</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.leases.map((l) => (
                <tr key={`${l.instance}:${l.ip}`}>
                  <td>{l.instance}</td>
                  <td className="mono">{l.ip}</td>
                  <td>{l.name ?? <span className="muted">—</span>}</td>
                  <td className="mono">{l.hwaddr}</td>
                  <td className="nowrap" title={l.expires ? new Date(l.expires * 1000).toLocaleString() : undefined}>
                    {expiresIn(l.expires)}
                  </td>
                  <td className="mono nowrap">{l.clientid ?? <span className="muted">—</span>}</td>
                  <td>
                    <button type="button" onClick={() => void remove(l)} disabled={busy}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
