// Runs against two throwaway Pi-hole containers (docker-compose.dev.yml).
//   npm run dev:piholes && npm run test:integration
// Override with PF_TEST_INSTANCES="a|http://…|pw,b|http://…|pw". NEVER point
// this at real Pi-holes: it adds, changes and deletes entries and settings.

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { loadConfig, parsePiholeInstances } from '../../src/server/config.js';
import { PiholeClient } from '../../src/server/pihole/client.js';
import type { DnsRecordEntry, DomainEntry, ListEntry, Matrix, SettingsDiff } from '../../src/shared/types.js';
import { waitReady } from './ready.js';

const INSTANCES =
  process.env.PF_TEST_INSTANCES ??
  'dev1|http://localhost:8091|fleet-dev-password,dev2|http://localhost:8092|fleet-dev-password';
const cfgs = parsePiholeInstances(INSTANCES);
const [A, B] = cfgs.map((c) => new PiholeClient(c));
if (!A || !B) throw new Error('Need two instances');

let server: Server;
let base = '';
let csrf = '';
// The app's own Pi-hole sessions: logged out at the end, or they pile up in
// Pi-hole's limited session pool across test runs.
let appFleet: { logoutAll(): Promise<void> } | undefined;
let cookie = '';

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

type Results = { results: { instance: string; ok: boolean; error?: string; data?: unknown }[] };
const expectAllOk = (r: Results) => {
  for (const x of r.results) expect(x, JSON.stringify(x)).toMatchObject({ ok: true });
};

const T = 'pf-it'; // prefix for everything this test creates

async function cleanup() {
  for (const c of [A, B] as PiholeClient[]) {
    const domains = (await c.getDomains()).filter((d) => d.domain.includes(T));
    await c.deleteDomains(domains);
    const lists = (await c.getLists()).filter((l) => l.address.includes(T));
    await c.deleteLists(lists);
    const groups = (await c.getGroups()).filter((g) => g.name.startsWith(T)).map((g) => g.name);
    await c.deleteGroups(groups);
    const hosts = await c.getConfigElement<{ dns: { hosts: string[] } }>('dns.hosts');
    for (const h of hosts.config.dns.hosts.filter((x) => x.includes(T))) await c.deleteConfigArrayItem('dns.hosts', h);
    const cnames = await c.getConfigElement<{ dns: { cnameRecords: string[] } }>('dns.cnameRecords');
    const keep = cnames.config.dns.cnameRecords.filter((x) => !x.includes(T));
    if (keep.length !== cnames.config.dns.cnameRecords.length) await c.patchConfig({ dns: { cnameRecords: keep } });
  }
}


beforeAll(async () => {
  await Promise.all([waitReady(A), waitReady(B)]);
  await cleanup();
  const cfg = loadConfig({ PIHOLE_INSTANCES: INSTANCES, AUTH_DISABLED: 'true' });
  const created = createApp(cfg);
  const { app } = created;
  appFleet = created.fleet;
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => { resolve(); });
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const me = await fetch(`${base}/auth/me`);
  cookie = (me.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '';
  csrf = ((await me.json()) as { csrfToken: string }).csrfToken;
});

afterAll(async () => {
  await cleanup().catch(() => undefined);
  server.close();
  await Promise.all([A.logout(), B.logout(), appFleet?.logoutAll()]);
});

describe('domains', () => {
  it('shows missing and differing entries in the matrix', async () => {
    await A.upsertDomain({ domain: `only-a.${T}.test`, type: 'deny', kind: 'exact', comment: null, groups: [0], enabled: true });
    await B.upsertDomain({ domain: `only-b.${T}.test`, type: 'deny', kind: 'exact', comment: null, groups: [0], enabled: true });
    await A.upsertDomain({ domain: `shared.${T}.test`, type: 'deny', kind: 'exact', comment: 'one', groups: [0], enabled: true });
    await B.upsertDomain({ domain: `shared.${T}.test`, type: 'deny', kind: 'exact', comment: 'two', groups: [0], enabled: true });

    const m = await api<Matrix<DomainEntry>>('GET', '/api/domains');
    const row = (d: string) => m.rows.find((r) => r.key === `deny/exact/${d}.${T}.test`);
    expect(row('only-a')?.status).toBe('missing');
    expect(row('only-a')?.entries[B.name]).toBeNull();
    expect(row('shared')?.status).toBe('differs');
    expect(row('shared')?.differingFields).toEqual(['comment']);
  });

  it('applies a new entry (exact and regex) to all instances, idempotently', async () => {
    const entries = [
      { domain: `new.${T}.test`, type: 'deny', kind: 'exact', comment: 'added', groups: ['Default'], enabled: true },
      { domain: `(^|\\.)${T}-rx\\.test$`, type: 'deny', kind: 'regex', comment: null, groups: ['Default'], enabled: true },
    ];
    expectAllOk(await api<Results>('POST', '/api/domains/apply', { entries }));
    expectAllOk(await api<Results>('POST', '/api/domains/apply', { entries })); // again: no error
    const m = await api<Matrix<DomainEntry>>('GET', '/api/domains');
    for (const e of entries) {
      expect(m.rows.find((r) => r.key === `deny/${e.kind}/${e.domain}`)?.status).toBe('same');
    }
  });

  it('creates missing groups by name and maps them per instance', async () => {
    // Make the group ids differ: create a throwaway group on B first.
    await B.upsertGroup({ name: `${T}-filler`, comment: null, enabled: true });
    const entries = [{ domain: `grouped.${T}.test`, type: 'allow', kind: 'exact', comment: null, groups: [`${T}-kids`], enabled: true }];
    const withoutCreate = await api<Results>('POST', '/api/domains/apply', { entries });
    expect(withoutCreate.results.every((r) => !r.ok && r.error?.includes('missing'))).toBe(true);
    expectAllOk(await api<Results>('POST', '/api/domains/apply', { entries, createMissingGroups: true }));
    const m = await api<Matrix<DomainEntry>>('GET', '/api/domains');
    const row = m.rows.find((r) => r.key === `allow/exact/grouped.${T}.test`);
    expect(row?.status).toBe('same');
    expect(row?.entries[A.name]?.groups).toEqual([`${T}-kids`]);
  });

  it('syncs from a source: copies, updates and deletes', async () => {
    const keys = ['only-a', 'only-b', 'shared'].map((d) => `deny/exact/${d}.${T}.test`);
    expectAllOk(await api<Results>('POST', '/api/domains/sync', { keys, source: A.name }));
    const m = await api<Matrix<DomainEntry>>('GET', '/api/domains');
    const row = (d: string) => m.rows.find((r) => r.key === `deny/exact/${d}.${T}.test`);
    expect(row('only-a')?.status).toBe('same');
    expect(row('only-b')).toBeUndefined();
    expect(row('shared')?.status).toBe('same');
    expect(row('shared')?.entries[B.name]?.comment).toBe('one');
  });

  it('enable/disable keeps each instance’s own groups and comment', async () => {
    const domain = `toggle.${T}.test`;
    await A.upsertDomain({ domain, type: 'deny', kind: 'exact', comment: 'a-comment', groups: [0], enabled: true });
    await B.upsertGroup({ name: `${T}-only-b`, comment: null, enabled: true });
    const bGroup = (await B.getGroups()).find((g) => g.name === `${T}-only-b`)?.id ?? 0;
    await B.upsertDomain({ domain, type: 'deny', kind: 'exact', comment: 'b-comment', groups: [bGroup], enabled: true });
    const key = `deny/exact/${domain}`;
    expectAllOk(await api<Results>('POST', '/api/domains/set-enabled', { keys: [key], enabled: false }));
    const row = (await api<Matrix<DomainEntry>>('GET', '/api/domains')).rows.find((r) => r.key === key);
    expect(row?.entries[A.name]).toMatchObject({ enabled: false, comment: 'a-comment', groups: ['Default'] });
    expect(row?.entries[B.name]).toMatchObject({ enabled: false, comment: 'b-comment', groups: [`${T}-only-b`] });
  });

  it('refuses a sync whose only target is the source', async () => {
    const res = await fetch(`${base}/api/domains/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
      body: JSON.stringify({ keys: [`deny/exact/only-a.${T}.test`], source: A.name, instances: [A.name] }),
    });
    expect(res.status).toBe(400);
  });

  it('deletes on all instances', async () => {
    const keys = [`deny/exact/new.${T}.test`];
    expectAllOk(await api<Results>('POST', '/api/domains/delete', { keys }));
    const m = await api<Matrix<DomainEntry>>('GET', '/api/domains');
    expect(m.rows.find((r) => r.key === keys[0])).toBeUndefined();
  });
});

describe('adlists', () => {
  it('applies and deletes a list on all instances', async () => {
    const address = `https://example.invalid/${T}/hosts.txt`;
    expectAllOk(
      await api<Results>('POST', '/api/lists/apply', {
        entries: [{ address, type: 'block', comment: 'test', groups: ['Default'], enabled: false }],
      })
    );
    let m = await api<Matrix<ListEntry>>('GET', '/api/lists');
    expect(m.rows.find((r) => r.key === `block/${address}`)?.status).toBe('same');
    expectAllOk(await api<Results>('POST', '/api/lists/delete', { keys: [`block/${address}`] }));
    m = await api<Matrix<ListEntry>>('GET', '/api/lists');
    expect(m.rows.find((r) => r.key === `block/${address}`)).toBeUndefined();
  });
});

describe('local DNS', () => {
  it('adds, replaces and syncs host records', async () => {
    const host = `nas.${T}.lan`;
    expectAllOk(await api<Results>('POST', '/api/dns/hosts/apply', { records: [`192.168.50.10 ${host}`] }));
    // Diverge B, then sync from A.
    expectAllOk(await api<Results>('POST', '/api/dns/hosts/apply', { records: [`192.168.50.11 ${host}`], instances: [B.name] }));
    let m = await api<Matrix<DnsRecordEntry>>('GET', '/api/dns/hosts');
    expect(m.rows.find((r) => r.key === host)?.status).toBe('differs');
    expectAllOk(await api<Results>('POST', '/api/dns/hosts/sync', { keys: [host], source: A.name }));
    m = await api<Matrix<DnsRecordEntry>>('GET', '/api/dns/hosts');
    const row = m.rows.find((r) => r.key === host);
    expect(row?.status).toBe('same');
    expect(row?.entries[B.name]?.value).toBe('192.168.50.10');
  });
});

describe('local DNS (CNAME)', () => {
  it('replaces a CNAME target in place on every instance', async () => {
    const alias = `alias.${T}.lan`;
    expectAllOk(await api<Results>('POST', '/api/dns/cname/apply', { records: [`${alias},one.${T}.lan`] }));
    expectAllOk(await api<Results>('POST', '/api/dns/cname/apply', { records: [`${alias},two.${T}.lan,300`] }));
    const row = (await api<Matrix<DnsRecordEntry>>('GET', '/api/dns/cname')).rows.find((r) => r.key === alias);
    expect(row?.status).toBe('same');
    expect(row?.entries[A.name]?.value).toBe(`two.${T}.lan,300`);
    for (const c of [A, B]) {
      const cfg = await c.getConfigElement<{ dns: { cnameRecords: string[] } }>('dns.cnameRecords');
      expect(cfg.config.dns.cnameRecords.filter((x) => x.startsWith(`${alias},`))).toHaveLength(1);
    }
  });
});

describe('local DNS (CNAME sync)', () => {
  it('copies and removes CNAMEs on a target in one write', async () => {
    const kept = `keep.${T}.lan`;
    const gone = `gone.${T}.lan`;
    expectAllOk(await api<Results>('POST', '/api/dns/cname/apply', { records: [`${kept},one.${T}.lan`], instances: [A.name] }));
    expectAllOk(
      await api<Results>('POST', '/api/dns/cname/apply', { records: [`${kept},two.${T}.lan`, `${gone},two.${T}.lan`], instances: [B.name] })
    );
    // `gone` is missing on the source, so syncing it removes it from B, while
    // `kept` gets A's target: both in B's single config change.
    const r = await api<Results>('POST', '/api/dns/cname/sync', { keys: [kept, gone], source: A.name });
    expectAllOk(r);
    expect(r.results.find((x) => x.instance === B.name)?.data).toMatchObject({ added: 1, replaced: 1, deleted: 1 });
    const cfg = await B.getConfigElement<{ dns: { cnameRecords: string[] } }>('dns.cnameRecords');
    expect(cfg.config.dns.cnameRecords.filter((x) => x.startsWith(`${kept},`))).toEqual([`${kept},one.${T}.lan`]);
    expect(cfg.config.dns.cnameRecords.some((x) => x.startsWith(`${gone},`))).toBe(false);
  });
});

describe('local DNS (dual-stack)', () => {
  it('keeps every wanted line for a name and syncs them together', async () => {
    const host = `dual.${T}.lan`;
    expectAllOk(await api<Results>('POST', '/api/dns/hosts/apply', { records: [`10.0.50.5 ${host}`, `fd00::5 ${host}`], instances: [A.name] }));
    expectAllOk(await api<Results>('POST', '/api/dns/hosts/apply', { records: [`10.0.50.5 ${host}`, `fd00::9 ${host}`], instances: [B.name] }));
    let row = (await api<Matrix<DnsRecordEntry>>('GET', '/api/dns/hosts')).rows.find((r) => r.key === host);
    expect(row?.status).toBe('differs');
    expectAllOk(await api<Results>('POST', '/api/dns/hosts/sync', { keys: [host], source: A.name }));
    row = (await api<Matrix<DnsRecordEntry>>('GET', '/api/dns/hosts')).rows.find((r) => r.key === host);
    expect(row?.status).toBe('same');
    expect(row?.entries[B.name]?.value).toBe('10.0.50.5 / fd00::5');
  });

  it('rejects malformed records before touching any instance', async () => {
    const res = await fetch(`${base}/api/dns/hosts/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
      body: JSON.stringify({ records: [`not-an-ip nas.${T}.lan`] }),
    });
    expect(res.status).toBe(400);
  });
});

describe('settings', () => {
  it('redacts secrets and copies a differing value from one instance', async () => {
    await A.patchConfig({ dns: { blockTTL: 7 } });
    await B.patchConfig({ dns: { blockTTL: 3 } });
    const diff = await api<SettingsDiff>('GET', '/api/settings');
    const row = diff.rows.find((r) => r.path === 'dns.blockTTL');
    expect(row?.differs).toBe(true);
    const pw = diff.rows.find((r) => r.path === 'webserver.api.pwhash');
    expect(pw?.secret).toBe(true);
    // Same password on both, but salted hashes: only set vs not set counts.
    expect(pw?.differs).toBe(false);
    for (const v of Object.values(pw?.values ?? {})) expect(['', '[redacted]']).toContain(v);

    const preview = await api<{ perInstance: Record<string, unknown[]>; problems: string[] }>('POST', '/api/settings/preview', {
      changes: [{ path: 'dns.blockTTL', fromInstance: A.name }],
      instances: [B.name],
    });
    expect(preview.problems).toEqual([]);
    expect(preview.perInstance[B.name]).toHaveLength(1);

    // A stale preview is refused…
    const stale = await fetch(`${base}/api/settings/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
      body: JSON.stringify({
        changes: [{ path: 'dns.blockTTL', fromInstance: A.name }],
        instances: [B.name],
        expected: { [B.name]: [{ path: 'dns.blockTTL', from: 3, to: 99 }] },
      }),
    });
    expect(stale.status).toBe(409);
    // …the approved one is applied.
    expectAllOk(
      await api<Results>('POST', '/api/settings/apply', {
        changes: [{ path: 'dns.blockTTL', fromInstance: A.name }],
        instances: [B.name],
        expected: preview.perInstance,
      })
    );
    const after = await api<SettingsDiff>('GET', '/api/settings');
    expect(after.rows.find((r) => r.path === 'dns.blockTTL')?.differs).toBe(false);
  });

  it('refuses to copy secrets or env-locked settings', async () => {
    const res = await fetch(`${base}/api/settings/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
      body: JSON.stringify({ changes: [{ path: 'webserver.api.pwhash', fromInstance: A.name }], expected: {} }),
    });
    expect(res.status).toBe(409);
    // An apply without the approved preview is rejected outright.
    const noPreview = await fetch(`${base}/api/settings/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
      body: JSON.stringify({ changes: [{ path: 'dns.blockTTL', value: 5 }] }),
    });
    expect(noPreview.status).toBe(400);
    const envLocked = await api<{ problems: string[] }>('POST', '/api/settings/preview', {
      changes: [{ path: 'dns.upstreams', value: ['1.1.1.1'] }],
    });
    expect(envLocked.problems.join(' ')).toMatch(/environment variable/);
  });
});

describe('stats and status', () => {
  it('returns combined stats and per-instance status', async () => {
    const stats = await api<{
      totals: { queries: number; perInstance: Record<string, unknown> };
      errors: object;
      clientActivity: { history: unknown[]; step: number | null; errors: object };
      queryTypes: { types: { key: string }[]; errors: object };
    }>('GET', '/api/stats?range=24h');
    expect(stats.errors).toEqual({});
    expect(stats.clientActivity.errors).toEqual({});
    expect(stats.queryTypes.errors).toEqual({});
    expect(stats.clientActivity.history.length).toBeGreaterThan(0);
    expect(stats.clientActivity.step).toBeNull();
    expect(stats.queryTypes.types.map((t) => t.key)).toContain('AAAA');
    expect(Object.keys(stats.totals.perInstance).sort()).toEqual([A.name, B.name].sort());
    const status = await api<{ name: string; reachable: boolean }[]>('GET', '/api/status');
    expect(status.every((s) => s.reachable)).toBe(true);
    const longRange = await api<{
      errors: object;
      clientActivity: { history: unknown[]; step: number | null; errors: object };
      queryTypes: { errors: object };
    }>('GET', '/api/stats?range=7d');
    expect(longRange.errors).toEqual({});
    expect(longRange.clientActivity.errors).toEqual({});
    expect(longRange.queryTypes.errors).toEqual({});
    // Hourly buckets over the whole week, empty ones included.
    expect(longRange.clientActivity.step).toBe(3600);
    expect(longRange.clientActivity.history.length).toBeGreaterThanOrEqual(168);
  });
});

describe('instance selection', () => {
  it('rejects an explicit empty instance list instead of acting on all instances', async () => {
    const res = await fetch(`${base}/api/domains/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
      body: JSON.stringify({ keys: [`deny/exact/never.${T}.test`], instances: [] }),
    });
    expect(res.status).toBe(400);
  });
});
