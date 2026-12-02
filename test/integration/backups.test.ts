// Backups against the throwaway Pi-holes and the rclone S3/WebDAV servers in
// docker-compose.dev.yml. NEVER point this at real Pi-holes.

import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { loadConfig, parsePiholeInstances } from '../../src/server/config.js';
import { PiholeClient } from '../../src/server/pihole/client.js';
import type { BackupRun, BackupsOverview, SyncJobView, SyncOverview, SyncRun } from '../../src/shared/types.js';

const INSTANCES =
  process.env.PF_TEST_INSTANCES ??
  'dev1|http://localhost:8091|fleet-dev-password,dev2|http://localhost:8092|fleet-dev-password';
const [A, B] = parsePiholeInstances(INSTANCES).map((c) => new PiholeClient(c));
if (!A || !B) throw new Error('Need two instances');
const S3 = process.env.PF_TEST_S3 ?? 'http://localhost:8093';
const DAV = process.env.PF_TEST_WEBDAV ?? 'http://localhost:8094/pihole';
const T = 'pf-bk';

interface TestApp {
  base: string;
  csrf: string;
  cookie: string;
  close: () => Promise<void>;
}

async function startApp(env: Record<string, string>): Promise<TestApp> {
  const cfg = loadConfig({ AUTH_DISABLED: 'true', DATA_DIR: mkdtempSync(join(tmpdir(), 'pf-bkd-')), ...env });
  const created = createApp(cfg);
  await created.sync.ready;
  const server: Server = await new Promise((resolve) => {
    const s = created.app.listen(0, '127.0.0.1', () => {
      resolve(s);
    });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const me = await fetch(`${base}/auth/me`);
  const cookie = (me.headers.getSetCookie().at(0) ?? '').split(';').at(0) ?? '';
  const csrf = ((await me.json()) as { csrfToken: string }).csrfToken;
  return {
    base,
    csrf,
    cookie,
    close: async () => {
      created.sync.stop();
      created.backups.stop();
      server.close();
      await created.fleet.logoutAll();
    },
  };
}

async function api<R>(app: TestApp, method: string, path: string, body?: unknown): Promise<R> {
  const res = await fetch(app.base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-csrf-token': app.csrf, cookie: app.cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as R;
}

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

async function runJob(app: TestApp, id: string): Promise<SyncRun> {
  const since = new Date().toISOString();
  await api(app, 'POST', `/api/sync/jobs/${id}/run`, { dryRun: false });
  const deadline = Date.now() + 120_000;
  for (;;) {
    const job = (await api<SyncOverview>(app, 'GET', '/api/sync')).jobs.find((j) => j.id === id);
    if (job && !job.running && job.lastRun && job.lastRun.startedAt >= since) return job.lastRun;
    if (Date.now() > deadline) throw new Error('sync run did not finish');
    await new Promise((r) => setTimeout(r, 500));
  }
}

const cleanup = async () => {
  for (const c of [A, B] as PiholeClient[]) await c.deleteDomains((await c.getDomains()).filter((d) => d.domain.includes(T)));
};

let app: TestApp;

beforeAll(async () => {
  await Promise.all([waitReady(A), waitReady(B)]);
  await cleanup();
  app = await startApp({
    PIHOLE_INSTANCES: INSTANCES,
    BACKUP_DIR: mkdtempSync(join(tmpdir(), 'pf-bk-')),
    BACKUP_S3_ENDPOINT: S3,
    BACKUP_S3_BUCKET: 'backups',
    BACKUP_S3_PREFIX: 'fleet-tests',
    BACKUP_S3_ACCESS_KEY_ID: 'fleettest',
    BACKUP_S3_SECRET_ACCESS_KEY: 'fleettestsecret',
    BACKUP_WEBDAV_URL: DAV,
    BACKUP_WEBDAV_USERNAME: 'fleet',
    BACKUP_WEBDAV_PASSWORD: 'fleettest',
    BACKUP_PASSPHRASE: 'integration-passphrase',
  });
});

afterAll(async () => {
  await cleanup().catch(() => undefined);
  await app.close();
  await Promise.all([A.logout(), B.logout()]);
});

describe('backups', () => {
  it('stores encrypted backups of every instance in local, S3 and WebDAV, and downloads them decrypted', async () => {
    const run = await api<BackupRun>(app, 'POST', '/api/backups/run', {});
    expect(run.results.filter((r) => r.ok)).toHaveLength(6);
    const overview = await api<BackupsOverview>(app, 'GET', '/api/backups');
    expect(overview.listErrors).toEqual({});
    expect(overview.encryption).toBe(true);
    for (const r of run.results) {
      expect(overview.backups.some((b) => b.destination === r.destination && b.name === r.name)).toBe(true);
      expect(r.name).toMatch(/\.zip\.enc$/);
    }
    for (const dest of ['local', 's3', 'webdav']) {
      const one = run.results.find((r) => r.destination === dest);
      const res = await fetch(
        `${app.base}/api/backups/download?destination=${dest}&name=${encodeURIComponent(one?.name ?? '')}`,
        { headers: { cookie: app.cookie } }
      );
      expect(res.status).toBe(200);
      const head = Buffer.from(await res.arrayBuffer()).subarray(0, 2).toString();
      expect(head).toBe('PK');
    }
  });

  it('restores only the selected tables from a backup', async () => {
    await B.upsertDomain({ domain: `restore.${T}.test`, type: 'deny', kind: 'exact', comment: null, groups: [0], enabled: true });
    const run = await api<BackupRun>(app, 'POST', '/api/backups/run', { instances: [B.name], destinations: ['s3'] });
    const name = run.results.find((r) => r.ok)?.name ?? '';
    await B.deleteDomains([{ domain: `restore.${T}.test`, type: 'deny', kind: 'exact' }]);
    const gravity = Object.fromEntries(
      ['group', 'adlist', 'adlist_by_group', 'client', 'client_by_group'].map((t) => [t, false]).concat([
        ['domainlist', true],
        ['domainlist_by_group', true],
      ])
    );
    const res = await api<{ results: { ok: boolean }[] }>(app, 'POST', '/api/backups/restore', {
      destination: 's3',
      name,
      instance: B.name,
      parts: { config: false, dhcp_leases: false, gravity },
    });
    expect(res.results.every((r) => r.ok)).toBe(true);
    expect((await B.getDomains()).some((d) => d.domain === `restore.${T}.test`)).toBe(true);
  });

  it('backs up the instances a sync run changes, before changing them', async () => {
    await cleanup();
    await A.upsertDomain({ domain: `presync.${T}.test`, type: 'deny', kind: 'exact', comment: null, groups: [0], enabled: true });
    const job = await api<SyncJobView>(app, 'POST', '/api/sync/jobs', {
      name: 'with backup',
      mode: 'one-way',
      source: A.name,
      resources: { domains: { include: [`*/*/*.${T}.test`] }, groups: false, lists: false, clients: false, dnsHosts: false, dnsCnames: false },
      gravity: 'never',
      backup: { beforeRun: 'always', destinations: ['local'] },
    });
    const run = await runJob(app, job.id);
    expect(run.status, JSON.stringify(run)).toBe('ok');
    expect(run.backups?.map((b) => [b.instance, b.ok])).toEqual([[B.name, true]]);
    expect(run.backups?.at(0)?.name).toMatch(new RegExp(`__pre-sync-${job.id}\\.zip\\.enc$`));
    await api(app, 'POST', `/api/sync/jobs/${job.id}/delete`, {});
  });

  it('with an app password that may not export: auto notes it and continues, always stops', async () => {
    // Give B an app password without app_sudo, and connect a second app with it.
    const login = await fetch(`${B.url}/api/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'fleet-dev-password' }),
    });
    const sid = ((await login.json()) as { session: { sid: string } }).session.sid;
    const appPw = (await (await fetch(`${B.url}/api/auth/app`, { headers: { 'X-FTL-SID': sid } })).json()) as {
      app: { password: string; hash: string };
    };
    await fetch(`${B.url}/api/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'X-FTL-SID': sid },
      body: JSON.stringify({ config: { webserver: { api: { app_pwhash: appPw.app.hash, app_sudo: false } } } }),
    });
    await fetch(`${B.url}/api/auth`, { method: 'DELETE', headers: { 'X-FTL-SID': sid } }).catch(() => undefined);
    await waitReady(B);
    const [a] = parsePiholeInstances(INSTANCES);
    const second = await startApp({
      PIHOLE_INSTANCES: `${A.name}|${a?.url ?? ''}|fleet-dev-password,${B.name}|${B.url}|${appPw.app.password}`,
      BACKUP_DIR: mkdtempSync(join(tmpdir(), 'pf-bk2-')),
    });
    try {
      await cleanup();
      await A.upsertDomain({ domain: `app.${T}.test`, type: 'deny', kind: 'exact', comment: null, groups: [0], enabled: true });
      const make = (beforeRun: string) =>
        api<SyncJobView>(second, 'POST', '/api/sync/jobs', {
          name: `app pw ${beforeRun}`,
          mode: 'one-way',
          source: A.name,
          resources: { domains: { include: [`*/*/*.${T}.test`] }, groups: false, lists: false, clients: false, dnsHosts: false, dnsCnames: false },
          gravity: 'never',
          backup: { beforeRun, destinations: [] },
        });
      const always = await runJob(second, (await make('always')).id);
      expect(always.status).toBe('aborted');
      expect(await B.getDomains().then((d) => d.some((x) => x.domain === `app.${T}.test`))).toBe(false);
      const auto = await runJob(second, (await make('auto')).id);
      expect(auto.status, JSON.stringify(auto)).toBe('ok');
      expect(auto.message).toMatch(/Not backed up first: dev2/);
      expect(await B.getDomains().then((d) => d.some((x) => x.domain === `app.${T}.test`))).toBe(true);
    } finally {
      await second.close();
      // Remove the app password again.
      const l2 = await fetch(`${B.url}/api/auth`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'fleet-dev-password' }),
      });
      const sid2 = ((await l2.json()) as { session: { sid: string } }).session.sid;
      await fetch(`${B.url}/api/config`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'X-FTL-SID': sid2 },
        body: JSON.stringify({ config: { webserver: { api: { app_pwhash: '' } } } }),
      });
      await fetch(`${B.url}/api/auth`, { method: 'DELETE', headers: { 'X-FTL-SID': sid2 } }).catch(() => undefined);
      await waitReady(B);
    }
  });
});
