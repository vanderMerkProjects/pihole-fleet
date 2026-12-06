import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PiholeApiError, PiholeClient } from '../../src/server/pihole/client.js';
import {
  BadResponseError,
  parseDhcpActive,
  parseFtl,
  parseHost,
  parseLeases,
  parseMetrics,
  parseSensors,
  parseSystem,
  parseVersions,
} from '../../src/server/pihole/system.js';

// Answers as a Pi-hole 2026.11.0 container (FTL v6.9) gives them.
const SYSTEM = {
  system: {
    uptime: 2015,
    memory: {
      ram: { total: 32796512, free: 31162188, used: 649928, available: 31803416, '%used': 1.98 },
      swap: { total: 8388608, free: 8388608, used: 0, '%used': 0 },
    },
    procs: 421,
    cpu: { nprocs: 16, '%cpu': 0.79, load: { raw: [0.15, 0.08, 0.02], percent: [0.94, 0.5, 0.13] } },
    ftl: { '%mem': 0.03, '%cpu': 0.006 },
  },
  took: 0.0002,
};
const HOST = {
  host: {
    uname: {
      domainname: 'localdomain',
      machine: 'x86_64',
      nodename: 'dev1',
      release: '6.18.58.1-microsoft-standard-WSL2',
      sysname: 'Linux',
      version: '#1 SMP PREEMPT_DYNAMIC',
    },
    model: null,
    dmi: { bios: { vendor: null } },
  },
};
const SENSORS = { sensors: { list: [], cpu_temp: null, hot_limit: 60, unit: 'C' } };
const VERSION = {
  version: {
    core: { local: { version: 'v6.6', branch: 'master', hash: 'f7c0220e' }, remote: { version: 'v6.6', hash: 'f7c0220e' } },
    web: { local: { version: 'v6.6.1', branch: 'master', hash: 'fb699c4e' }, remote: { version: 'v6.6.2', hash: 'x' } },
    ftl: { local: { hash: '2a0fcb74', branch: 'master', version: 'v6.9', date: '2026-11-11' }, remote: { version: null, hash: null } },
    docker: { local: '2026.11.0', remote: '2026.11.0' },
  },
};
const FTL = {
  ftl: {
    database: { gravity: 80609, antigravity: 0, groups: 1, lists: 1, clients: 0 },
    privacy_level: 0,
    query_frequency: 0.07,
    clients: { total: 1, active: 1 },
    pid: 52,
    uptime: 13626.75,
    '%mem': 0.03,
    '%cpu': 0.006,
    allow_destructive: true,
    dnsmasq: {},
  },
};
const METRICS = {
  metrics: {
    dns: {
      cache: {
        size: 10000,
        inserted: 1,
        evicted: 0,
        expired: 0,
        immortal: 14,
        content: [
          { type: 0, name: 'OTHER', count: { valid: 3, stale: 0 } },
          { type: 28, name: 'AAAA', count: { valid: 8, stale: 2 } },
        ],
      },
      replies: { local: 1, forwarded: 1, optimized: 0, unanswered: 0, auth: 0, sum: 2 },
    },
    dhcp: {
      ack: 1,
      decline: 0,
      discover: 2,
      inform: 0,
      nak: 0,
      offer: 2,
      release: 0,
      request: 1,
      noanswer: 0,
      bootp: 0,
      pxe: 0,
      leases: { allocated_4: 1, pruned_4: 0, allocated_6: 0, pruned_6: 0 },
    },
  },
};
const LEASES = {
  leases: [
    { expires: 1765000000, hwaddr: 'aa:bb:cc:dd:ee:ff', ip: '192.168.1.20', name: 'laptop', clientid: '01:aa:bb:cc:dd:ee:ff' },
    { expires: 0, hwaddr: '11:22:33:44:55:66', ip: '192.168.1.21', name: '*', clientid: '*' },
  ],
};

// A deep copy of `v` with the field at `path` removed.
function without(v: unknown, path: string[]): unknown {
  const copy = structuredClone(v) as Record<string, unknown>;
  let o = copy;
  for (const key of path.slice(0, -1)) o = Reflect.get(o, key) as Record<string, unknown>;
  Reflect.deleteProperty(o, path.at(-1) ?? '');
  return copy;
}

describe('system info parsing', () => {
  it('reads the host', () => {
    expect(parseHost(HOST)).toEqual({
      hostname: 'dev1.localdomain',
      kernel: 'Linux 6.18.58.1-microsoft-standard-WSL2 #1 SMP PREEMPT_DYNAMIC x86_64',
      model: null,
    });
    const noDomain = structuredClone(HOST);
    noDomain.host.uname.domainname = '(none)';
    expect(parseHost(noDomain).hostname).toBe('dev1');
  });

  it('reads system, sensors, FTL and versions', () => {
    expect(parseSystem(SYSTEM)).toEqual({
      uptime: 2015,
      procs: 421,
      cpu: { cores: 16, percent: 0.79, load: [0.15, 0.08, 0.02] },
      memory: { total: 32796512, used: 649928, available: 31803416, percentUsed: 1.98 },
      swap: { total: 8388608, used: 0, percentUsed: 0 },
    });
    expect(parseSensors(SENSORS)).toEqual({ cpuTemp: null, hotLimit: 60, unit: 'C' });
    expect(parseFtl(FTL)).toMatchObject({ pid: 52, uptime: 13.62675, gravity: 80609, allowDestructive: true });
    expect(parseVersions(VERSION)).toEqual({
      core: { local: 'v6.6', remote: 'v6.6' },
      web: { local: 'v6.6.1', remote: 'v6.6.2' },
      ftl: { local: 'v6.9', remote: null },
      docker: { local: '2026.11.0', remote: '2026.11.0' },
    });
  });

  it('reads metrics, including the older single-number cache count', () => {
    const m = parseMetrics(METRICS);
    expect(m.cache.content).toEqual([
      { type: 0, name: 'OTHER', valid: 3, stale: 0 },
      { type: 28, name: 'AAAA', valid: 8, stale: 2 },
    ]);
    expect(m.replies.sum).toBe(2);
    expect(m.dhcp).toMatchObject({ discover: 2, offer: 2, leases: { allocated4: 1, pruned4: 0 } });

    const old = structuredClone(METRICS) as { metrics: { dns: { cache: { content: unknown[] } } } };
    old.metrics.dns.cache.content = [{ type: 1, name: 'A', count: 5 }, { type: 99, name: null, count: 1 }];
    expect(parseMetrics(old).cache.content).toEqual([
      { type: 1, name: 'A', valid: 5, stale: 0 },
      { type: 99, name: 'TYPE99', valid: 1, stale: 0 },
    ]);
  });

  it('treats a missing or mistyped field as a bad response, never as zero', () => {
    expect(() => parseSystem(without(SYSTEM, ['system', 'memory', 'ram', 'used']))).toThrow(/system\.memory\.ram\.used/);
    expect(() => parseSystem(without(SYSTEM, ['system', 'cpu', 'load']))).toThrow(BadResponseError);
    expect(() => parseHost(without(HOST, ['host', 'uname', 'nodename']))).toThrow(/host\.uname\.nodename/);
    expect(() => parseSensors(without(SENSORS, ['sensors', 'cpu_temp']))).toThrow(/cpu_temp/);
    expect(() => parseSensors({ sensors: { ...SENSORS.sensors, unit: 'X' } })).toThrow(/unit/);
    expect(() => parseFtl(without(FTL, ['ftl', 'allow_destructive']))).toThrow(/allow_destructive/);
    expect(() => parseVersions(without(VERSION, ['version', 'ftl']))).toThrow(/version\.ftl/);
    expect(() => parseMetrics(without(METRICS, ['metrics', 'dhcp', 'leases']))).toThrow(/metrics\.dhcp\.leases/);
    expect(() => parseMetrics(without(METRICS, ['metrics', 'dns', 'cache', 'content']))).toThrow(/content/);
    const badCount = structuredClone(METRICS) as { metrics: { dns: { cache: { content: unknown[] } } } };
    badCount.metrics.dns.cache.content = [{ type: 1, name: 'A', count: 'many' }];
    expect(() => parseMetrics(badCount)).toThrow(/count/);
    const textNumber = structuredClone(SYSTEM) as unknown as { system: { uptime: unknown } };
    textNumber.system.uptime = '2015';
    expect(() => parseSystem(textNumber)).toThrow(/system\.uptime/);
    expect(() => parseSystem(null)).toThrow(/answer/);
  });
});

describe('DHCP lease parsing', () => {
  it('reads leases, with "*" as no hostname or client id', () => {
    expect(parseLeases(LEASES)).toEqual([
      { expires: 1765000000, hwaddr: 'aa:bb:cc:dd:ee:ff', ip: '192.168.1.20', name: 'laptop', clientid: '01:aa:bb:cc:dd:ee:ff' },
      { expires: 0, hwaddr: '11:22:33:44:55:66', ip: '192.168.1.21', name: null, clientid: null },
    ]);
    expect(parseLeases({ leases: [] })).toEqual([]);
  });

  it('treats a missing list or a lease without an address as a bad response', () => {
    expect(() => parseLeases({})).toThrow(/leases list/);
    expect(() => parseLeases({ leases: null })).toThrow(/leases list/);
    expect(() => parseLeases(without(LEASES, ['leases', '0', 'ip']))).toThrow(/leases\[0\]\.ip/);
    expect(() => parseLeases({ leases: [{ ...LEASES.leases[0], ip: '' }] })).toThrow(/ip/);
    expect(() => parseLeases(without(LEASES, ['leases', '1', 'expires']))).toThrow(/leases\[1\]\.expires/);
  });

  it('reads whether the DHCP server is on', () => {
    expect(parseDhcpActive({ config: { dhcp: { active: false } } })).toBe(false);
    expect(parseDhcpActive({ config: { dhcp: { active: true } } })).toBe(true);
    expect(() => parseDhcpActive({ config: { dhcp: {} } })).toThrow(/config\.dhcp\.active/);
    expect(() => parseDhcpActive({ config: {} })).toThrow(/config\.dhcp/);
  });
});

describe('PiholeClient system and DHCP', () => {
  let server: Server;
  let url = '';
  let metricsBody: unknown = METRICS;
  let leasesBody: unknown = LEASES;
  const leaseIps = new Set<string>();
  const flushed: string[] = [];

  beforeAll(async () => {
    const app = express();
    app.get('/api/info/host', (_req, res) => res.json(HOST));
    app.get('/api/info/system', (_req, res) => res.json(SYSTEM));
    app.get('/api/info/sensors', (_req, res) => res.json(SENSORS));
    app.get('/api/info/version', (_req, res) => res.json(VERSION));
    app.get('/api/info/ftl', (_req, res) => res.json(FTL));
    app.get('/api/info/metrics', (_req, res) => res.json(metricsBody));
    app.get('/api/dhcp/leases', (_req, res) => res.json(leasesBody));
    app.get('/api/config/dhcp/active', (_req, res) => res.json({ config: { dhcp: { active: true } } }));
    app.delete('/api/dhcp/leases/:ip', (req, res) => {
      if (leaseIps.delete(String(req.params.ip))) res.status(204).end();
      else res.status(404).json({});
    });
    app.post('/api/action/flush/:what', (req, res) => {
      if (req.params.what === 'network') {
        res.status(403).json({ error: { key: 'forbidden', message: 'Flushing the network tables is not allowed', hint: 'Check setting webserver.api.allow_destructive' } });
        return;
      }
      flushed.push(String(req.params.what));
      res.json({ status: 'success' });
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => { resolve(); });
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(() => {
    metricsBody = METRICS;
    leasesBody = LEASES;
  });

  const make = () => new PiholeClient({ name: 'pi', url, password: '', insecureTls: false });

  it('combines the info answers', async () => {
    const s = await make().getSystemInfo();
    expect(s.host.hostname).toBe('dev1.localdomain');
    expect(s.metrics.cache.size).toBe(10000);
    expect(s.versions.web).toEqual({ local: 'v6.6.1', remote: 'v6.6.2' });
  });

  it('reports a malformed answer as a bad response from the instance', async () => {
    metricsBody = { metrics: {} };
    const err = await make().getSystemInfo().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PiholeApiError);
    expect(err).toMatchObject({ status: 502, key: 'bad_response', message: 'Unexpected response from pi: no metrics.dns' });
  });

  it('lists leases and treats a broken list as an error', async () => {
    await expect(make().getDhcpLeases()).resolves.toHaveLength(2);
    await expect(make().getDhcpActive()).resolves.toBe(true);
    leasesBody = {};
    await expect(make().getDhcpLeases()).rejects.toMatchObject({ key: 'bad_response' });
  });

  it('deletes a lease, and reports one that is already gone', async () => {
    leaseIps.add('fd00::20');
    const c = make();
    await expect(c.deleteDhcpLease('fd00::20')).resolves.toBe(true);
    await expect(c.deleteDhcpLease('fd00::20')).resolves.toBe(false);
  });

  it('flushes, and passes on Pi-hole refusing it', async () => {
    const c = make();
    await c.flushLogs();
    expect(flushed).toEqual(['logs']);
    await expect(c.flushNetwork()).rejects.toMatchObject({ status: 403, hint: 'Check setting webserver.api.allow_destructive' });
  });
});
