// Scheduled-sync engine against the two throwaway Pi-holes
// (docker-compose.dev.yml). NEVER point this at real Pi-holes.

import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { loadConfig, parsePiholeInstances } from '../../src/server/config.js';
import { PiholeClient } from '../../src/server/pihole/client.js';
import type { SyncJobView, SyncOverview, SyncRun } from '../../src/shared/types.js';

const INSTANCES =
  process.env.PF_TEST_INSTANCES ??
  'dev1|http://localhost:8091|fleet-dev-password,dev2|http://localhost:8092|fleet-dev-password';
const [A, B] = parsePiholeInstances(INSTANCES).map((c) => new PiholeClient(c));
if (!A || !B) throw new Error('Need two instances');

const T = 'pf-sync';
let server: Server | undefined;
let base = '';
let csrf = '';
let cookie = '';
let stopSync: () => void = () => undefined;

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

const domainsOf = async (c: PiholeClient) =>
  (await c.getDomains()).filter((d) => d.domain.includes(T)).map((d) => ({ domain: d.domain, comment: d.comment }));
const names = async (c: PiholeClient) => (await domainsOf(c)).map((d) => d.domain).sort();

async function cleanup() {
  for (const c of [A, B] as PiholeClient[]) {
    await c.deleteDomains((await c.getDomains()).filter((d) => d.domain.includes(T)));
    await c.deleteGroups((await c.getGroups()).filter((g) => g.name.startsWith(T)).map((g) => g.name));
    const hosts = await c.getConfigElement<{ dns: { hosts: string[] } }>('dns.hosts');
    const keep = hosts.config.dns.hosts.filter((h) => !h.includes(T));
    if (keep.length !== hosts.config.dns.hosts.length) await c.patchConfig({ dns: { hosts: keep } });
  }
}

const add = (c: PiholeClient, domain: string, comment: string | null = null) =>
  c.upsertDomain({ domain, type: 'deny', kind: 'exact', comment, groups: [0], enabled: true });

// Starts a real run and waits until the job's last run is newer than `since`.
async function runAndWait(id: string): Promise<SyncRun> {
  const since = new Date().toISOString();
  await api('POST', `/api/sync/jobs/${id}/run`, { dryRun: false });
  const deadline = Date.now() + 120_000;
  for (;;) {
    const job = (await api<SyncOverview>('GET', '/api/sync')).jobs.find((j) => j.id === id);
    if (job && !job.running && job.lastRun && job.lastRun.startedAt >= since) return job.lastRun;
    if (Date.now() > deadline) throw new Error('sync run did not finish');
    await new Promise((r) => setTimeout(r, 500));
  }
}

const domainJob = (extra: Record<string, unknown>) => ({
  name: 'test',
  resources: {
    domains: { include: [`deny/exact/*.${T}.test`] },
    groups: false,
    lists: false,
    clients: false,
    dnsHosts: false,
    dnsCnames: false,
  },
  gravity: 'never',
  ...extra,
});

// FTL may still be restarting from an earlier suite's config change.
async function waitReady(c: PiholeClient) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      await c.getBlocking();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

beforeAll(async () => {
  await Promise.all([waitReady(A), waitReady(B)]);
  await cleanup();
  const cfg = loadConfig({
    PIHOLE_INSTANCES: INSTANCES,
    AUTH_DISABLED: 'true',
    DATA_DIR: mkdtempSync(join(tmpdir(), 'pf-sync-')),
  });
  const created = createApp(cfg);
  stopSync = () => {
    created.sync.stop();
  };
  await created.sync.ready;
  await new Promise<void>((resolve) => {
    server = created.app.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  base = `http://127.0.0.1:${(server?.address() as AddressInfo).port}`;
  const me = await fetch(`${base}/auth/me`);
  cookie = (me.headers.getSetCookie().at(0) ?? '').split(';').at(0) ?? '';
  csrf = ((await me.json()) as { csrfToken: string }).csrfToken;
});

afterAll(async () => {
  await cleanup().catch(() => undefined);
  stopSync();
  server?.close();
  await Promise.all([A.logout(), B.logout()]);
});

describe('one-way sync', () => {
  it('dry run reports changes without writing; a real run mirrors the source', async () => {
    await add(A, `a1.${T}.test`);
    await add(A, `a2.${T}.test`);
    await add(B, `extra.${T}.test`);
    const job = await api<SyncJobView>('POST', '/api/sync/jobs', domainJob({ mode: 'one-way', source: A.name }));

    const dry = await api<SyncRun>('POST', `/api/sync/jobs/${job.id}/run`, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    const domains = dry.resources.find((r) => r.resource === 'domains');
    expect(domains).toMatchObject({ upserts: 2, deletes: 1 });
    expect(await names(B)).toEqual([`extra.${T}.test`]);

    const run = await runAndWait(job.id);
    expect(run.status, JSON.stringify(run)).toBe('ok');
    expect(await names(B)).toEqual([`a1.${T}.test`, `a2.${T}.test`]);
    await api('POST', `/api/sync/jobs/${job.id}/delete`, {});
  });

  it('stops before writing when the deletion limit would be exceeded', async () => {
    await cleanup();
    await add(B, `x1.${T}.test`);
    await add(B, `x2.${T}.test`);
    const job = await api<SyncJobView>(
      'POST',
      '/api/sync/jobs',
      domainJob({ mode: 'one-way', source: A.name, deletionLimit: { maxCount: 1 } })
    );
    const run = await runAndWait(job.id);
    expect(run.status).toBe('aborted');
    expect(run.message).toMatch(/would delete 2 entries/);
    expect(await names(B)).toEqual([`x1.${T}.test`, `x2.${T}.test`]);
    await api('POST', `/api/sync/jobs/${job.id}/delete`, {});
  });
});

describe('two-way sync', () => {
  it('unions on the first run, then propagates deletions and one-sided edits', async () => {
    await cleanup();
    await add(A, `left.${T}.test`);
    await add(B, `right.${T}.test`, 'from b');
    const job = await api<SyncJobView>('POST', '/api/sync/jobs', domainJob({ mode: 'two-way', conflict: 'prefer' }));

    expect((await runAndWait(job.id)).status).toBe('ok');
    expect(await names(A)).toEqual([`left.${T}.test`, `right.${T}.test`]);
    expect(await names(B)).toEqual([`left.${T}.test`, `right.${T}.test`]);

    // Delete on A, edit on B (B isn't the preferred instance).
    await A.deleteDomains([{ domain: `left.${T}.test`, type: 'deny', kind: 'exact' }]);
    await add(B, `right.${T}.test`, 'edited on b');
    expect((await runAndWait(job.id)).status).toBe('ok');
    expect(await names(B)).toEqual([`right.${T}.test`]);
    expect((await domainsOf(A)).find((d) => d.domain === `right.${T}.test`)?.comment).toBe('edited on b');

    // Nothing changed since: the next run is a no-op.
    expect((await runAndWait(job.id)).status).toBe('no-changes');
    await api('POST', `/api/sync/jobs/${job.id}/delete`, {});
  });
});

describe('two-way sync across kinds', () => {
  it('syncs groups and local DNS records, and deletions settle despite a settings problem', async () => {
    await cleanup();
    await A.upsertGroup({ name: `${T}-grp`, comment: 'two-way', enabled: true });
    await B.addConfigArrayItem('dns.hosts', `10.9.9.9 host.${T}.lan`);
    await add(A, `keep.${T}.test`);
    await add(A, `drop.${T}.test`);
    const job = await api<SyncJobView>('POST', '/api/sync/jobs', {
      name: 'mixed',
      mode: 'two-way',
      resources: {
        domains: { include: [`deny/exact/*.${T}.test`] },
        groups: { include: [`${T}-*`] },
        dnsHosts: { include: [`*.${T}.lan`] },
        lists: false,
        clients: false,
        dnsCnames: false,
      },
      // Settings on without any include patterns: reported as a problem,
      // which must not stop the list state from being remembered.
      settings: { enabled: true },
      gravity: 'never',
    });
    const first = await runAndWait(job.id);
    expect(first.errors.some((e) => e.resource === 'settings')).toBe(true);
    expect((await B.getGroups()).some((g) => g.name === `${T}-grp`)).toBe(true);
    const hostsA = await A.getConfigElement<{ dns: { hosts: string[] } }>('dns.hosts');
    expect(hostsA.config.dns.hosts).toContain(`10.9.9.9 host.${T}.lan`);
    expect(await names(B)).toEqual([`drop.${T}.test`, `keep.${T}.test`]);

    // Delete on A only; the next run must pass it on to B.
    await A.deleteDomains([{ domain: `drop.${T}.test`, type: 'deny', kind: 'exact' }]);
    await runAndWait(job.id);
    expect(await names(B)).toEqual([`keep.${T}.test`]);
    await api('POST', `/api/sync/jobs/${job.id}/delete`, {});
  });
});

describe('settings sync', () => {
  it('copies selected settings from the settings source', async () => {
    await A.patchConfig({ dns: { blockTTL: 4 } });
    await B.patchConfig({ dns: { blockTTL: 9 } });
    const job = await api<SyncJobView>('POST', '/api/sync/jobs', {
      name: 'settings',
      mode: 'one-way',
      source: A.name,
      resources: { groups: false, domains: false, lists: false, clients: false, dnsHosts: false, dnsCnames: false },
      settings: { enabled: true, include: ['dns.blockTTL'] },
      gravity: 'never',
    });
    const run = await runAndWait(job.id);
    expect(run.status, JSON.stringify(run)).toBe('ok');
    const b = await B.getConfigElement<{ dns: { blockTTL: number } }>('dns.blockTTL');
    expect(b.config.dns.blockTTL).toBe(4);
    await api('POST', `/api/sync/jobs/${job.id}/delete`, {});
  });
});

describe('teleporter sync', () => {
  it('imports only the selected gravity tables', async () => {
    await cleanup();
    await add(A, `tele.${T}.test`);
    const job = await api<SyncJobView>('POST', '/api/sync/jobs', {
      name: 'teleporter',
      mode: 'teleporter',
      source: A.name,
      teleporter: {
        config: false,
        dhcpLeases: false,
        gravity: {
          group: false,
          adlist: false,
          adlist_by_group: false,
          domainlist: true,
          domainlist_by_group: true,
          client: false,
          client_by_group: false,
        },
      },
      gravity: 'never',
    });
    const run = await runAndWait(job.id);
    expect(run.status, JSON.stringify(run)).toBe('ok');
    expect(await names(B)).toContain(`tele.${T}.test`);
    // Credentials untouched: we can still log in to the target.
    await B.logout();
    await expect(B.getBlocking()).resolves.toBeTruthy();
    await api('POST', `/api/sync/jobs/${job.id}/delete`, {});
  });
});
