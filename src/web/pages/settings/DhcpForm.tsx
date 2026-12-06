// DHCP settings, like Pi-hole's Settings → DHCP page: the server, its address
// range and options, and static leases (dhcp.hosts). Current leases are on
// their own page.

import {
  dhcpRangeProblems,
  duplicateMacs,
  formatStaticLease,
  leaseTimeProblem,
  parseList,
  parseStaticLease,
  type StaticLease,
  staticLeaseProblem,
} from '../../../shared/pihole-forms.js';
import { field } from '../../../shared/safe.js';
import type { SettingsDiff } from '../../../shared/types.js';
import type { Selection } from '../../components';
import { type Change, CheckField, Help, Section, SettingsForm, TextField, useEditable } from './form';
import { useListEditor } from './lists';

const PATHS = [
  'dhcp.active',
  'dhcp.start',
  'dhcp.end',
  'dhcp.router',
  'dhcp.netmask',
  'dhcp.leaseTime',
  'dhcp.ipv6',
  'dhcp.rapidCommit',
  'dhcp.multiDNS',
  'dhcp.ignoreUnknownClients',
  'dhcp.hosts',
];

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function problems(value: (path: string) => unknown, changed: (path: string) => boolean): string[] {
  const out: string[] = [];
  const range = ['dhcp.active', 'dhcp.start', 'dhcp.end', 'dhcp.router', 'dhcp.netmask'];
  if (range.some(changed)) {
    out.push(
      ...dhcpRangeProblems({
        active: value('dhcp.active') === true,
        start: str(value('dhcp.start')),
        end: str(value('dhcp.end')),
        router: str(value('dhcp.router')),
        netmask: str(value('dhcp.netmask')),
      })
    );
  }
  if (changed('dhcp.leaseTime')) {
    const p = leaseTimeProblem(str(value('dhcp.leaseTime')));
    if (p) out.push(`Lease time: ${p}.`);
  }
  if (changed('dhcp.hosts')) {
    const leases = parseList(strings(value('dhcp.hosts')), parseStaticLease).flatMap((it) => ('row' in it ? [it.row] : []));
    for (const l of leases) {
      const p = staticLeaseProblem(l);
      if (p) out.push(`Static lease ${formatStaticLease(l) || '(empty)'}: ${p}.`);
    }
    for (const mac of duplicateMacs(leases)) out.push(`Static leases: ${mac} is listed more than once.`);
  }
  return out;
}

export function DhcpForm({ diff, onApply }: { diff: SettingsDiff; onApply: (changes: Change[], targets: Selection) => void }) {
  return (
    <SettingsForm diff={diff} paths={PATHS} problems={problems} onApply={onApply}>
      <div className="grid-2 form-grid">
        <Section title="DHCP server">
          <CheckField
            path="dhcp.active"
            label="DHCP server enabled"
            help="Turn off your router's DHCP server when Pi-hole hands out addresses. Running it on more than one Pi-hole in the same network makes them compete."
          />
          <TextField path="dhcp.start" label="Range start" placeholder="192.168.0.10" />
          <TextField path="dhcp.end" label="Range end" placeholder="192.168.0.250" />
          <TextField path="dhcp.router" label="Router (gateway) IP address" placeholder="192.168.0.1" />
          <TextField
            path="dhcp.netmask"
            label="Netmask"
            placeholder="255.255.255.0"
            help="Leave empty to take it from the Pi-hole's own interface."
          />
          <CheckField
            path="dhcp.ipv6"
            label="Enable IPv6 support (SLAAC + RA)"
            help="Also hand out IPv6 addresses and send router advertisements. Only useful when the Pi-hole has an IPv6 address."
          />
        </Section>
        <Section title="Advanced DHCP settings">
          <TextField
            path="dhcp.leaseTime"
            label="Lease time"
            placeholder="24h"
            help="Seconds, or e.g. 45m, 1h, 2d, 1w, or infinite. Empty uses dnsmasq's default: one hour for IPv4, one day for IPv6."
          />
          <CheckField
            path="dhcp.rapidCommit"
            label="Enable DHCPv4 rapid commit"
            help="Assign addresses right away (faster joins). Only when this is the only DHCP server in the network."
          />
          <CheckField
            path="dhcp.multiDNS"
            label="Advertise the DNS server multiple times"
            help="Keeps devices that add their own DNS servers from bypassing Pi-hole."
          />
          <CheckField
            path="dhcp.ignoreUnknownClients"
            label="Ignore unknown DHCP clients"
            help="Only clients with a static lease below get an address. Not a security feature: clients can still configure themselves."
          />
        </Section>
      </div>
      <Section title="Static DHCP leases" path="dhcp.hosts">
        <StaticLeases />
      </Section>
    </SettingsForm>
  );
}

const blankLease = (): StaticLease => ({ hwaddr: '', ip: '', hostname: '' });
const isBlankLease = (l: StaticLease) => !l.hwaddr.trim() && !l.ip.trim() && !l.hostname.trim();

function StaticLeases() {
  const path = 'dhcp.hosts';
  const editable = useEditable(path);
  const list = useListEditor({ path, parse: parseStaticLease, format: formatStaticLease, blank: blankLease, isBlank: isBlankLease });
  return (
    <>
      <Help>
        Always give a device (by MAC address, or by the host name it claims) the same IP address and/or name. IPv6 addresses go in
        brackets, e.g. <code>[2001:db8::1]</code>. Entries with client ids, tags, lease times or <code>ignore</code> are edited as
        text and kept as written.
      </Help>
      <table className="compact list-editor">
        <thead>
          <tr>
            <th>MAC address</th>
            <th>IP address</th>
            <th>Host name</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.items.map((it, n) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own while edited
            <tr key={n}>
              {'row' in it ? (
                (['hwaddr', 'ip', 'hostname'] as const).map((f) => (
                  <td key={f}>
                    <input
                      className="mono"
                      aria-label={f}
                      value={field(it.row, f)}
                      disabled={!editable}
                      placeholder={f === 'hwaddr' ? '00:20:e0:3b:13:af' : f === 'ip' ? '192.168.0.123' : 'laptop'}
                      onChange={(e) => {
                        list.replace(n, { row: { ...it.row, [f]: e.target.value } });
                      }}
                    />
                  </td>
                ))
              ) : (
                <td colSpan={3}>
                  <input
                    className="mono"
                    aria-label="Advanced entry"
                    title="Advanced entry, kept as written"
                    value={it.raw}
                    disabled={!editable}
                    onChange={(e) => {
                      list.replace(n, { raw: e.target.value });
                    }}
                  />
                </td>
              )}
              <td className="actions">
                <button
                  type="button"
                  className="small"
                  disabled={!editable}
                  onClick={() => {
                    list.remove(n);
                  }}
                >
                  Remove
                </button>
              </td>
            </tr>
          ))}
          {list.items.length === 0 && (
            <tr>
              <td colSpan={4} className="muted">
                No static leases.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="row gap top-gap">
        <button type="button" className="small" disabled={!editable} onClick={list.add}>
          Add a static lease
        </button>
        <button
          type="button"
          className="small"
          disabled={!editable}
          title="An entry with client ids, tags, a lease time or ignore, as Pi-hole's dhcp.hosts format allows"
          onClick={list.addRaw}
        >
          Add an advanced entry
        </button>
      </div>
    </>
  );
}
