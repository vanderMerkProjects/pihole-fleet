// Value conversions for the guided settings forms (DNS, DHCP, privacy): how
// Pi-hole's list settings are shown as tables and written back, and the
// format checks the forms run before a preview. Pi-hole checks every value
// again when it is written. Pure, so the web app and the tests share it.

import type { DnsServerSuggestion } from './types.js';

// ── Addresses ────────────────────────────────────────────────────────────────

export function isIPv4(s: string): boolean {
  const parts = s.split('.');
  return (
    parts.length === 4 &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && (p === '0' || !p.startsWith('0')))
  );
}

export function isIPv6(s: string): boolean {
  if (!s.includes(':') || !/^[\da-fA-F:.]+$/.test(s)) return false;
  try {
    return new URL(`http://[${s}]/`).hostname.length > 2;
  } catch {
    return false;
  }
}

const ipv4Number = (s: string) => s.split('.').reduce((acc, p) => acc * 256 + Number(p), 0);

// A netmask is a run of one bits followed by zero bits (255.255.255.0).
export function isNetmask(s: string): boolean {
  return isIPv4(s) && /^1*0*$/.test(ipv4Number(s).toString(2).padStart(32, '0'));
}

// "192.168.0.0/24", "fd00::/64", or an address without a prefix length.
export function isCidr(s: string): boolean {
  const slash = s.indexOf('/');
  const addr = slash < 0 ? s : s.slice(0, slash);
  const v4 = isIPv4(addr);
  if (!v4 && !isIPv6(addr)) return false;
  if (slash < 0) return true;
  const prefix = s.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (v4 ? 32 : 128);
}

function isPort(s: string): boolean {
  return /^\d{1,5}$/.test(s) && Number(s) >= 1 && Number(s) <= 65535;
}

// "<ip>[#<port>]"
export function isServerAddress(s: string): boolean {
  const hash = s.lastIndexOf('#');
  const addr = hash < 0 ? s : s.slice(0, hash);
  if (hash >= 0 && !isPort(s.slice(hash + 1))) return false;
  return isIPv4(addr) || isIPv6(addr);
}

export function isMac(s: string): boolean {
  const parts = s.split(/[:-]/);
  return parts.length === 6 && parts.every((p) => /^[\da-fA-F]{2}$/.test(p));
}

// Static DHCP host names: letters, digits, hyphens, dots and underscores,
// starting with a letter or digit (as Pi-hole's own form checks).
export function isDhcpHostname(s: string): boolean {
  return /^[A-Za-z\d][\w.-]*$/.test(s);
}

// ── Upstream DNS servers (dns.upstreams) ─────────────────────────────────────

// Keeps only well-formed entries of the provider list Pi-hole sends with its
// detailed configuration (`dns_servers`).
export function readDnsServers(raw: unknown): DnsServerSuggestion[] {
  if (!Array.isArray(raw)) return [];
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const out: DnsServerSuggestion[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const { name, v4, v6 } = item as { name?: unknown; v4?: unknown; v6?: unknown };
    if (typeof name !== 'string' || !name) continue;
    out.push({ name, v4: strings(v4), v6: strings(v6) });
  }
  return out;
}

// An upstream entry uses a provider address when it is the address, or the
// address with the default port (as Pi-hole's own form matches them).
const usesAddress = (entry: string, addr: string) => entry === addr || entry === `${addr}#53`;

export function isUpstreamSelected(upstreams: string[], addr: string): boolean {
  return upstreams.some((u) => usesAddress(u, addr));
}

// The form's two inputs for dns.upstreams: provider addresses ticked in the
// table, and the lines of the custom servers box (as typed). They are kept
// apart, so text typed in the box never turns into a ticked provider.
export interface UpstreamParts {
  picked: string[];
  custom: string[];
}

const providerAddresses = (providers: DnsServerSuggestion[]) => providers.flatMap((p) => [...p.v4, ...p.v6]);

export function splitUpstreams(upstreams: string[], providers: DnsServerSuggestion[]): UpstreamParts {
  const addrs = providerAddresses(providers);
  const isProvider = (u: string) => addrs.some((a) => usesAddress(u, a));
  return { picked: upstreams.filter(isProvider), custom: upstreams.filter((u) => !isProvider(u)) };
}

export function joinUpstreams(parts: UpstreamParts): string[] {
  return [...new Set([...parts.picked, ...parts.custom.map((c) => c.trim()).filter(Boolean)])];
}

// Ticks or unticks a provider address. Unticking also removes it from the
// custom lines, so the address is gone from the list either way.
export function pickUpstream(parts: UpstreamParts, addr: string, on: boolean): UpstreamParts {
  if (on) return isUpstreamSelected(joinUpstreams(parts), addr) ? parts : { ...parts, picked: [...parts.picked, addr] };
  return {
    picked: parts.picked.filter((u) => !usesAddress(u, addr)),
    custom: parts.custom.filter((c) => !usesAddress(c.trim(), addr)),
  };
}

// "<ip or host name>[#<port>]": no spaces or commas, a valid port if given.
export function upstreamProblem(entry: string): string | null {
  if (/[\s,]/.test(entry)) return `"${entry}" must not contain spaces or commas`;
  const portAt = entry.lastIndexOf('#');
  if (portAt >= 0 && !isPort(entry.slice(portAt + 1))) return `"${entry}" has an invalid port (use address#port)`;
  if (portAt === 0) return `"${entry}" has no address`;
  return null;
}

// ── Lists shown as tables ────────────────────────────────────────────────────

// A list setting's lines: those the form understands as table rows, and the
// others, which are kept exactly as written.
export type ListItem<T> = { row: T } | { raw: string };

export function parseList<T>(lines: string[], parse: (line: string) => T | null): ListItem<T>[] {
  return lines.map((line) => {
    const row = parse(line);
    return row ? { row } : { raw: line };
  });
}

export function formatList<T>(items: ListItem<T>[], format: (row: T) => string): string[] {
  return items.map((it) => ('row' in it ? format(it.row) : it.raw.trim())).filter(Boolean);
}

// ── Conditional forwarding (dns.revServers) ──────────────────────────────────

// "<enabled>,<ip-address>[/<prefix-len>],<server>[#<port>][,<domain>]"
export interface RevServer {
  enabled: boolean;
  network: string;
  server: string;
  domain: string;
}

export function parseRevServer(line: string): RevServer | null {
  const parts = line.split(',').map((s) => s.trim());
  if (parts.length < 3 || parts.length > 4) return null;
  const [enabled = '', network = '', server = '', domain = ''] = parts;
  if (enabled !== 'true' && enabled !== 'false') return null;
  return { enabled: enabled === 'true', network, server, domain };
}

export function formatRevServer(r: RevServer): string {
  const domain = r.domain.trim();
  return [String(r.enabled), r.network.trim(), r.server.trim(), ...(domain ? [domain] : [])].join(',');
}

export function revServerProblem(r: RevServer): string | null {
  const network = r.network.trim();
  const server = r.server.trim();
  if (!network || !server) return 'Network range and server are required';
  if (!isCidr(network)) return `"${network}" is not a network range in CIDR notation (e.g. 192.168.0.0/24)`;
  if (!isServerAddress(server)) return `"${server}" is not an IP address (optionally with #port)`;
  if (/[\s,]/.test(r.domain.trim())) return `"${r.domain.trim()}" is not a domain name`;
  return null;
}

// ── Static DHCP leases (dhcp.hosts) ──────────────────────────────────────────

export interface StaticLease {
  hwaddr: string;
  ip: string;
  hostname: string;
}

// "[<hwaddr>][,<ipaddr>][,<hostname>]". Anything else (client ids, tags, lease
// times, ignore, wildcards, empty parts) is an advanced entry: null.
export function parseStaticLease(line: string): StaticLease | null {
  if (/id:|set:|tag:|\*/.test(line)) return null;
  const parts = line.split(',').map((s) => s.trim());
  if (parts.length > 3) return null;
  const found = new Map<keyof StaticLease, string>();
  for (const part of parts) {
    if (!part || /^(infinite|ignore|\d+[wdhms]?)$/i.test(part)) return null;
    let kind: keyof StaticLease;
    if (part.includes(':')) kind = part.startsWith('[') && part.endsWith(']') ? 'ip' : 'hwaddr';
    else if (/^[.\d]+$/.test(part)) kind = 'ip';
    else kind = 'hostname';
    if (found.has(kind)) return null;
    found.set(kind, part);
  }
  return { hwaddr: found.get('hwaddr') ?? '', ip: found.get('ip') ?? '', hostname: found.get('hostname') ?? '' };
}

export function formatStaticLease(l: StaticLease): string {
  return [l.hwaddr.trim(), l.ip.trim(), l.hostname.trim()].filter(Boolean).join(',');
}

export function staticLeaseProblem(l: StaticLease): string | null {
  const hwaddr = l.hwaddr.trim();
  const ip = l.ip.trim();
  const hostname = l.hostname.trim();
  if (!hwaddr && !hostname) return 'Give a MAC address or a host name';
  if (hwaddr && !isMac(hwaddr)) return `"${hwaddr}" is not a MAC address`;
  if (ip && !isIPv4(ip) && !(ip.startsWith('[') && ip.endsWith(']') && isIPv6(ip.slice(1, -1)))) {
    return `"${ip}" is not an IPv4 address or an IPv6 address in brackets`;
  }
  if (hostname && !isDhcpHostname(hostname)) return `"${hostname}" is not a valid host name`;
  return null;
}

// Pi-hole allows one entry per MAC address.
export function duplicateMacs(leases: StaticLease[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const l of leases) {
    const mac = l.hwaddr.trim().toLowerCase().replaceAll('-', ':');
    if (!mac) continue;
    if (seen.has(mac)) dup.add(mac);
    seen.add(mac);
  }
  return [...dup];
}

// ── DHCP server ──────────────────────────────────────────────────────────────

// Seconds, or a number with s/m/h/d/w, or "infinite"; empty means dnsmasq's
// default.
export function leaseTimeProblem(s: string): string | null {
  const v = s.trim();
  if (!v || /^(infinite|\d+[smhdw]?)$/i.test(v)) return null;
  return 'Enter seconds, or a number with s, m, h, d or w (e.g. 24h), or "infinite"';
}

export interface DhcpRange {
  active: boolean;
  start: string;
  end: string;
  router: string;
  netmask: string;
}

export function dhcpRangeProblems(r: DhcpRange): string[] {
  const problems: string[] = [];
  const addr = (label: string, v: string) => {
    if (v && !isIPv4(v)) problems.push(`${label} "${v}" is not an IPv4 address`);
  };
  addr('Start', r.start);
  addr('End', r.end);
  addr('Router', r.router);
  if (r.netmask && !isNetmask(r.netmask)) problems.push(`Netmask "${r.netmask}" is not a netmask (e.g. 255.255.255.0)`);
  if (r.active && (!r.start || !r.end)) problems.push('The DHCP server needs the start and end of the address range');
  if (isIPv4(r.start) && isIPv4(r.end) && ipv4Number(r.start) > ipv4Number(r.end)) {
    problems.push('The range starts after it ends');
  }
  return problems;
}

// ── Numbers ──────────────────────────────────────────────────────────────────

// A whole number of at least 0 typed into a field, or null.
export function parseUint(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}
