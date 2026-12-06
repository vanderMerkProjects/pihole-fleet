// Parsing Pi-hole's network answers (FTL src/api/network.c):
//   GET /api/network/devices          → { devices: [...] }
//   GET /api/network/gateway?detailed → { gateway: [...], routes: [...], interfaces: [...] }
//
// A missing top-level list is an error, never "no devices" or "no
// interfaces": `fail` throws. Fields inside an entry are optional in
// practice (FTL leaves out what the kernel doesn't report), so they fall back
// to null or empty instead.

import type {
  PiByteCount,
  PiGateway,
  PiInterface,
  PiInterfaceAddress,
  PiInterfaceStats,
  PiNetworkDevice,
  PiNetworkInfo,
} from '../../shared/types.js';

type Fail = (what: string) => never;
type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// Keeps at most `maxAddresses` addresses per device. Ask Pi-hole for one more
// than that: a device that answers with more has addresses that are cut off.
export function parseNetworkDevices(body: unknown, fail: Fail, maxAddresses = Infinity): PiNetworkDevice[] {
  const list = obj(body).devices;
  if (!Array.isArray(list)) return fail('no devices list');
  return list.map((d) => {
    const o = obj(d);
    // The id is what a delete names; a device without one can't be handled.
    if (typeof o.id !== 'number' || !Number.isInteger(o.id) || o.id < 1) return fail('a device without an id');
    const rawIps: unknown[] = Array.isArray(o.ips) ? o.ips : [];
    return {
      id: o.id,
      hwaddr: str(o.hwaddr) ?? '',
      interface: str(o.interface) ?? '',
      macVendor: str(o.macVendor) ?? '',
      firstSeen: num(o.firstSeen) ?? 0,
      lastQuery: num(o.lastQuery) ?? 0,
      numQueries: num(o.numQueries) ?? 0,
      ips: rawIps.slice(0, maxAddresses).flatMap((x) => {
        const a = obj(x);
        const ip = str(a.ip);
        if (!ip) return [];
        const name = str(a.name);
        return [{ ip, name: name || null, lastSeen: num(a.lastSeen) ?? 0 }];
      }),
      ipsTruncated: rawIps.length > maxAddresses,
    };
  });
}

function bytes(v: unknown): PiByteCount | null {
  const o = obj(v);
  const value = num(o.value);
  return value === null ? null : { value, unit: str(o.unit) ?? '' };
}

function parseStats(v: unknown): PiInterfaceStats | null {
  if (v === null || typeof v !== 'object') return null;
  const s = obj(v);
  return {
    rxBytes: bytes(s.rx_bytes),
    txBytes: bytes(s.tx_bytes),
    rxPackets: num(s.rx_packets),
    txPackets: num(s.tx_packets),
    rxErrors: num(s.rx_errors),
    txErrors: num(s.tx_errors),
    rxDropped: num(s.rx_dropped),
    txDropped: num(s.tx_dropped),
  };
}

function parseAddress(v: unknown): PiInterfaceAddress[] {
  const a = obj(v);
  // On a point-to-point link `address` is the peer and `local` this host;
  // elsewhere they are the same.
  const local = str(a.local);
  const address = str(a.address) ?? local;
  if (!address) return [];
  return [
    {
      family: str(a.family) ?? '',
      address,
      local: local && local !== address ? local : null,
      prefixlen: num(a.prefixlen),
      addressType: str(a.address_type) ?? str(a.local_type),
      scope: str(a.scope),
      flags: strings(a.flags),
    },
  ];
}

function parseInterface(v: unknown, fail: Fail): PiInterface {
  const i = obj(v);
  const name = str(i.name);
  if (!name) return fail('an interface without a name');
  return {
    name,
    state: str(i.state),
    carrier: typeof i.carrier === 'boolean' ? i.carrier : null,
    speed: num(i.speed),
    type: str(i.type),
    hwaddr: str(i.address),
    flags: strings(i.flags),
    addresses: (Array.isArray(i.addresses) ? i.addresses : []).flatMap(parseAddress),
    stats: parseStats(i.stats),
  };
}

function parseGateway(v: unknown): PiGateway[] {
  const g = obj(v);
  const family = str(g.family);
  if (!family) return [];
  return [{ family, interface: str(g.interface), address: str(g.address), local: strings(g.local) }];
}

// Parses GET /api/network/gateway?detailed=true, which carries the
// interfaces too (as Pi-hole's own Interfaces page reads them).
export function parseNetworkInfo(body: unknown, fail: Fail): PiNetworkInfo {
  const o = obj(body);
  if (!Array.isArray(o.gateway)) return fail('no gateway list');
  if (!Array.isArray(o.interfaces)) return fail('no interfaces list');
  return {
    gateway: o.gateway.flatMap(parseGateway),
    interfaces: o.interfaces.map((i) => parseInterface(i, fail)),
  };
}
