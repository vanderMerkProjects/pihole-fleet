import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mergeSettings } from '../../src/server/admin/settings.js';
import { loadConfig } from '../../src/server/config.js';
import { Runtime, StartupError } from '../../src/server/runtime.js';
import type { AuthSettingsView, InstanceView, MeResponse } from '../../src/shared/types.js';

const CODE = 'ABCD-EFGH-JKMN';

// Minimal fake Pi-hole: sign-in, blocking state, sign-out.
let fake: Server;
let fakeUrl = '';
let fakeLogouts = 0;

function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer(handler).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post('/api/auth', (req, res) => {
    if (req.body.password === 'pi-pw') res.json({ session: { valid: true, sid: 'sid-1', validity: 300 } });
    else res.status(401).json({ session: { valid: false, sid: null, message: 'password incorrect' } });
  });
  app.delete('/api/auth', (_req, res) => {
    fakeLogouts++;
    res.status(204).end();
  });
  app.get('/api/dns/blocking', (req, res) => {
    if (req.get('x-ftl-sid') !== 'sid-1') {
      res.status(401).json({ error: { key: 'unauthorized', message: 'Unauthorized' } });
      return;
    }
    res.json({ blocking: 'enabled', timer: null });
  });
  ({ server: fake, url: fakeUrl } = await listen(app));
});

afterAll(() => {
  fake.close();
});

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
  async me(): Promise<MeResponse> {
    const me = (await (await this.req('/auth/me')).json()) as MeResponse;
    this.csrf = me.csrfToken ?? '';
    return me;
  }
  async login(username = 'admin', password = 'correct horse') {
    const res = await this.req('/auth/login', { method: 'POST', json: { username, password } });
    if (res.ok) await this.me();
    return res;
  }
}

async function start(env: Record<string, string>, opts: { cfJwks?: JWTVerifyGetKey } = {}) {
  const runtime = await Runtime.start(loadConfig({ PORT: '0', ...env }), { setupCode: CODE, log: () => undefined, ...opts });
  const { server, url } = await listen(runtime.handle);
  return { runtime, server, url, close: async () => { server.close(); await runtime.stop(); } };
}

const tempDir = () => mkdtempSync(join(tmpdir(), 'pf-rt-'));

describe('stored settings', () => {
  it('lets the environment win per sign-in method and per instance', () => {
    const env = loadConfig({
      PORT: '0',
      PIHOLE_INSTANCES: 'a|http://a|pw',
      CF_ACCESS_TEAM_DOMAIN: 'team',
      CF_ACCESS_AUD: 'aud',
    });
    const m = mergeSettings(env, {
      version: 1,
      sessionSecret: 'x'.repeat(64),
      auth: { local: { username: 'u', passwordHash: 'h' }, cfAccess: { teamDomain: 'other.cloudflareaccess.com', aud: 'z' }, noLogin: true },
      instances: [
        { name: 'a', url: 'http://elsewhere', password: 'p', insecureTls: false },
        { name: 'b', url: 'http://b', password: 'p', insecureTls: false },
      ],
    });
    expect(m.sources).toMatchObject({ local: 'app', cfAccess: 'env', oidc: null, noLogin: null, sessionSecret: 'app' });
    expect(m.cfg.auth.cfAccess).toEqual({ teamDomain: 'team.cloudflareaccess.com', aud: 'aud' });
    // A stored "no login" never applies once a sign-in method exists.
    expect(m.cfg.auth.disabled).toBe(false);
    expect(m.cfg.instances.map((i) => [i.name, i.url])).toEqual([['a', 'http://a'], ['b', 'http://b']]);
    expect(m.sources.instances.get('a')).toBe('env');
    expect(m.warnings.join(' ')).toMatch(/"a"/);
  });

  it('refuses to start on an unreadable settings file instead of reopening setup', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'app-settings.json'), '{ not json');
    await expect(Runtime.start(loadConfig({ PORT: '0', DATA_DIR: dir }), { log: () => undefined })).rejects.toBeInstanceOf(StartupError);
  });

  it('still refuses to start without any sign-in when there is no DATA_DIR', async () => {
    await expect(Runtime.start(loadConfig({ PORT: '0', PIHOLE_INSTANCES: `a|${fakeUrl}|pi-pw` }), { log: () => undefined })).rejects.toThrow(
      /No authentication configured/
    );
  });
});

describe('first-run setup', () => {
  it('serves only setup until it is done with the right code', async () => {
    const dir = tempDir();
    const app = await start({ DATA_DIR: dir });
    try {
      expect(app.runtime.mode).toBe('setup');
      const c = new Client(app.url);
      expect((await c.me()).setupRequired).toBe(true);
      expect((await c.req('/api/instances')).status).toBe(503);
      expect((await c.req('/setup', { method: 'POST', json: { code: 'WRONG', mode: 'none' } })).status).toBe(403);
      const short = await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'password', username: 'admin', password: 'short' } });
      expect(short.status).toBe(400);
      // Dashes, spaces and case don't matter in the code.
      const ok = await c.req('/setup', {
        method: 'POST',
        json: { code: CODE.toLowerCase().replaceAll('-', ' '), mode: 'password', username: 'admin', password: 'correct horse' },
      });
      expect(ok.status).toBe(200);
      expect(app.runtime.mode).toBe('running');
      expect((await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'none' } })).status).toBe(404);
      expect((await c.login()).status).toBe(200);
      const me = await c.me();
      expect(me).toMatchObject({ authenticated: true, managed: true, methods: { local: true } });
      const raw = readFileSync(join(dir, 'app-settings.json'), 'utf8');
      expect(raw).not.toContain('correct horse');
      if (process.platform !== 'win32') expect(statSync(join(dir, 'app-settings.json')).mode & 0o777).toBe(0o600);
    } finally {
      await app.close();
    }
    // After a restart the stored settings are used: no setup, same login.
    const again = await start({ DATA_DIR: dir });
    try {
      expect(again.runtime.mode).toBe('running');
      expect((await new Client(again.url).login()).status).toBe(200);
    } finally {
      await again.close();
    }
  });

  it('stops accepting codes after too many wrong ones', async () => {
    const app = await start({ DATA_DIR: tempDir() });
    try {
      const c = new Client(app.url);
      for (let i = 0; i < 10; i++) await c.req('/setup', { method: 'POST', json: { code: `WRONG${i}`, mode: 'none' } });
      expect((await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'none' } })).status).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('can be completed without login (behind another sign-in layer)', async () => {
    const app = await start({ DATA_DIR: tempDir() });
    try {
      const c = new Client(app.url);
      expect((await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'none' } })).status).toBe(200);
      expect(await c.me()).toMatchObject({ authenticated: true, method: 'none' });
    } finally {
      await app.close();
    }
  });
});

describe('Sign-in and Instances pages', () => {
  let app: Awaited<ReturnType<typeof start>>;
  let c: Client;
  let sign: (claims: Record<string, unknown>) => Promise<string>;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
    sign = (claims) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer('https://team.cloudflareaccess.com')
        .setAudience('the-aud')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
    app = await start({ DATA_DIR: tempDir(), PIHOLE_INSTANCES: `envpi|${fakeUrl}|pi-pw` }, { cfJwks: createLocalJWKSet({ keys: [jwk] }) });
    c = new Client(app.url);
    await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'password', username: 'admin', password: 'correct horse' } });
    await c.login();
  });
  afterAll(async () => {
    await app.close();
  });

  it('never leaves the app without a way to sign in', async () => {
    const res = await c.req('/api/admin/auth/local', { method: 'DELETE' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/no way to sign in/);
  });

  it('needs the current password to change it, and keeps the session', async () => {
    const wrong = await c.req('/api/admin/auth/local', { method: 'PUT', json: { username: 'admin', password: 'new password', currentPassword: 'nope' } });
    expect(wrong.status).toBe(403);
    const ok = await c.req('/api/admin/auth/local', {
      method: 'PUT',
      json: { username: 'admin', password: 'new password', currentPassword: 'correct horse' },
    });
    expect(ok.status).toBe(200);
    expect((await c.me()).authenticated).toBe(true);
    expect((await new Client(app.url).login('admin', 'correct horse')).status).toBe(401);
    expect((await new Client(app.url).login('admin', 'new password')).status).toBe(200);
  });

  it('requires an explicit choice before SSO admits everyone, and keeps SSO off until a test sign-in', async () => {
    const base = {
      issuer: 'https://idp.example.com',
      clientId: 'fleet',
      clientSecret: 'super-secret-client',
      scopes: 'openid profile email',
      label: 'Company SSO',
      allowedEmails: [],
      allowedGroups: [],
      groupsClaim: 'groups',
      acceptStringEmailVerified: false,
    };
    expect((await c.req('/api/admin/auth/oidc', { method: 'PUT', json: { ...base, allowEveryone: false } })).status).toBe(400);
    expect((await c.req('/api/admin/auth/oidc', { method: 'PUT', json: { ...base, allowedEmails: ['Me@Example.com'], allowEveryone: false } })).status).toBe(
      200
    );
    const view = (await (await c.req('/api/admin/auth')).json()) as AuthSettingsView;
    expect(view.oidc.source).toBeNull();
    expect(view.oidc.pending).toMatchObject({ issuer: 'https://idp.example.com', allowedEmails: ['me@example.com'], clientSecretSet: true });
    expect((await c.me()).methods.oidc).toBeNull();
  });

  it('switches on Cloudflare Access only for a request that comes through Access', async () => {
    const input = { teamDomain: 'team', aud: 'the-aud' };
    expect((await c.req('/api/admin/auth/cfaccess', { method: 'PUT', json: input })).status).toBe(400);
    const token = await sign({ email: 'me@example.com' });
    const ok = await c.req('/api/admin/auth/cfaccess', { method: 'PUT', json: input, headers: { 'cf-access-jwt-assertion': token } });
    expect(ok.status).toBe(200);
    const fresh = new Client(app.url);
    const me = (await (await fresh.req('/auth/me', { headers: { 'cf-access-jwt-assertion': token } })).json()) as MeResponse;
    expect(me).toMatchObject({ authenticated: true, method: 'cfaccess', user: 'me@example.com' });
  });

  it('adds, edits and removes instances after a connection test; environment ones are read-only', async () => {
    const bad = await c.req('/api/admin/instances', { method: 'POST', json: { name: 'p2', url: fakeUrl, password: 'wrong', insecureTls: false } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/password incorrect/);
    const logoutsBefore = fakeLogouts;
    expect((await c.req('/api/admin/instances', { method: 'POST', json: { name: 'p2', url: `${fakeUrl}/`, password: 'pi-pw', insecureTls: false } })).status).toBe(200);
    // The connection test signs out again (Pi-hole allows few API sessions).
    expect(fakeLogouts).toBeGreaterThan(logoutsBefore);
    let list = (await (await c.req('/api/admin/instances')).json()) as InstanceView[];
    expect(list.map((i) => [i.name, i.source, i.url])).toEqual([
      ['envpi', 'env', fakeUrl],
      ['p2', 'app', fakeUrl],
    ]);
    // The new instance is part of the fleet right away.
    expect(((await (await c.req('/api/instances')).json()) as { name: string }[]).map((i) => i.name)).toEqual(['envpi', 'p2']);
    // Keeping the password: no password in the update.
    expect((await c.req('/api/admin/instances/p2', { method: 'PUT', json: { name: 'p2', url: fakeUrl, insecureTls: true } })).status).toBe(200);
    expect((await c.req('/api/admin/instances/p2', { method: 'PUT', json: { name: 'renamed', url: fakeUrl, insecureTls: true } })).status).toBe(400);
    expect((await c.req('/api/admin/instances/envpi', { method: 'DELETE' })).status).toBe(409);
    expect((await c.req('/api/admin/instances/p2', { method: 'DELETE' })).status).toBe(200);
    list = (await (await c.req('/api/admin/instances')).json()) as InstanceView[];
    expect(list.map((i) => i.name)).toEqual(['envpi']);
    // Session survived the rebuild.
    expect((await c.me()).authenticated).toBe(true);
  });

  it('never returns or logs secrets', async () => {
    await c.req('/api/admin/instances', { method: 'POST', json: { name: 'p3', url: fakeUrl, password: 'pi-pw', insecureTls: false } });
    const stored = JSON.parse(readFileSync(join(app.runtime.config.dataDir as string, 'app-settings.json'), 'utf8')) as {
      sessionSecret: string;
      auth: { local: { passwordHash: string } };
    };
    const bodies = [await (await c.req('/api/admin/auth')).text(), await (await c.req('/api/admin/instances')).text(), await (await c.req('/api/audit')).text()];
    for (const b of bodies) {
      for (const secret of [stored.sessionSecret, stored.auth.local.passwordHash, 'pi-pw', 'super-secret-client']) expect(b).not.toContain(secret);
    }
    // A malformed sign-in body is answered with 400, and its content isn't logged.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const res = await fetch(`${app.url}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"username":"admin","password":"leaky-password"',
      });
      expect(res.status).toBe(400);
      const logged = [...spy.mock.calls, ...warn.mock.calls].flat().map(String).join(' ');
      expect(logged).not.toContain('leaky-password');
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it('switches sign-in off by removing the stored methods in one step, and back on with a password', async () => {
    expect((await c.req('/api/admin/auth/nologin', { method: 'PUT', json: { enabled: true } })).status).toBe(200);
    const view = (await (await c.req('/api/admin/auth')).json()) as { local: { source: unknown }; noLogin: { source: unknown } };
    expect(view).toMatchObject({ local: { source: null }, noLogin: { source: 'app' } });
    expect(await new Client(app.url).me()).toMatchObject({ authenticated: true, method: 'none' });
    // Without sign-in there is one anonymous session; the page fetches its token again.
    expect(await c.me()).toMatchObject({ authenticated: true, method: 'none' });
    expect((await c.req('/api/admin/auth/local', { method: 'PUT', json: { username: 'admin', password: 'another password' } })).status).toBe(200);
    expect(await new Client(app.url).me()).toMatchObject({ authenticated: false });
  });
});
