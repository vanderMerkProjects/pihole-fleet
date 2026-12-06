// DNS settings, like Pi-hole's Settings → DNS page: upstream servers,
// conditional forwarding, DNSSEC and related options, the listening mode and
// rate limiting.

import { useId, useState } from 'react';
import {
  formatRevServer,
  isUpstreamSelected,
  joinUpstreams,
  parseList,
  parseRevServer,
  pickUpstream,
  type RevServer,
  revServerProblem,
  splitUpstreams,
  type UpstreamParts,
  upstreamProblem,
} from '../../../shared/pihole-forms.js';
import { field } from '../../../shared/safe.js';
import type { DnsServerSuggestion, SettingsDiff } from '../../../shared/types.js';
import type { Selection } from '../../components';
import {
  type Change,
  CheckField,
  Help,
  NumberField,
  RadioField,
  Section,
  SettingsForm,
  TextField,
  useEditable,
  useForm,
  useStringList,
} from './form';
import { useListEditor } from './lists';

const PATHS = [
  'dns.upstreams',
  'dns.revServers',
  'dns.dnssec',
  'dns.domainNeeded',
  'dns.bogusPriv',
  'dns.domain.name',
  'dns.expandHosts',
  'dns.listeningMode',
  'dns.rateLimit.count',
  'dns.rateLimit.interval',
];

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function problems(value: (path: string) => unknown, changed: (path: string) => boolean): string[] {
  const out: string[] = [];
  if (changed('dns.upstreams')) {
    for (const u of strings(value('dns.upstreams'))) {
      const p = upstreamProblem(u);
      if (p) out.push(`Upstream ${p}.`);
    }
  }
  if (changed('dns.revServers')) {
    for (const it of parseList(strings(value('dns.revServers')), parseRevServer)) {
      const p = 'row' in it ? revServerProblem(it.row) : null;
      if (p) out.push(`Conditional forwarding: ${p}.`);
    }
  }
  return out;
}

export function DnsForm({ diff, onApply }: { diff: SettingsDiff; onApply: (changes: Change[], targets: Selection) => void }) {
  return (
    <SettingsForm diff={diff} paths={PATHS} problems={problems} onApply={onApply}>
      <div className="grid-2 form-grid">
        <Section title="Upstream DNS servers" path="dns.upstreams">
          <Upstreams providers={diff.dnsServers ?? []} />
        </Section>
        <div>
          <Section title="Interface settings">
            <RadioField
              path="dns.listeningMode"
              choices={{
                LOCAL: {
                  label: 'Allow only local requests (recommended)',
                  help: 'Answer only devices on a subnet this Pi-hole is directly connected to.',
                },
                SINGLE: { label: 'Respond only on the interface', help: 'Answer queries arriving on that interface (and loopback).' },
                BIND: { label: 'Bind only to the interface', help: 'Listen only on that interface’s addresses.' },
                ALL: { label: 'Permit all origins', help: 'Answer every query, on every interface.' },
                NONE: {
                  label: 'Leave it to your own dnsmasq configuration',
                  help: 'Pi-hole adds no listening settings; for advanced setups only.',
                },
              }}
            />
            <Help>
              Every option except local requests is only safe when the Pi-hole is properly firewalled and port 53 is not forwarded
              from the Internet. The interface is each Pi-hole&apos;s own dns.interface setting (empty: detected automatically).
            </Help>
          </Section>
          <Section title="Advanced DNS settings">
            <CheckField
              path="dns.dnssec"
              label="Use DNSSEC"
              help="Validate DNS replies and cache DNSSEC data. Use upstream servers that support DNSSEC; the log may grow considerably."
            />
            <CheckField
              path="dns.domainNeeded"
              label="Never forward non-FQDN queries"
              help="Plain names without dots are answered from /etc/hosts or DHCP only, never forwarded upstream."
            />
            <CheckField
              path="dns.bogusPriv"
              label="Never forward reverse lookups for private IP ranges"
              help="Reverse lookups for private ranges not found locally are answered with “no such domain”. Set up conditional forwarding if Pi-hole is not your DHCP server."
            />
          </Section>
        </div>
        <Section title="Rate limiting">
          <NumberField path="dns.rateLimit.count" label="Queries per client" />
          <NumberField path="dns.rateLimit.interval" label="Within (seconds)" />
          <Help>
            A client making more queries than this within the interval gets REFUSED replies until the interval ends. Set both to
            0 to turn rate limiting off.
          </Help>
        </Section>
        <Section title="DNS domain">
          <TextField path="dns.domain.name" label="Pi-hole domain name" placeholder="lan" />
          <CheckField
            path="dns.expandHosts"
            label="Expand host names"
            help="Add the domain to simple names (without a period) in /etc/hosts, as for DHCP-derived names."
          />
        </Section>
      </div>
      <Section title="Conditional forwarding" path="dns.revServers">
        <RevServers />
      </Section>
    </SettingsForm>
  );
}

function Upstreams({ providers }: { providers: DnsServerSuggestion[] }) {
  const path = 'dns.upstreams';
  const { set } = useForm();
  const editable = useEditable(path);
  const upstreams = useStringList(path);
  const id = useId();
  // The provider ticks and the custom lines are kept apart, so typing in the
  // custom box never ticks or unticks a provider on the way to another address.
  const [parts, setParts] = useState<UpstreamParts>(() => splitUpstreams(upstreams, providers));
  const update = (next: UpstreamParts) => {
    setParts(next);
    set(path, joinUpstreams(next));
  };
  const joined = joinUpstreams(parts);

  const box = (addr: string | undefined) =>
    addr ? (
      <td className="check" title={addr}>
        <input
          type="checkbox"
          aria-label={addr}
          checked={isUpstreamSelected(joined, addr)}
          disabled={!editable}
          onChange={(e) => {
            update(pickUpstream(parts, addr, e.target.checked));
          }}
        />
      </td>
    ) : (
      <td />
    );

  return (
    <>
      {providers.length > 0 && (
        <table className="compact upstreams">
          <thead>
            <tr>
              <th colSpan={2}>IPv4</th>
              <th colSpan={2}>IPv6</th>
              <th>Provider</th>
            </tr>
          </thead>
          <tbody>
            {providers.map((p) => (
              <tr key={p.name}>
                {box(p.v4[0])}
                {box(p.v4[1])}
                {box(p.v6[0])}
                {box(p.v6[1])}
                <td>{p.name}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <label htmlFor={id} className="top-gap block">
        <strong>Custom DNS servers</strong>
      </label>
      <textarea
        id={id}
        className="mono"
        rows={3}
        value={parts.custom.join('\n')}
        disabled={!editable}
        placeholder="One per line: IP#port, e.g. 127.0.0.1#5335"
        onChange={(e) => {
          update({ ...parts, custom: e.target.value.split('\n') });
        }}
      />
      <Help>
        Servers not in the table above, one per line as <code>IP#port</code> (the port defaults to 53). All servers in use:{' '}
        <span className="mono">{upstreams.join(', ') || 'none'}</span>
      </Help>
    </>
  );
}

const blankRev = (): RevServer => ({ enabled: true, network: '', server: '', domain: '' });
const isBlankRev = (r: RevServer) => !r.network.trim() && !r.server.trim() && !r.domain.trim();

function RevServers() {
  const path = 'dns.revServers';
  const editable = useEditable(path);
  const list = useListEditor({ path, parse: parseRevServer, format: formatRevServer, blank: blankRev, isBlank: isBlankRev });
  return (
    <>
      <Help>
        Forward reverse lookups (and, with a domain, names in that domain) for your local network to your router or DHCP server,
        so Pi-hole shows device names instead of IP addresses.
      </Help>
      <table className="compact list-editor">
        <thead>
          <tr>
            <th>Enabled</th>
            <th>Network range (CIDR)</th>
            <th>Server IP[#port]</th>
            <th>Local domain (optional)</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.items.map((it, n) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own while edited
            <tr key={n}>
              {'row' in it ? (
                <>
                  <td className="check">
                    <input
                      type="checkbox"
                      aria-label="Enabled"
                      checked={it.row.enabled}
                      disabled={!editable}
                      onChange={(e) => {
                        list.replace(n, { row: { ...it.row, enabled: e.target.checked } });
                      }}
                    />
                  </td>
                  {(['network', 'server', 'domain'] as const).map((f) => (
                    <td key={f}>
                      <input
                        className="mono"
                        aria-label={f}
                        value={field(it.row, f)}
                        disabled={!editable}
                        placeholder={f === 'network' ? '192.168.0.0/24' : f === 'server' ? '192.168.0.1' : 'fritz.box'}
                        onChange={(e) => {
                          list.replace(n, { row: { ...it.row, [f]: e.target.value } });
                        }}
                      />
                    </td>
                  ))}
                </>
              ) : (
                <td colSpan={4}>
                  <input
                    className="mono"
                    aria-label="Entry"
                    title="Kept as written"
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
              <td colSpan={5} className="muted">
                No conditional forwarding.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <button type="button" className="small top-gap" disabled={!editable} onClick={list.add}>
        Add a network
      </button>
    </>
  );
}
