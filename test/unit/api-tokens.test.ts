import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_SCOPES, type ApiTokenCreated, type ApiTokenSettingsView } from '../../src/shared/api.js';
import type { AuditEntry, MeResponse } from '../../src/shared/types.js';
import { hashToken, newToken, resolveTokens, TokenStore } from '../../src/server/api/tokens.js';
import { ApiRegistry } from '../../src/server/api/registry.js';
import { loadConfig } from '../../src/server/config.js';
import { Runtime } from '../../src/server/runtime.js';

const CODE = 'ABCD-EFGH-JKMN';

class Client {
  cookies = new Map<string, string>();
  csrf = '';
  constructor(readonly base: string) {}
  async req(path: string, init: RequestInit & { json?: unknown } = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    if (this.csrf) headers.set('x-csrf-token', this.csrf);
    let body = init.body;
    if (init.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(init.json);
    }
    const res = await fetch(this.base + path, { ...init, body, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair = ''] = c.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies.set(pair.slice(0, i), v);
      else this.cookies.delete(pair.slice(0, i));
    }
    return res;
  }
  async login() {
    await this.req('/auth/login', { method: 'POST', json: { username: 'admin', password: 'correct horse' } });
    this.csrf = ((await (await this.req('/auth/me')).json()) as MeResponse).csrfToken ?? '';
  }
}

async function start(env: Record<string, string>) {
  const runtime = await Runtime.start(loadConfig({ PORT: '0', ...env }), { setupCode: CODE, log: () => undefined });
  const server: Server = await new Promise((resolve) => {
    const s = createServer(runtime.handle).listen(0, '127.0.0.1', () => { resolve(s); });
  });
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { runtime, url, close: async () => { server.close(); await runtime.stop(); } };
}

describe('token store', () => {
  it('knows tokens only by hash, and refuses expired ones', () => {
    const { token, sha256 } = newToken();
    expect(token).toMatch(/^pft_[\w-]{43}$/);
    expect(sha256).toBe(hashToken(token));
    const store = new TokenStore([
      { name: 'a', scopes: ['read'], sha256, source: 'app', created: null, createdBy: null, expires: '2030-01-01T00:00:00.000Z' },
    ]);
    expect(store.check(token, new Date('2029-12-31T00:00:00Z'))).toMatchObject({ ok: true, token: { name: 'a' } });
    expect(store.check(token, new Date('2030-01-01T00:00:00Z'))).toEqual({ ok: false, reason: 'expired' });
    expect(store.check(`${token}x`)).toEqual({ ok: false, reason: 'unknown' });
    expect(JSON.stringify(store.views())).not.toContain(sha256);
  });
});

describe('route registry', () => {
  it('matches whole segments only', () => {
    const reg = new ApiRegistry();
    reg.add({ method: 'get', path: '/sync/jobs/:id', scope: 'read', summary: '', tag: 't' });
    reg.add({ method: 'post', path: '/sync/jobs/:id/run', scope: 'sync', summary: '', tag: 't' });
    reg.add({ method: 'get', path: '/dns.hosts', scope: 'read', summary: '', tag: 't' });
    expect(reg.match('GET', '/sync/jobs/a%2Fb')?.path).toBe('/sync/jobs/:id');
    expect(reg.match('HEAD', '/sync/jobs/x/')?.path).toBe('/sync/jobs/:id');
    expect(reg.match('POST', '/sync/jobs/x/run')?.scope).toBe('sync');
    expect(reg.match('GET', '/sync/jobs/x/run')).toBeNull();
    expect(reg.match('GET', '/sync/jobs/')).toBeNull();
    expect(reg.match('GET', '/sync/jobs//')).toBeNull();
    expect(reg.match('GET', '/dnsXhosts')).toBeNull();
    expect(reg.match('POST', '/sync/jobs/x/run/more')).toBeNull();
    expect(() => { reg.add({ method: 'get', path: '/dns.hosts', scope: 'read', summary: '', tag: 't' }); }).toThrow(/twice/);
  });
});

describe('API tokens in the config file', () => {
  it('reads the sample block, and refuses a name used twice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-tokens-cfg-'));
    const file = join(dir, 'config.yml');
    // The sample's api block, switched on.
    const sample = readFileSync('config.example.yml', 'utf8');
    const lines = sample.split('\n');
    const start = lines.indexOf('# api:');
    const end = lines.findIndex((l, i) => i > start && !l.startsWith('#'));
    expect(start).toBeGreaterThan(0);
    writeFileSync(file, lines.slice(start, end).map((l) => l.replace(/^# ?/, '')).join('\n'));
    const cfg = loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true' });
    expect(cfg.apiTokens.map((t) => [t.name, t.scopes, t.source, t.expires])).toEqual([
      ['home-assistant', ['read', 'blocking'], 'env', '2027-12-31T00:00:00.000Z'],
    ]);
    const sha256 = 'a'.repeat(64);
    writeFileSync(file, `api:\n  tokens:\n    - { name: x, scopes: [read], sha256: ${sha256} }\n    - { name: X, scopes: [read], sha256: ${sha256} }\n`);
    expect(() => loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true' })).toThrow(/used twice/);
    writeFileSync(file, `api:
  tokens:
    - { name: x, scopes: [read], sha256: "${sha256}" }
    - { name: y, scopes: [backups], sha256: "${sha256}" }
`);
    expect(() => loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true' })).toThrow(/same sha256/);
    // A stored token that is the config file's token under another name is left out.
    const fileToken = { name: 'x', scopes: ['read' as const], sha256, source: 'env' as const, created: null, createdBy: null, expires: null };
    const stored = { name: 'other', scopes: ['backups' as const], sha256, created: '', createdBy: 'a', expires: null };
    expect(resolveTokens([fileToken], [stored])).toEqual({ tokens: [fileToken], warnings: ['API token "other" is the same token as one in the config file, which wins.'] });
  });
});

describe('API tokens', () => {
  let app: Awaited<ReturnType<typeof start>>;
  let c: Client;
  let dataDir = '';
  // A token set in the config file, known only by its hash there.
  const fromFile = newToken();

  const create = async (json: unknown) => c.req('/api/admin/tokens', { method: 'POST', json });
  const token = async (name: string, scopes: string[]) => {
    const res = await create({ name, scopes, expiresInDays: null });
    expect(res.status).toBe(201);
    return ((await res.json()) as ApiTokenCreated).token;
  };
  const call = (path: string, value: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${value}`);
    if (init.json !== undefined) headers.set('content-type', 'application/json');
    return fetch(`${app.url}/api/v1${path}`, { ...init, headers, body: init.json === undefined ? init.body : JSON.stringify(init.json) });
  };
  const view = async () => (await (await c.req('/api/admin/tokens')).json()) as ApiTokenSettingsView;

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'pf-tokens-'));
    const configFile = join(dataDir, 'config.yaml');
    writeFileSync(configFile, `api:\n  tokens:\n    - name: monitoring\n      scopes: [read]\n      sha256: ${fromFile.sha256}\n`);
    app = await start({ DATA_DIR: dataDir, CONFIG_FILE: configFile, PIHOLE_INSTANCES: 'pi-a|http://127.0.0.1:9|pw' });
    c = new Client(app.url);
    await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'password', username: 'admin', password: 'correct horse' } });
    await c.login();
  });
  afterAll(async () => {
    await app.close();
  });

  it('shows a new token once, and stores only its hash', async () => {
    const value = await token('grafana', ['read']);
    expect(value).toMatch(/^pft_/);
    const listed = await view();
    expect(listed.tokens.map((t) => [t.name, t.source, t.scopes])).toEqual([
      ['monitoring', 'env', ['read']],
      ['grafana', 'app', ['read']],
    ]);
    expect(JSON.stringify(listed)).not.toContain(value);
    const file = readFileSync(join(dataDir, 'app-settings.json'), 'utf8');
    expect(file).not.toContain(value);
    expect(file).toContain(hashToken(value));
    // Names are unique, also against the config file's.
    expect((await create({ name: 'Grafana', scopes: ['read'], expiresInDays: null })).status).toBe(409);
    expect((await create({ name: 'MONITORING', scopes: ['read'], expiresInDays: 30 })).status).toBe(409);
    expect((await create({ name: 'x', scopes: [], expiresInDays: null })).status).toBe(400);
    expect((await create({ name: '../x', scopes: ['read'], expiresInDays: null })).status).toBe(400);
  });

  it('lets a token use the routes its scopes allow, without cookies or CSRF', async () => {
    const reader = await token('reader', ['read']);
    const res = await call('/instances', reader);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(((await res.json()) as { name: string }[]).map((i) => i.name)).toEqual(['pi-a']);
    // A run that isn't clearly a dry run is refused, not run for real.
    const syncer = await token('syncer', ['sync']);
    const wrong = await call('/sync/jobs/nope/run', syncer, { method: 'POST', json: { dryRun: 'yes' } });
    expect(wrong.status).toBe(400);
    expect((await call('/sync/jobs/nope/run', syncer, { method: 'POST', json: { dryRun: true } })).status).toBe(400);
    // POST routes that only read are in `read`.
    expect((await call('/settings/preview', reader, { method: 'POST', json: {} })).status).toBe(400);

    const denied = await call('/blocking', reader, { method: 'POST', json: { blocking: false } });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toMatch(/"blocking" scope/);
    // Exports hold Pi-hole secrets: they need `backups`, not `read`.
    expect((await call('/teleporter/pi-a', reader)).status).toBe(403);
    expect((await call('/backups/download?destination=x&name=y', reader)).status).toBe(403);

    const blocker = await token('blocker', ['blocking']);
    const blocked = await call('/blocking', blocker, { method: 'POST', json: { blocking: false, timer: 60 } });
    expect(blocked.status).toBe(200);
    expect((await call('/instances', blocker)).status).toBe(403);
    // The activity log names the token.
    const audit = (await (await c.req('/api/audit')).json()) as AuditEntry[];
    expect(audit.find((e) => e.action === 'blocking')?.user).toBe('token:blocker');
  });

  it('accepts a token set in the config file, which the app cannot remove', async () => {
    expect((await call('/instances', fromFile.token)).status).toBe(200);
    expect((await call('/blocking', fromFile.token, { method: 'POST', json: { blocking: true } })).status).toBe(403);
    const res = await c.req('/api/admin/tokens/monitoring', { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect((await call('/instances', fromFile.token)).status).toBe(200);
  });

  it('never lets a token reach the admin pages, sign-in or session routes', async () => {
    const all = await token('everything', [...API_SCOPES]);
    for (const [method, path] of [
      ['GET', '/admin/tokens'],
      ['POST', '/admin/tokens'],
      ['GET', '/admin/auth'],
      ['PUT', '/admin/auth/local'],
      ['PUT', '/admin/tokens/everything'],
      ['POST', '/admin/tokens/everything/replace'],
      ['DELETE', '/admin/tokens/everything'],
      ['DELETE', '/admin/instances/pi-a'],
    ] as const) {
      expect((await call(path, all, { method, json: method === 'GET' ? undefined : { name: 'x', scopes: ['read'], expiresInDays: null } })).status).toBe(404);
    }
    // The app's own /api takes sessions only.
    const plain = await fetch(`${app.url}/api/instances`, { headers: { authorization: `Bearer ${all}` } });
    expect(plain.status).toBe(401);
    // And /api/v1 takes tokens only: a signed-in session gets nowhere.
    expect((await c.req('/api/v1/instances')).status).toBe(401);
    expect((await view()).tokens.some((t) => t.name === 'x')).toBe(false);
  });

  it('refuses requests without a usable token', async () => {
    const reader = await token('reader-2', ['read']);
    expect((await fetch(`${app.url}/api/v1/instances`)).status).toBe(401);
    expect((await fetch(`${app.url}/api/v1/instances?access_token=${reader}`)).status).toBe(401);
    const basic = await fetch(`${app.url}/api/v1/instances`, { headers: { authorization: `Basic ${Buffer.from('admin:correct horse').toString('base64')}` } });
    expect(basic.status).toBe(401);
    expect(basic.headers.get('www-authenticate')).toBe('Bearer');
    expect((await call('/instances', 'not-a-token')).status).toBe(401);
    expect((await call('/instances', `${reader}x`)).status).toBe(401);
    // Unknown routes are not found, also for a valid token.
    expect((await call('/nothing-here', reader)).status).toBe(404);
  });

  it('stops a removed token at once', async () => {
    const value = await token('short-lived', ['read']);
    expect((await call('/instances', value)).status).toBe(200);
    // Names are unique ignoring case, so any case removes it.
    expect((await c.req('/api/admin/tokens/SHORT-lived', { method: 'DELETE' })).status).toBe(200);
    expect((await call('/instances', value)).status).toBe(401);
    expect((await c.req('/api/admin/tokens/short-lived', { method: 'DELETE' })).status).toBe(404);
  });

  const revision = async (name: string) => (await view()).tokens.find((t) => t.name.toLowerCase() === name.toLowerCase())?.revision ?? 'none';
  const edit = async (name: string, json: object) => c.req(`/api/admin/tokens/${name}`, { method: 'PUT', json: { revision: await revision(name), ...json } });
  const replace = async (name: string, shown?: string) =>
    c.req(`/api/admin/tokens/${name}/replace`, { method: 'POST', json: { revision: shown ?? (await revision(name)) } });
  const lastAudit = async (action: string) => ((await (await c.req('/api/audit')).json()) as AuditEntry[]).find((e) => e.action === action);

  it('changes the access of a token at once, without changing its value', async () => {
    const value = await token('editable', ['read', 'blocking']);
    // Less access needs no confirmation.
    const less = await edit('EDITABLE', { name: 'renamed', scopes: ['read'] });
    expect(less.status).toBe(200);
    expect(await less.text()).not.toContain('pft_');
    expect((await call('/instances', value)).status).toBe(200);
    expect((await call('/blocking', value, { method: 'POST', json: { blocking: true } })).status).toBe(403);
    expect(await lastAudit('token.update')).toMatchObject({ user: 'admin', detail: 'editable → renamed; scopes: read, blocking → read; sites: home → home' });

    // More does, and only what was confirmed is added.
    const more = { name: 'renamed', scopes: ['read', 'blocking', 'backups'] };
    expect((await edit('renamed', more)).status).toBe(409);
    expect((await edit('renamed', { ...more, confirmed: { scopes: ['backups'], sites: [] } })).status).toBe(409);
    expect((await call('/blocking', value, { method: 'POST', json: { blocking: true } })).status).toBe(403);
    expect((await edit('renamed', { ...more, confirmed: { scopes: ['blocking', 'backups'], sites: [] } })).status).toBe(200);
    expect((await call('/blocking', value, { method: 'POST', json: { blocking: true } })).status).toBe(200);
  });

  it('refuses a name in use, and changing a token of the config file', async () => {
    await token('taken', ['read']);
    await token('other', ['read']);
    expect((await edit('other', { name: 'Taken', scopes: ['read'] })).status).toBe(409);
    expect((await edit('other', { name: 'Monitoring', scopes: ['read'] })).status).toBe(409);
    expect((await edit('other', { name: 'OTHER', scopes: ['read'] })).status).toBe(200);
    expect((await edit('monitoring', { name: 'monitoring', scopes: ['read'] })).status).toBe(409);
    expect((await replace('monitoring')).status).toBe(409);
    expect((await edit('nope', { name: 'nope', scopes: ['read'] })).status).toBe(404);
    expect((await edit('other', { name: 'other', scopes: [] })).status).toBe(400);
  });

  it('replaces the value of a token, keeping its access and end date', async () => {
    const made = (await (await create({ name: 'leaked', scopes: ['read', 'sync'], expiresInDays: 30 })).json()) as ApiTokenCreated;
    const shown = (await view()).tokens.find((t) => t.name === 'leaked');
    const res = await replace('leaked');
    expect(res.status).toBe(200);
    const next = (await res.json()) as ApiTokenCreated;
    expect(next.token).toMatch(/^pft_/);
    expect(next.token).not.toBe(made.token);
    expect((await call('/instances', made.token)).status).toBe(401);
    expect((await call('/instances', next.token)).status).toBe(200);
    expect((await view()).tokens.find((t) => t.name === 'leaked')).toMatchObject({ scopes: shown?.scopes, sites: shown?.sites, expires: shown?.expires });
    const entry = await lastAudit('token.replace');
    expect(entry).toMatchObject({ user: 'admin' });
    expect(JSON.stringify(entry)).not.toContain('pft_');
  });

  it('refuses to change a token that is not the one that was shown', async () => {
    await token('shared', ['read', 'backups']);
    const shown = await revision('shared');
    expect((await edit('shared', { name: 'shared', scopes: ['read'] })).status).toBe(200);
    // Also when nothing would be added: it would undo what the other did.
    expect((await edit('shared', { revision: shown, name: 'shared', scopes: ['read'] })).status).toBe(409);
    expect((await replace('shared', shown)).status).toBe(409);

    // Another token made under the same name, with the same access.
    const current = await revision('shared');
    expect((await c.req('/api/admin/tokens/shared', { method: 'DELETE' })).status).toBe(200);
    const other = await token('shared', ['read']);
    expect((await edit('shared', { revision: current, name: 'mine', scopes: ['read'] })).status).toBe(409);
    expect((await replace('shared', current)).status).toBe(409);
    expect((await call('/instances', other)).status).toBe(200);
    expect((await c.req('/api/admin/tokens/shared/replace', { method: 'POST', json: {} })).status).toBe(400);
  });

  it('documents every route a token can use, each with one scope', async () => {
    const all = await token('docs', [...API_SCOPES]);
    const reader = await token('docs-reader', ['read']);
    const res = await call('/openapi.json', reader);
    expect((await call('/openapi.json', reader, { method: 'HEAD' })).status).toBe(200);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { paths: Record<string, Record<string, { 'x-scope': string; requestBody?: unknown }>> };
    expect(JSON.stringify(doc)).toEqual(JSON.stringify(await (await c.req('/api/openapi.json')).json()));
    const ops = Object.entries(doc.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ path, method, op })));
    expect(ops.length).toBeGreaterThan(40);
    for (const { op } of ops) expect(API_SCOPES).toContain(op['x-scope']);
    expect(Object.keys(doc.paths)).not.toContain('/admin/tokens');
    expect(doc.paths['/blocking']?.post?.requestBody).toBeDefined();
    const posts = new Map(ops.filter((o) => o.method === 'post').map((o) => [o.path, o.op as unknown as { responses: object }]));
    const statuses = (path: string) => Object.keys(posts.get(path)?.responses ?? {});
    expect(statuses('/sync/jobs')).toContain('201');
    expect(statuses('/sync/jobs/{id}/run')).toEqual(expect.arrayContaining(['200', '202']));
    // A body the route can do without isn't required; one it needs is.
    const required = (path: string) => (posts.get(path) as { requestBody?: { required: boolean } } | undefined)?.requestBody?.required;
    expect(required('/sync/jobs/{id}/run')).toBe(false);
    expect(required('/blocking')).toBe(true);
    expect(statuses('/blocking')).toContain('200');
    // Every documented GET without parameters is served.
    for (const { path, method } of ops) {
      if (method !== 'get' || path.includes('{')) continue;
      expect([path, (await call(path, all)).status]).not.toEqual([path, 404]);
    }
  });

  it('keeps stored tokens over a restart', async () => {
    const value = await token('kept', ['read']);
    await app.close();
    app = await start({ DATA_DIR: dataDir, PIHOLE_INSTANCES: 'pi-a|http://127.0.0.1:9|pw' });
    expect((await call('/instances', value)).status).toBe(200);
    // The config file token is gone with the config file.
    expect((await call('/instances', fromFile.token)).status).toBe(401);
    // An app token of that name, shadowed once the config file is back, can't
    // be removed in a way that looks as if the config file's token were gone.
    c = new Client(app.url);
    await c.login();
    const shadowed = await token('monitoring', ['backups']);
    await app.close();
    app = await start({ DATA_DIR: dataDir, CONFIG_FILE: join(dataDir, 'config.yaml'), PIHOLE_INSTANCES: 'pi-a|http://127.0.0.1:9|pw' });
    c = new Client(app.url);
    await c.login();
    expect((await call('/instances', shadowed)).status).toBe(401);
    expect((await c.req('/api/admin/tokens/monitoring', { method: 'DELETE' })).status).toBe(409);
    expect((await call('/instances', fromFile.token)).status).toBe(200);
  });
});

describe('an expired token', () => {
  it('gets no new value, which would be expired too', async () => {
    const env = { DATA_DIR: mkdtempSync(join(tmpdir(), 'pf-tokens-expired-')), PIHOLE_INSTANCES: 'pi-a|http://127.0.0.1:9|pw' };
    let app = await start(env);
    try {
      let c = new Client(app.url);
      await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'password', username: 'admin', password: 'correct horse' } });
      await c.login();
      expect((await c.req('/api/admin/tokens', { method: 'POST', json: { name: 'old', scopes: ['read'], expiresInDays: 1 } })).status).toBe(201);
      await app.close();
      const file = join(env.DATA_DIR, 'app-settings.json');
      const stored = JSON.parse(readFileSync(file, 'utf8')) as { apiTokens: { expires: string; sha256: string }[] };
      const before = stored.apiTokens.map((t) => ({ ...t, expires: '2020-01-01T00:00:00.000Z' }));
      writeFileSync(file, JSON.stringify({ ...stored, apiTokens: before }));
      app = await start(env);
      c = new Client(app.url);
      await c.login();
      const [shown] = ((await (await c.req('/api/admin/tokens')).json()) as ApiTokenSettingsView).tokens;
      expect(shown?.expired).toBe(true);
      const res = await c.req('/api/admin/tokens/old/replace', { method: 'POST', json: { revision: shown?.revision } });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/has expired/);
      expect((JSON.parse(readFileSync(file, 'utf8')) as typeof stored).apiTokens).toEqual(before);
    } finally {
      await app.close();
    }
  });
});

describe('sites of a token', () => {
  it('never gives an edited token a site nobody chose', async () => {
    const app = await start({ DATA_DIR: mkdtempSync(join(tmpdir(), 'pf-tokens-sites-')), PIHOLE_INSTANCES: 'pi-a|http://127.0.0.1:9|pw' });
    try {
      const c = new Client(app.url);
      await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'password', username: 'admin', password: 'correct horse' } });
      await c.login();
      const tokens = async () => ((await (await c.req('/api/admin/tokens')).json()) as ApiTokenSettingsView).tokens;
      const send = async (method: string, path: string, json: object) => {
        const revision = method === 'PUT' ? (await tokens()).find((t) => path.endsWith(`/${t.name}`))?.revision : undefined;
        return c.req(`/api${path}`, { method, json: { ...json, revision } });
      };
      const sitesOf = async (name: string) =>
        (await tokens()).find((t) => t.name === name)?.sites;
      expect((await send('POST', '/admin/tokens', { name: 'old', scopes: ['read'], expiresInDays: null })).status).toBe(201);
      expect((await send('POST', '/admin/tokens', { name: 'wide', scopes: ['read'], sites: 'all', expiresInDays: null })).status).toBe(400);
      const addSite = async (name: string) => ((await (await send('POST', '/sites', { name })).json()) as { id: string }).id;
      const second = await addSite('Site B');

      // One made while there was a single site keeps only that one.
      expect((await send('PUT', '/admin/tokens/old', { name: 'old-2', scopes: ['read'] })).status).toBe(200);
      expect(await sitesOf('old-2')).toBeNull();
      const wider = { name: 'old', scopes: ['read'], sites: ['home', second] };
      expect((await send('PUT', '/admin/tokens/old-2', wider)).status).toBe(409);
      expect((await send('PUT', '/admin/tokens/old-2', { ...wider, confirmed: { scopes: [], sites: [second] } })).status).toBe(200);
      expect((await send('PUT', '/admin/tokens/old', { ...wider, sites: ['home', 'nope'], confirmed: { scopes: [], sites: ['nope'] } })).status).toBe(404);
      const third = await addSite('Site C');
      expect(await sitesOf('old')).toEqual(['home', second]);

      // The Sites scope means all sites, which has to be confirmed as such...
      const manager = { name: 'old', scopes: ['read', 'sites'] };
      expect((await send('PUT', '/admin/tokens/old', { ...manager, confirmed: { scopes: ['sites'], sites: [third] } })).status).toBe(409);
      expect((await send('PUT', '/admin/tokens/old', { ...manager, confirmed: { scopes: ['sites'], sites: 'all' } })).status).toBe(200);
      expect(await sitesOf('old')).toBe('all');
      // ...and without it the token stays with the sites of that moment.
      expect((await send('PUT', '/admin/tokens/old', { name: 'old', scopes: ['read'], sites: 'all' })).status).toBe(400);
      expect((await send('PUT', '/admin/tokens/old', { name: 'old', scopes: ['read'] })).status).toBe(200);
      await addSite('Site D');
      expect(await sitesOf('old')).toEqual(['home', second, third]);
    } finally {
      await app.close();
    }
  });
});
