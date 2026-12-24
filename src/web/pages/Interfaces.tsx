import { useCallback, useEffect, useState } from 'react';
import type { NetworkInterfaces, PiByteCount, PiInterface, PiNetworkInfo } from '../../shared/types.js';
import { ErrorBox, fmt, InstanceErrors, useBusy } from '../components';
import { useSiteGet } from '../instances';
import { latestOnly } from '../latest';

const family = (f: string) => (f === 'inet' ? 'IPv4' : f === 'inet6' ? 'IPv6' : f);

const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

// FTL scales byte counters itself: { value: 970.1, unit: "k" } is 970.1 kB.
const byteText = (b: PiByteCount | null | undefined) => (b ? `${decimal.format(b.value)} ${b.unit}B` : '—');
const count = (n: number | null | undefined) => (n === null || n === undefined ? '—' : fmt.format(n));

// As on Pi-hole's own Interfaces page, a link that reports no state of its
// own is named after what it is.
function stateText(i: PiInterface): string {
  const state = (i.state ?? 'unknown').toUpperCase();
  if (state !== 'UNKNOWN') return state;
  if (i.flags.includes('pointopoint')) return 'P2P';
  if (i.flags.includes('loopback')) return 'LOOPBACK';
  return state;
}

function linkDot(i: PiInterface): string {
  if (i.carrier === null) return 'dot';
  return i.carrier ? 'dot ok' : 'dot bad';
}

// Pi-hole's Tools → Interfaces page for every instance: default gateway,
// addresses, link state and traffic counters.
export function Interfaces() {
  const [data, setData] = useState<NetworkInterfaces | null>(null);
  const { busy, error, run } = useBusy();
  const [startLoad] = useState(latestOnly);
  const get = useSiteGet();
  const load = useCallback(
    () =>
      run(async () => {
        const latest = startLoad();
        const d = await get<NetworkInterfaces>('/api/network/interfaces');
        if (latest()) setData(d);
      }),
    [get, run, startLoad]
  );

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <header className="page-head">
        <h1>Interfaces</h1>
        <button type="button" onClick={() => void load()} disabled={busy}>
          Refresh
        </button>
      </header>
      <ErrorBox error={error} />
      {!data && busy && <div className="muted top-gap">Loading…</div>}
      {data && <InstanceErrors errors={data.errors} />}
      {data?.hosts.map((h) => <HostInterfaces key={h.instance} instance={h.instance} info={h} />)}
    </>
  );
}

function HostInterfaces({ instance, info }: { instance: string; info: PiNetworkInfo }) {
  const gatewayIfaces = new Set(info.gateway.map((g) => g.interface));
  return (
    <section className="top-gap">
      <h2>{instance}</h2>
      <div className="card">
        <b>Default gateway</b>
        {info.gateway.length === 0 ? (
          <div className="muted">None</div>
        ) : (
          <ul className="plain-list">
            {info.gateway.map((g) => (
              <li key={`${g.family}:${g.interface ?? ''}:${g.address ?? ''}`}>
                {family(g.family)} <span className="mono">{g.address ?? '—'}</span>
                {g.interface && (
                  <>
                    {' '}via <span className="mono">{g.interface}</span>
                  </>
                )}
                {g.local.length > 0 && (
                  <span className="muted">
                    {' '}· this host <span className="mono">{g.local.join(', ')}</span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      {info.interfaces.length === 0 ? (
        <div className="card muted top-gap">No interfaces.</div>
      ) : (
        <div className="table-wrap top-gap">
          <table className="matrix">
            <thead>
              <tr>
                <th>Interface</th>
                <th>State</th>
                <th>Hardware address</th>
                <th>Addresses</th>
                <th className="num">Received</th>
                <th className="num">Sent</th>
                <th className="num">Errors / dropped</th>
              </tr>
            </thead>
            <tbody>
              {info.interfaces.map((i) => (
                <tr key={i.name}>
                  <td>
                    <span className={`mono${gatewayIfaces.has(i.name) ? ' cell' : ''}`}>{i.name}</span>
                    {gatewayIfaces.has(i.name) && <span className="tag">gateway</span>}
                    <div className="small muted">
                      {[i.type, i.speed !== null && i.speed > 0 ? `${fmt.format(i.speed)} Mbit/s` : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </td>
                  <td className="nowrap">
                    <span
                      className={linkDot(i)}
                      title={i.carrier === null ? undefined : i.carrier ? 'Carrier' : 'No carrier'}
                    />
                    {stateText(i)}
                  </td>
                  <td className="mono">{i.hwaddr ?? '—'}</td>
                  <td>
                    {i.addresses.length === 0 && <span className="muted">—</span>}
                    {i.addresses.map((a) => (
                      <div key={`${a.family}:${a.address}`} title={a.flags.length ? `Flags: ${a.flags.join(', ')}` : undefined}>
                        <span className="mono wrap-any">
                          {a.address}
                          {a.prefixlen !== null && `/${String(a.prefixlen)}`}
                        </span>
                        {a.local && (
                          <span className="muted small">
                            {' '}local <span className="mono">{a.local}</span>
                          </span>
                        )}
                        <span className="muted small">
                          {' '}
                          {[family(a.family), a.addressType].filter(Boolean).join(', ')}
                        </span>
                      </div>
                    ))}
                  </td>
                  <td className="num nowrap">
                    {byteText(i.stats?.rxBytes)}
                    <div className="small muted">{count(i.stats?.rxPackets)} packets</div>
                  </td>
                  <td className="num nowrap">
                    {byteText(i.stats?.txBytes)}
                    <div className="small muted">{count(i.stats?.txPackets)} packets</div>
                  </td>
                  <td className="num nowrap">
                    <div>
                      RX {count(i.stats?.rxErrors)} / {count(i.stats?.rxDropped)}
                    </div>
                    <div>
                      TX {count(i.stats?.txErrors)} / {count(i.stats?.txDropped)}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
