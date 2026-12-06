// Parses Pi-hole's /api/info/* and /api/dhcp/leases answers (FTL src/api/
// info.c and dhcp.c). A field that is missing or of the wrong type throws:
// the page then reports the instance as failed instead of showing zeros that
// look like real values. Fields Pi-hole itself sends as null (versions it
// doesn't know, a host without a CPU sensor) stay null.

import { own } from '../../shared/safe.js';
import type {
  DhcpLease,
  PiCacheContent,
  PiFtlInfo,
  PiHostInfo,
  PiMetrics,
  PiSensors,
  PiSystemInfo,
  PiVersionPart,
  PiVersions,
} from '../../shared/system.js';

export class BadResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadResponseError';
  }
}

type Obj = Record<string, unknown>;

function obj(v: unknown, path: string): Obj {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new BadResponseError(`no ${path}`);
  return v as Obj;
}

function field(o: Obj, key: string): unknown {
  return own(o, key);
}

function child(o: Obj, key: string, path: string): Obj {
  return obj(field(o, key), `${path}.${key}`);
}

function num(o: Obj, key: string, path: string): number {
  const v = field(o, key);
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new BadResponseError(`no number ${path}.${key}`);
  return v;
}

function str(o: Obj, key: string, path: string): string {
  const v = field(o, key);
  if (typeof v !== 'string') throw new BadResponseError(`no ${path}.${key}`);
  return v;
}

// A string Pi-hole may send as null (or leave out, for older versions).
function optStr(o: Obj, key: string, path: string): string | null {
  const v = field(o, key);
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new BadResponseError(`${path}.${key} is not text`);
  return v;
}

function bool(o: Obj, key: string, path: string): boolean {
  const v = field(o, key);
  if (typeof v !== 'boolean') throw new BadResponseError(`no ${path}.${key}`);
  return v;
}

// GET /api/info/host
export function parseHost(raw: unknown): PiHostInfo {
  const host = child(obj(raw, 'answer'), 'host', 'answer');
  const uname = child(host, 'uname', 'host');
  const nodename = str(uname, 'nodename', 'host.uname');
  const domain = optStr(uname, 'domainname', 'host.uname');
  const parts = ['sysname', 'release', 'version', 'machine'].map((k) => str(uname, k, 'host.uname'));
  return {
    hostname: domain && domain !== '(none)' ? `${nodename}.${domain}` : nodename,
    kernel: parts.join(' '),
    model: optStr(host, 'model', 'host'),
  };
}

// GET /api/info/system
export function parseSystem(raw: unknown): PiSystemInfo {
  const system = child(obj(raw, 'answer'), 'system', 'answer');
  const memory = child(system, 'memory', 'system');
  const ram = child(memory, 'ram', 'system.memory');
  const swap = child(memory, 'swap', 'system.memory');
  const cpu = child(system, 'cpu', 'system');
  const load = field(child(cpu, 'load', 'system.cpu'), 'raw');
  if (!Array.isArray(load) || load.length !== 3 || !load.every((x) => typeof x === 'number' && Number.isFinite(x))) {
    throw new BadResponseError('no system.cpu.load.raw');
  }
  return {
    uptime: num(system, 'uptime', 'system'),
    procs: num(system, 'procs', 'system'),
    cpu: {
      cores: num(cpu, 'nprocs', 'system.cpu'),
      percent: num(cpu, '%cpu', 'system.cpu'),
      load: [load[0] as number, load[1] as number, load[2] as number],
    },
    memory: {
      total: num(ram, 'total', 'system.memory.ram'),
      used: num(ram, 'used', 'system.memory.ram'),
      available: num(ram, 'available', 'system.memory.ram'),
      percentUsed: num(ram, '%used', 'system.memory.ram'),
    },
    swap: {
      total: num(swap, 'total', 'system.memory.swap'),
      used: num(swap, 'used', 'system.memory.swap'),
      percentUsed: num(swap, '%used', 'system.memory.swap'),
    },
  };
}

// GET /api/info/sensors
export function parseSensors(raw: unknown): PiSensors {
  const sensors = child(obj(raw, 'answer'), 'sensors', 'answer');
  const temp = field(sensors, 'cpu_temp');
  if (temp !== null && (typeof temp !== 'number' || !Number.isFinite(temp))) {
    throw new BadResponseError('no sensors.cpu_temp');
  }
  const unit = str(sensors, 'unit', 'sensors');
  if (unit !== 'C' && unit !== 'F' && unit !== 'K') throw new BadResponseError(`unknown sensors.unit "${unit}"`);
  return { cpuTemp: temp, hotLimit: num(sensors, 'hot_limit', 'sensors'), unit };
}

function versionPart(version: Obj, key: string): PiVersionPart {
  const part = child(version, key, 'version');
  const local = child(part, 'local', `version.${key}`);
  const remote = child(part, 'remote', `version.${key}`);
  return { local: optStr(local, 'version', `version.${key}.local`), remote: optStr(remote, 'version', `version.${key}.remote`) };
}

// GET /api/info/version
export function parseVersions(raw: unknown): PiVersions {
  const version = child(obj(raw, 'answer'), 'version', 'answer');
  // docker is { local, remote }: strings, or null outside the Docker image.
  const docker = child(version, 'docker', 'version');
  return {
    core: versionPart(version, 'core'),
    web: versionPart(version, 'web'),
    ftl: versionPart(version, 'ftl'),
    docker: { local: optStr(docker, 'local', 'version.docker'), remote: optStr(docker, 'remote', 'version.docker') },
  };
}

// GET /api/info/ftl
export function parseFtl(raw: unknown): PiFtlInfo {
  const ftl = child(obj(raw, 'answer'), 'ftl', 'answer');
  const clients = child(ftl, 'clients', 'ftl');
  const database = child(ftl, 'database', 'ftl');
  return {
    pid: num(ftl, 'pid', 'ftl'),
    // Milliseconds in the answer.
    uptime: num(ftl, 'uptime', 'ftl') / 1000,
    cpuPercent: num(ftl, '%cpu', 'ftl'),
    memPercent: num(ftl, '%mem', 'ftl'),
    privacyLevel: num(ftl, 'privacy_level', 'ftl'),
    queryFrequency: num(ftl, 'query_frequency', 'ftl'),
    clients: { total: num(clients, 'total', 'ftl.clients'), active: num(clients, 'active', 'ftl.clients') },
    gravity: num(database, 'gravity', 'ftl.database'),
    allowDestructive: bool(ftl, 'allow_destructive', 'ftl'),
  };
}

function cacheContent(v: unknown, i: number): PiCacheContent {
  const path = `metrics.dns.cache.content[${String(i)}]`;
  const o = obj(v, path);
  const type = num(o, 'type', path);
  // Pi-hole sends null for a record type it has no name for.
  const name = optStr(o, 'name', path) ?? `TYPE${String(type)}`;
  const count = field(o, 'count');
  // Older FTL versions sent one number; current ones send { valid, stale }.
  if (typeof count === 'number' && Number.isFinite(count)) return { type, name, valid: count, stale: 0 };
  const c = obj(count, `${path}.count`);
  return { type, name, valid: num(c, 'valid', `${path}.count`), stale: num(c, 'stale', `${path}.count`) };
}

// GET /api/info/metrics
export function parseMetrics(raw: unknown): PiMetrics {
  const metrics = child(obj(raw, 'answer'), 'metrics', 'answer');
  const dns = child(metrics, 'dns', 'metrics');
  const cache = child(dns, 'cache', 'metrics.dns');
  const replies = child(dns, 'replies', 'metrics.dns');
  const dhcp = child(metrics, 'dhcp', 'metrics');
  const leases = child(dhcp, 'leases', 'metrics.dhcp');
  const content = field(cache, 'content');
  if (!Array.isArray(content)) throw new BadResponseError('no metrics.dns.cache.content');
  const r = (k: string) => num(replies, k, 'metrics.dns.replies');
  const d = (k: string) => num(dhcp, k, 'metrics.dhcp');
  const l = (k: string) => num(leases, k, 'metrics.dhcp.leases');
  const c = (k: string) => num(cache, k, 'metrics.dns.cache');
  return {
    cache: {
      size: c('size'),
      inserted: c('inserted'),
      evicted: c('evicted'),
      expired: c('expired'),
      immortal: c('immortal'),
      content: content.map(cacheContent),
    },
    replies: {
      local: r('local'),
      forwarded: r('forwarded'),
      optimized: r('optimized'),
      unanswered: r('unanswered'),
      auth: r('auth'),
      sum: r('sum'),
    },
    dhcp: {
      discover: d('discover'),
      offer: d('offer'),
      request: d('request'),
      ack: d('ack'),
      nak: d('nak'),
      decline: d('decline'),
      inform: d('inform'),
      release: d('release'),
      noanswer: d('noanswer'),
      bootp: d('bootp'),
      pxe: d('pxe'),
      leases: { allocated4: l('allocated_4'), pruned4: l('pruned_4'), allocated6: l('allocated_6'), pruned6: l('pruned_6') },
    },
  };
}

// dnsmasq writes "*" for a hostname or client id the client didn't send.
const orNull = (v: string): string | null => (v === '*' || v === '' ? null : v);

// GET /api/dhcp/leases. A lease without its IP address could not be deleted,
// so it fails the answer like a missing list does.
export function parseLeases(raw: unknown): DhcpLease[] {
  const leases = field(obj(raw, 'answer'), 'leases');
  if (!Array.isArray(leases)) throw new BadResponseError('no leases list');
  return leases.map((v, i) => {
    const path = `leases[${String(i)}]`;
    const o = obj(v, path);
    const ip = str(o, 'ip', path);
    if (!ip) throw new BadResponseError(`no ${path}.ip`);
    return {
      expires: num(o, 'expires', path),
      hwaddr: str(o, 'hwaddr', path),
      ip,
      name: orNull(str(o, 'name', path)),
      clientid: orNull(str(o, 'clientid', path)),
    };
  });
}

// GET /api/config/dhcp/active
export function parseDhcpActive(raw: unknown): boolean {
  const config = child(obj(raw, 'answer'), 'config', 'answer');
  return bool(child(config, 'dhcp', 'config'), 'active', 'config.dhcp');
}
