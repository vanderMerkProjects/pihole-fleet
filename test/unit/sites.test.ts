import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiScope, ApiTokenCreated, ApiTokenSettingsView } from '../../src/shared/api.js';
import type { AuditEntry, BackupSettingsView, InstanceView, MeResponse, SiteSettingsView, SitesView, SyncJobView, SyncOverview, SyncRun } from '../../src/shared/types.js';
import { newToken } from '../../src/server/api/tokens.js';
import { AuditLog } from '../../src/server/audit.js';
import { loadConfig } from '../../src/server/config.js';
import { buildMatrix, buildSettingsRows, flattenDetailedConfig } from '../../src/server/fleet/diff.js';
import { Fleet } from '../../src/server/fleet/fleet.js';
import { Runtime } from '../../src/server/runtime.js';
import { loadFileSites, newSiteId, Sites, type SitesBase, type StoredSites } from '../../src/server/sites.js';

const noFile: SitesBase = { list: [], assigned: new Map<string, string>() };
const two: StoredSites = {
  list: [{ id: 'site-a', name: 'Site A' }, { id: 'site-b', name: 'Site B' }],
  original: 'site-a',
  assigned: { a1: 'site-a', a2: 'site-a', b1: 'site-b' },
};
const names = ['a1', 'a2', 'b1'];
const resolve = (stored?: StoredSites, instances = names, base = noFile) => Sites.resolve(base, stored, instances);

describe('sites', () => {
  it('puts every instance in one site while none are set up', () => {
    const { sites, warnings } = resolve();
    expect(warnings).toEqual([]);
    expect(sites.several).toBe(false);
    expect(sites.groups()).toEqual([names]);
    expect(sites.of('b1')).toBe(sites.defaultId);
    expect(sites.implied()).toEqual(names);
  });

  it('groups by site, and tells when instances span sites', () => {
    const { sites } = resolve(two);
    expect(sites.several).toBe(true);
    expect(sites.groups()).toEqual([['a1', 'a2'], ['b1']]);
    expect(sites.compareGroups(names)).toEqual([['a1', 'a2'], ['b1']]);
    expect(resolve({ ...two, compareAcross: true }).sites.compareGroups(names)).toEqual([names]);
    expect(sites.spans(['a1', 'a2'])).toBe(false);
    expect(sites.spans(['a1', 'b1'])).toBe(true);
    expect(sites.describe(['a1', 'b1'])).toBe('Site A (a1); Site B (b1)');
    expect(sites.find('SITE B')?.id).toBe('site-b');
    expect(sites.find('nope')).toBeUndefined();
  });

  it('keeps what names no site with the original site, also when the default changes', () => {
    const { sites } = resolve({ ...two, default: 'site-b' });
    expect(sites.defaultId).toBe('site-b');
    expect(sites.implied()).toEqual(['a1', 'a2']);
    expect(sites.implied('b1')).toEqual(['b1']);
    // With the original site gone, nothing falls to another site.
    const gone = resolve({ ...two, original: 'old' });
    expect(gone.sites.implied()).toEqual([]);
    expect(gone.warnings.join()).toMatch(/"old" no longer exists.*Choose a default site/);
    for (const set of [{ original: 'old' }, { default: 'site-a' }]) {
      expect(resolve({ ...two, original: 'old' }, names, { ...noFile, ...set }).warnings.join()).toMatch(/Set `original` in the config file/);
    }
    const other = resolve({ list: [{ id: 'site-b', name: 'Site B' }], original: 'site-a', assigned: {} });
    expect(other.sites.several).toBe(false);
    expect(other.sites.implied()).toEqual([]);
  });

  it('leaves an instance without a site unassigned once there are several', () => {
    const { sites, warnings } = resolve(two, [...names, 'new', 'other']);
    expect(sites.of('new')).toBeNull();
    expect(warnings).toHaveLength(2);
    expect(sites.spans(['new', 'other'])).toBe(true);
    expect(sites.implied()).not.toContain('new');
    // A site that is named but missing never falls back to the only one.
    const lone = resolve({ list: [], assigned: { a1: 'gone' } }, ['a1']).sites;
    expect(lone.of('a1')).toBeNull();
    expect([lone.several, lone.limited]).toEqual([true, true]);
    expect(lone.implied()).toEqual([]);
  });

  it('lets the config file win, and refuses duplicates in it', () => {
    const base = loadFileSites({ list: [{ id: 'site-a', name: 'From file' }, { id: 'site-c' }] }, new Map([['a1', 'site-c']]));
    const { sites, warnings } = resolve(two, names, base);
    expect(sites.list.map((s) => [s.id, s.name, s.source])).toEqual([['site-a', 'From file', 'env'], ['site-c', 'site-c', 'env'], ['site-b', 'Site B', 'app']]);
    expect(sites.of('a1')).toBe('site-c');
    expect(warnings).toHaveLength(1);
    expect(() => loadFileSites({ list: [{ id: 'x' }, { id: 'x' }] }, new Map())).toThrow(/used twice/);
    expect(() => loadFileSites({ list: [{ id: 'x' }, { id: 'y', name: 'X' }] }, new Map())).toThrow(/same id or name/);
  });

  it('makes ids from names', () => {
    expect(newSiteId('Café du Nord!', [])).toBe('cafe-du-nord');
    expect(newSiteId('Site B', ['site-b'])).toBe('site-b-2');
    expect(newSiteId('日本', [])).toBe('site');
  });
});

describe('activity', () => {
  it('names the source of a copy, unless it was changed too', () => {
    const log = new AuditLog();
    log.record('u', 'sync', '', [{ instance: 'b1', ok: true, data: null }], ['a1', 'b1']);
    log.record('u', 'sync', '', [{ instance: 'b1', ok: true, data: null }], ['b1']);
    expect(log.list().map((e) => e.sources)).toEqual([undefined, ['a1']]);
  });
});

describe('drift per site', () => {
  const groups = [['a1', 'a2'], ['b1']];
  const key = (e: { k: string }) => e.k;
  const row = (data: Record<string, { k: string; v: number }[]>, by?: string[][]) => buildMatrix(names, data, {}, key, ['v'], by).rows[0]?.status;
  it('does not count another site as missing or different', () => {
    const e = (v: number) => [{ k: 'x', v }];
    expect(row({ a1: e(1), a2: e(1), b1: [] })).toBe('missing');
    expect(row({ a1: e(1), a2: e(1), b1: [] }, groups)).toBe('same');
    expect(row({ a1: e(1), a2: e(1), b1: e(2) }, groups)).toBe('same');
    expect(row({ a1: e(1), a2: e(2), b1: e(1) }, groups)).toBe('differs');
    expect(row({ a1: e(1), a2: [], b1: e(1) }, groups)).toBe('missing');
  });
  it('compares settings within a site', () => {
    const flat = (v: string) => flattenDetailedConfig({ dns: { x: { value: v, type: 'string', default: '', flags: {} } } });
    const data = { a1: flat('1'), a2: flat('1'), b1: flat('2') };
    expect(buildSettingsRows(names, data, [])[0]?.differs).toBe(true);
    expect(buildSettingsRows(names, data, [], groups)[0]?.differs).toBe(false);
  });
});

const listen = (handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> =>
  new Promise((done) => {
    const server = createServer(handler).listen(0, '127.0.0.1', () => {
      done({ server, url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` });
    });
  });

describe('changes with several sites', () => {
  // Names of the instances whose blocking state was written.
  let written: string[] = [];
  const servers: Server[] = [];
  let base = '';
  let runtime: Runtime;
  let env: Record<string, string>;
  const urls = new Map<string, string>();
  let csrf = '';
  let cookie = '';

  const boot = async () => {
    runtime = await Runtime.start(loadConfig(env), { log: () => undefined });
    const s = await listen(runtime.handle);
    servers.push(s.server);
    base = s.url;
    const me = await fetch(`${base}/auth/me`);
    cookie = me.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
    csrf = ((await me.json()) as MeResponse).csrfToken ?? '';
  };
  const req = async (method: string, path: string, json?: unknown, token?: string) => {
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : { cookie, 'x-csrf-token': csrf };
    if (json !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${token ? '/api/v1' : '/api'}${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  const block = (target: object, token?: string) => req('POST', '/blocking', { blocking: true, ...target }, token);
  const makeToken = async (name: string, scopes: ApiScope[], sites?: string[] | 'all') =>
    req('POST', '/admin/tokens', { name, scopes, expiresInDays: null, ...(sites ? { sites } : {}) });
  const siteView = async () => (await req('GET', '/site-settings')).body as SiteSettingsView;
  let oldToken = '';

  beforeAll(async () => {
    for (const name of names) {
      const app = express();
      app.use(express.json());
      app.post('/api/auth', (_q, r) => { r.json({ session: { valid: true, sid: 's', validity: 300 } }); });
      app.delete('/api/auth', (_q, r) => { r.status(204).end(); });
      app.get('/api/dns/blocking', (_q, r) => { r.json({ blocking: 'enabled', timer: null }); });
      app.post('/api/dns/blocking', (_q, r) => {
        written.push(name);
        r.json({ blocking: 'enabled', timer: null });
      });
      const s = await listen(app);
      servers.push(s.server);
      urls.set(name, s.url);
    }
    env = {
      PORT: '0',
      AUTH_DISABLED: 'true',
      DATA_DIR: mkdtempSync(join(tmpdir(), 'pf-sites-')),
      PIHOLE_INSTANCES: `a1|${urls.get('a1') ?? ''}|x,a2|${urls.get('a2') ?? ''}|x`,
    };
    await boot();
  });
  beforeEach(() => {
    written = [];
  });
  afterAll(async () => {
    for (const s of servers) s.close();
    await runtime.stop();
  });

  it('works as before with one site', async () => {
    expect((await block({})).status).toBe(200);
    expect(written.sort()).toEqual(['a1', 'a2']);
    const made = await makeToken('old', ['read', 'blocking', 'sync']);
    expect(made.status).toBe(201);
    oldToken = (made.body as ApiTokenCreated).token;
    // Saved without instances: all of them, then and later.
    expect((await req('POST', '/sync/jobs', { name: 'both', mode: 'two-way' })).status).toBe(201);
    expect((await siteView()).sites).toMatchObject([{ id: 'home', instances: ['a1', 'a2'], removable: false }]);
  });

  it('adds a site and an instance in it, which must name its site', async () => {
    expect((await req('POST', '/sites', { name: 'Site B' })).status).toBe(201);
    expect((await req('POST', '/sites', { name: 'site b' })).status).toBe(409);
    expect((await req('PUT', '/sites/home', { name: 'Site A' })).status).toBe(200);
    const b1 = { name: 'b1', url: urls.get('b1'), password: 'x', insecureTls: false };
    expect((await req('POST', '/admin/instances', b1)).status).toBe(400);
    expect((await req('POST', '/admin/instances', { ...b1, site: 'nope' })).status).toBe(404);
    expect((await req('POST', '/admin/instances', { ...b1, site: 'site-b' })).status).toBe(200);
    expect(((await req('GET', '/admin/instances')).body as InstanceView[]).map((i) => [i.name, i.site])).toEqual([['a1', 'home'], ['a2', 'home'], ['b1', 'site-b']]);
    expect((await req('GET', '/sites')).body as SitesView).toMatchObject({ default: 'home', original: 'home', unassigned: [], compareAcross: false });
  });

  it('refuses a change that names no target, or that spans sites unasked', async () => {
    const none = await block({});
    expect(none.status).toBe(400);
    expect(none.body).toMatchObject({ sites: [{ id: 'home', instances: ['a1', 'a2'] }, { id: 'site-b', instances: ['b1'] }] });
    expect((await block({ instances: ['a1', 'b1'] })).status).toBe(400);
    expect((await block({ site: ['home', 'site-b'] })).status).toBe(400);
    expect((await block({ site: 'nope' })).status).toBe(400);
    expect((await block({ site: 'home', instances: ['a1'] })).status).toBe(400);
    expect(written).toEqual([]);
    expect((await block({ site: 'Site B' })).status).toBe(200);
    expect(written).toEqual(['b1']);
    expect((await block({ site: ['home', 'site-b'], crossSite: true })).status).toBe(200);
    expect(written.sort()).toEqual(['a1', 'a2', 'b1', 'b1']);
  });

  it('refuses copying from another site unasked', async () => {
    const copy = { keys: ['k'], source: 'a1', instances: ['b1'] };
    for (const path of ['/domains/sync', '/dns/hosts/sync']) {
      const r = await req('POST', path, copy);
      expect([path, r.status, JSON.stringify(r.body)]).toEqual([path, 400, expect.stringMatching(/crossSite/)]);
    }
    const setting = { changes: [{ path: 'dns.port', fromInstance: 'a1' }], instances: ['b1'], expected: {} };
    for (const path of ['/settings/preview', '/settings/apply']) {
      expect(JSON.stringify((await req('POST', path, setting)).body)).toMatch(/crossSite/);
    }
  });

  it('keeps jobs, backups and old tokens with the original site', async () => {
    const jobs = async () => ((await req('GET', '/sync')).body as SyncOverview).jobs;
    expect((await jobs()).map((j) => j.participants)).toEqual([['a1', 'a2']]);
    expect(((await req('GET', '/admin/backups')).body as BackupSettingsView).instances).toMatchObject({ value: [], effective: ['a1', 'a2'] });
    expect((await req('PUT', '/site-settings', { default: 'site-b' })).status).toBe(200);
    expect((await jobs()).map((j) => j.participants)).toEqual([['a1', 'a2']]);
    expect((await block({ site: 'site-b' }, oldToken)).status).toBe(400);
    expect((await block({ instances: ['b1'] }, oldToken)).status).toBe(400);
    expect(written).toEqual([]);
    expect(((await req('GET', '/instances', undefined, oldToken)).body as { name: string }[]).map((i) => i.name)).toEqual(['a1', 'a2']);
    expect((await req('PUT', '/site-settings', { default: 'home' })).status).toBe(200);
  });

  it('saves a job across sites only when it says so', async () => {
    const job = { name: 'x', mode: 'one-way', source: 'a1', instances: ['b1'] };
    expect((await req('POST', '/sync/jobs', job)).status).toBe(400);
    const made = await req('POST', '/sync/jobs', { ...job, crossSite: true });
    expect(made.status).toBe(201);
    // Out of sight for a token of one site.
    const id = (made.body as SyncJobView).id;
    expect(((await req('GET', '/sync', undefined, oldToken)).body as SyncOverview).jobs.map((j) => j.name)).toEqual(['both']);
    expect((await req('POST', `/sync/jobs/${id}/run`, { dryRun: true }, oldToken)).status).toBe(400);
    expect((await req('POST', `/sync/jobs/${id}/delete`, {}, oldToken)).status).toBe(400);
    expect((await req('POST', '/sync/jobs', { ...job, crossSite: true }, oldToken)).status).toBe(400);
    expect((await req('POST', `/sync/jobs/${id}/delete`, {})).status).toBe(200);
  });

  it('runs a job only as it was confirmed', async () => {
    const input = { name: 'r', mode: 'one-way', source: 'a1' };
    const made = (await req('POST', '/sync/jobs', input)).body as SyncJobView;
    const run = (revision: string) => req('POST', `/sync/jobs/${made.id}/run`, { dryRun: true, revision });
    expect((await run(made.revision)).status).toBe(200);
    expect((await req('POST', `/sync/jobs/${made.id}`, { ...input, gravity: 'always' })).status).toBe(200);
    const late = await run(made.revision);
    expect([late.status, JSON.stringify(late.body)]).toEqual([400, expect.stringMatching(/has changed/)]);
    expect((await req('POST', `/sync/jobs/${made.id}/delete`, {})).status).toBe(200);
  });

  it('counts the source a two-way job copies settings from', async () => {
    const job = { name: 'y', mode: 'two-way', source: 'b1', instances: ['a1', 'a2'], settings: { enabled: true, include: ['dns.*'] } };
    expect(JSON.stringify((await req('POST', '/sync/jobs', job)).body)).toMatch(/more than one site/);
    expect((await req('POST', '/sync/jobs', { ...job, crossSite: true }, oldToken)).status).toBe(400);
  });

  it('hides runs that involved another site from a limited token', async () => {
    const made = await req('POST', '/sync/jobs', { name: 'z', mode: 'one-way', source: 'a1', instances: ['b1'], crossSite: true });
    const id = (made.body as SyncJobView).id;
    expect((await req('POST', `/sync/jobs/${id}/run`, { dryRun: true })).status).toBe(200);
    expect((await req('POST', `/sync/jobs/${id}`, { name: 'z', mode: 'one-way', source: 'a1', instances: ['a2'] })).status).toBe(200);
    const runs = async (token?: string) => ((await req('GET', `/sync/runs?job=${id}`, undefined, token)).body as SyncRun[]).map((r) => r.instances);
    expect(await runs()).toEqual([['a1', 'b1']]);
    expect(await runs(oldToken)).toEqual([]);
    expect((await req('POST', `/sync/jobs/${id}/run`, { dryRun: true }, oldToken)).status).toBe(200);
    expect(await runs(oldToken)).toEqual([['a1', 'a2']]);
    expect((await req('POST', `/sync/jobs/${id}/delete`, {})).status).toBe(200);
  });

  it('sees a job saved after an earlier change replaced the sync service', async () => {
    const exclusive = Fleet.prototype.exclusive;
    let calls = 0;
    let made: { status: number; body: unknown } | undefined;
    const spy = vi.spyOn(Fleet.prototype, 'exclusive').mockImplementation(async function <T>(this: Fleet, fn: () => Promise<T>): Promise<T> {
      // The second change: the first has replaced the service by now.
      if (++calls === 2) made = await req('POST', '/sync/jobs', { name: 'late', mode: 'one-way', source: 'a1' });
      return exclusive.call(this, fn) as Promise<T>;
    });
    try {
      const first = req('PUT', '/site-settings', { compareAcross: false });
      const moved = req('PUT', '/instances/a1/site', { site: 'site-b' });
      expect((await first).status).toBe(200);
      expect([(await moved).status, made?.status]).toEqual([409, 201]);
    } finally {
      spy.mockRestore();
    }
    expect((await req('POST', `/sync/jobs/${(made?.body as SyncJobView).id}/delete`, {})).status).toBe(200);
  });

  it('refuses moving the source of a job that writes to its whole site', async () => {
    const made = await req('POST', '/sync/jobs', { name: 'w', mode: 'one-way', source: 'a1' });
    const moved = await req('PUT', '/instances/a1/site', { site: 'site-b' });
    expect([moved.status, JSON.stringify(moved.body)]).toEqual([409, expect.stringMatching(/copies from/)]);
    expect((await req('POST', `/sync/jobs/${(made.body as SyncJobView).id}/delete`, {})).status).toBe(200);
  });

  it('limits tokens to their sites', async () => {
    expect((await makeToken('none', ['read'])).status).toBe(400);
    // Sites added later would come with it.
    expect((await makeToken('wide', ['read'], 'all')).status).toBe(400);
    expect((await makeToken('unknown', ['read'], ['nope'])).status).toBe(404);
    const b = ((await makeToken('b', ['read', 'blocking'], ['site-b'])).body as ApiTokenCreated).token;
    expect((await block({ instances: ['b1'] }, b)).status).toBe(200);
    expect((await block({ instances: ['a1'] }, b)).status).toBe(400);
    expect(written).toEqual(['b1']);
    expect(((await req('GET', '/status', undefined, b)).body as { name: string }[]).map((s) => s.name)).toEqual(['b1']);
    expect((await req('GET', '/status?site=home', undefined, b)).status).toBe(400);
    expect((await req('GET', '/sites', undefined, b)).body as SitesView).toMatchObject({ sites: [{ id: 'site-b' }], default: null });
    // Only what stayed within its site: no app changes, no cross-site ones.
    const seen = (await req('GET', '/audit', undefined, b)).body as AuditEntry[];
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((e) => e.results.length > 0 && e.results.every((x) => x.instance === 'b1'))).toBe(true);
    const all = ((await makeToken('all', ['read', 'sites'], 'all')).body as ApiTokenCreated).token;
    expect(((await req('GET', '/instances', undefined, all)).body as unknown[]).length).toBe(3);
    expect(((await req('GET', '/admin/tokens')).body as ApiTokenSettingsView).tokens.map((t) => [t.name, t.sites])).toEqual([['old', null], ['b', ['site-b']], ['all', 'all']]);
  });

  it('moves instances, and removes only sites nothing refers to', async () => {
    expect((await req('PUT', '/instances/a2/site', { site: 'site-b' })).status).toBe(200);
    // The two-way job now has one instance left, still of the original site.
    expect(((await req('GET', '/sync')).body as SyncOverview).jobs[0]?.participants).toEqual(['a1']);
    expect((await req('PUT', '/instances/a2/site', { site: 'home' })).status).toBe(200);
    expect((await req('DELETE', '/sites/home')).status).toBe(409);
    expect((await req('DELETE', '/sites/site-b')).status).toBe(409);
    expect((await req('DELETE', '/admin/instances/b1')).status).toBe(200);
    // A token still names it.
    expect((await req('DELETE', '/sites/site-b')).status).toBe(409);
    expect((await req('DELETE', '/admin/tokens/b')).status).toBe(200);
    expect((await req('DELETE', '/sites/site-b')).status).toBe(200);
    expect((await block({})).status).toBe(200);
  });

  it('lets a token with the sites scope manage sites, unless it is limited to some', async () => {
    const made = await makeToken('site-admin', ['sites']);
    expect(made.status).toBe(201);
    const t = (made.body as ApiTokenCreated).token;
    const added = await req('POST', '/sites', { name: 'Site C' }, t);
    expect(added).toMatchObject({ status: 201, body: { id: 'site-c', name: 'Site C' } });
    // Still for all sites now that there are two.
    expect((await req('PUT', '/instances/a2/site', { site: 'site-c' }, t)).status).toBe(200);
    expect((await req('PUT', '/sites/site-c', { name: 'Site D' }, t)).status).toBe(200);
    expect((await req('PUT', '/site-settings', { compareAcross: true }, t)).body).toMatchObject({ compareAcross: true });
    expect((await req('PUT', '/site-settings', { compareAcross: false }, t)).status).toBe(200);
    expect(((await req('GET', '/site-settings', undefined, t)).body as SiteSettingsView).sites).toMatchObject([
      { id: 'home', instances: ['a1'] },
      { id: 'site-c', name: 'Site D', instances: ['a2'] },
    ]);
    expect((await req('DELETE', '/sites/site-c', undefined, t)).status).toBe(409);
    expect((await req('PUT', '/instances/a2/site', { site: 'home' }, t)).status).toBe(200);
    // Reading sites is not managing them, and no limited token gets the scope.
    const reader = ((await makeToken('site-reader', ['read'], ['home', 'site-c'])).body as ApiTokenCreated).token;
    expect((await req('POST', '/sites', { name: 'x' }, reader)).status).toBe(403);
    expect((await makeToken('limited', ['sites'], ['site-c'])).status).toBe(400);
    expect((await req('DELETE', '/admin/tokens/site-reader')).status).toBe(200);
    expect((await req('DELETE', '/sites/site-c', undefined, t)).status).toBe(200);
    const audit = (await req('GET', '/audit')).body as AuditEntry[];
    expect(audit.find((e) => e.action === 'sites.add')?.user).toBe('token:site-admin');
    expect((await req('DELETE', '/admin/tokens/site-admin')).status).toBe(200);
  });

  it('leaves a new instance from the environment out until it has a site', async () => {
    expect((await req('POST', '/sites', { name: 'Site B' })).status).toBe(201);
    await runtime.stop();
    env.PIHOLE_INSTANCES = `${env.PIHOLE_INSTANCES ?? ''},b1|${urls.get('b1') ?? ''}|x`;
    await boot();
    expect((await siteView()).warnings.join()).toMatch(/"b1" has no site/);
    expect((await req('GET', '/sites')).body).toMatchObject({ unassigned: ['b1'] });
    expect((await block({ site: ['home', 'site-b'], crossSite: true })).status).toBe(200);
    expect(written.sort()).toEqual(['a1', 'a2']);
    expect((await req('PUT', '/instances/b1/site', { site: 'site-b' })).status).toBe(200);
    expect((await req('GET', '/sites')).body).toMatchObject({ unassigned: [] });
  });
});

describe('comparing across sites', () => {
  it('leaves an unassigned instance on its own', () => {
    const { sites } = resolve({ ...two, compareAcross: true }, [...names, 'x1']);
    expect(sites.compareGroups([...names, 'x1'])).toEqual([names, ['x1']]);
  });
});

describe('sites in the config file', () => {
  it('reads sites, instance sites and token sites', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'pf-sites-cfg-')), 'config.yml');
    writeFileSync(
      file,
      `sites: { default: site-b, compareAcross: true, list: [{ id: site-a, name: Site A }, { id: site-b }] }
instances:
  - { name: a1, url: "http://192.0.2.1", password: x, site: site-a }
  - { name: b1, url: "http://192.0.2.2", password: x, site: site-b }
api: { tokens: [{ name: t, scopes: [read], sites: [site-a], sha256: "${'a'.repeat(64)}" }] }
`
    );
    // PIHOLE_INSTANCES overrides the address and keeps the site.
    const cfg = loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true', PIHOLE_INSTANCES: 'a1|http://192.0.2.9|y' });
    expect(cfg.sites.defaultId).toBe('site-b');
    expect(cfg.sites.compareAcross).toBe(true);
    expect([cfg.sites.of('a1'), cfg.sites.of('b1')]).toEqual(['site-a', 'site-b']);
    expect(cfg.apiTokens[0]?.sites).toEqual(['site-a']);
  });

  it('remembers the original site, and holds tokens to a site that is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-sites-start-'));
    const file = join(dir, 'config.yml');
    const { token, sha256 } = newToken();
    const start = (sites: string) => {
      writeFileSync(
        file,
        `sites: ${sites}
instances:
  - { name: a1, url: "http://127.0.0.1:1", password: x, site: site-a }
  - { name: b1, url: "http://127.0.0.1:1", password: x, site: site-b }
api: { tokens: [{ name: t, scopes: [read, blocking], sites: [site-a], sha256: "${sha256}" }] }
`
      );
      return Runtime.start(loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true', DATA_DIR: dir }), { log: () => undefined });
    };
    const list = 'list: [{ id: site-a }, { id: site-b }]';
    let r = await start(`{ default: site-a, ${list} }`);
    await r.stop();
    r = await start(`{ default: site-b, ${list} }`);
    expect([r.config.sites.defaultId, r.config.sites.originalId]).toEqual(['site-b', 'site-a']);
    await r.stop();
    r = await start(`{ original: site-b, ${list} }`);
    expect(r.config.sites.originalId).toBe('site-b');
    await r.stop();

    writeFileSync(file, `sites: { list: [{ id: site-b }] }
instances: [{ name: b1, url: "http://127.0.0.1:1", password: x }]
api: { tokens: [{ name: t, scopes: [read, blocking], sites: [site-a], sha256: "${sha256}" }] }
`);
    r = await Runtime.start(loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true', DATA_DIR: dir }), { log: () => undefined });
    expect(r.config.sites.implied()).toEqual([]);
    const s = await listen(r.handle);
    expect(await (await fetch(`${s.url}/api/sites`)).json()).toMatchObject({ sites: [{ id: 'site-b' }], original: null });
    const res = await fetch(`${s.url}/api/v1/blocking`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"blocking":false}',
    });
    expect([res.status, await res.text()]).toEqual([400, expect.stringMatching(/no instances/)]);
    s.server.close();
    await r.stop();
  });

  it('changes a lone instance without a site only when it is named', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-sites-lone-'));
    const file = join(dir, 'config.yml');
    const { token, sha256 } = newToken();
    writeFileSync(file, `sites: { list: [{ id: site-a }] }
instances: [{ name: b1, url: "http://127.0.0.1:1", password: x, site: site-b }]
api: { tokens: [{ name: t, scopes: [blocking], sites: all, sha256: "${sha256}" }] }
`);
    const r = await Runtime.start(loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true', DATA_DIR: dir }), { log: () => undefined });
    const s = await listen(r.handle);
    const block = async (target: object) =>
      (
        await fetch(`${s.url}/api/v1/blocking`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ blocking: false, ...target }),
        })
      ).status;
    expect(await block({})).toBe(400);
    expect(await block({ instances: ['b1'] })).toBe(200);
    s.server.close();
    await r.stop();
  });

  it('lets only a current token that is for all sites change them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-sites-token-'));
    const file = join(dir, 'config.yml');
    const all = newToken();
    const unset = newToken();
    const write = (site: string) => {
      writeFileSync(file, `sites: { list: [{ id: ${site} }] }
api:
  tokens:
    - { name: all, scopes: [sites], sites: all, sha256: "${all.sha256}" }
    - { name: unset, scopes: [sites], sha256: "${unset.sha256}" }
`);
    };
    const start = async () => {
      const r = await Runtime.start(loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true', DATA_DIR: dir }), { log: () => undefined });
      const s = await listen(r.handle);
      const put = async (token: string, body: object) =>
        (
          await fetch(`${s.url}/api/v1/site-settings`, {
            method: 'PUT',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        ).status;
      return { r, put, stop: async () => { s.server.close(); await r.stop(); } };
    };
    write('site-a');
    let app = await start();
    // Also while there is one site, which it could use entirely.
    expect(await app.put(unset.token, { compareAcross: true })).toBe(403);
    expect(await app.put(all.token, { compareAcross: true })).toBe(200);
    // Removed after it was let in, before its change was made.
    const gone = { name: 'gone', scopes: ['sites' as const], sites: 'all' as const, sha256: newToken().sha256, source: 'app' as const, created: null, createdBy: null, expires: null };
    await expect(app.r.addSite('Site C', { u: 'token:gone', token: gone })).rejects.toThrow(/no longer/);
    expect(app.r.siteSettings().sites.map((s) => s.id)).toEqual(['site-a']);
    await app.stop();

    // With the first site gone, another default takes over its access.
    write('site-b');
    app = await start();
    expect(await app.put(all.token, { default: 'site-b' })).toBe(409);
    expect(app.r.siteSettings().original).toBe('site-a');
    await app.r.saveSiteSettings({ default: 'site-b' }, { u: 'admin' });
    expect(app.r.siteSettings().original).toBe('site-b');
    await app.stop();
  });
});
