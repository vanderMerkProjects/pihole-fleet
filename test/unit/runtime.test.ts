import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mergeSettings, SettingsFile } from '../../src/server/admin/settings.js';
import { loadConfig } from '../../src/server/config.js';
import { Runtime, StartupError } from '../../src/server/runtime.js';
import type { AuthSettingsView, BackupSettingsView, BackupsOverview, InstanceView, MeResponse, SyncOverview } from '../../src/shared/types.js';

const CODE = 'ABCD-EFGH-JKMN';

// A stand-in identity provider: openid-client itself is tested upstream (and
// refuses plain-http issuers). The authorization code is the email that signs
// in, so a test chooses who comes back from the provider. `claims` replaces
// the ID token's claims for the given code (e.g. an Entra-shaped token).
const idp = vi.hoisted(() => ({
  secrets: [] as (string | undefined)[],
  claims: null as ((code: string) => Record<string, unknown>) | null,
}));

vi.mock('openid-client', () => {
  let n = 0;
  const random = () => `r${String(++n)}`;
  return {
    discovery: async (issuer: URL, _clientId: string, secret?: string) => {
      idp.secrets.push(secret);
      return { issuer: issuer.href };
    },
    randomPKCECodeVerifier: random,
    randomState: random,
    randomNonce: random,
    calculatePKCECodeChallenge: async (v: string) => `c-${v}`,
    buildAuthorizationUrl: (config: { issuer: string }, p: Record<string, string>) => {
      const url = new URL('authorize', config.issuer);
      for (const [k, v] of Object.entries(p)) url.searchParams.set(k, v);
      return url;
    },
    authorizationCodeGrant: async (_c: unknown, callback: URL, checks: { expectedState: string }) => {
      if (callback.searchParams.get('state') !== checks.expectedState) throw new Error('state mismatch');
      const email = callback.searchParams.get('code') ?? '';
      const claims = idp.claims?.(email) ?? { sub: email, email, email_verified: true, groups: [] };
      return { access_token: 'at', claims: () => claims };
    },
    fetchUserInfo: async () => ({}),
  };
});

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
    expect(m.warnings.join(' ')).not.toMatch(/allowed emails/);
  });

  const storedOidc = {
    issuer: 'https://idp',
    clientId: 'c',
    clientSecret: 's',
    scopes: 'openid',
    label: 'SSO',
    allowedEmails: [] as string[],
    allowedGroups: [] as string[],
    groupsClaim: 'groups',
    acceptStringEmailVerified: false,
    allowlistClaim: 'email',
  };

  it('warns when SSO lets in every account of the identity provider', () => {
    const oidc = storedOidc;
    const env = loadConfig({ PORT: '0' });
    const stored = (o: typeof oidc) => ({ version: 1 as const, sessionSecret: 'x'.repeat(64), instances: [], auth: { oidc: o } });
    expect(mergeSettings(env, stored(oidc)).warnings.join(' ')).toMatch(/no allowed accounts \(matched on the "email" claim\) or groups/);
    expect(mergeSettings(env, stored({ ...oidc, allowlistClaim: 'oid' })).warnings.join(' ')).toMatch(/no allowed accounts \(matched on the "oid" claim\)/);
    expect(mergeSettings(env, stored({ ...oidc, allowedGroups: ['admins'] })).warnings).toEqual([]);
    expect(mergeSettings(env, stored({ ...oidc, allowlistClaim: 'oid', allowedEmails: ['x'] })).warnings).toEqual([]);
  });

  it('warns when an Entra ID allowlist is matched on the email, which Entra never verifies', () => {
    const env = loadConfig({ PORT: '0' });
    const entra = { ...storedOidc, issuer: 'https://login.microsoftonline.com/tenant-id/v2.0', allowedEmails: ['me@contoso.com'] };
    const stored = (o: typeof entra) => ({ version: 1 as const, sessionSecret: 'x'.repeat(64), instances: [], auth: { oidc: o } });
    expect(mergeSettings(env, stored(entra)).warnings.join(' ')).toMatch(/Microsoft Entra ID never marks emails verified/);
    expect(mergeSettings(env, stored({ ...entra, allowlistClaim: 'preferred_username' })).warnings).toEqual([]);
    expect(mergeSettings(env, stored({ ...entra, issuer: 'https://idp.example.com' })).warnings).toEqual([]);
    // In the environment too.
    const fromEnv = loadConfig({
      PORT: '0',
      OIDC_ISSUER: 'https://login.microsoftonline.us/tenant-id/v2.0',
      OIDC_CLIENT_ID: 'c',
      OIDC_CLIENT_SECRET: 's',
      OIDC_ALLOWED_EMAILS: 'me@contoso.com',
    });
    expect(mergeSettings(fromEnv, null).warnings.join(' ')).toMatch(/OIDC_ALLOWLIST_CLAIM/);
  });

  it('takes the allowlist claim with the rest of the SSO settings, from the environment or from the app', () => {
    const stored = { version: 1 as const, sessionSecret: 'x'.repeat(64), instances: [], auth: { oidc: { ...storedOidc, allowedEmails: ['me@example.com'] } } };
    const env = loadConfig({ PORT: '0', OIDC_ISSUER: 'https://env-idp', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's', OIDC_ALLOWLIST_CLAIM: 'oid', OIDC_ALLOWED_EMAILS: 'ID-1' });
    const fromEnv = mergeSettings(env, stored);
    expect(fromEnv.sources.oidc).toBe('env');
    expect(fromEnv.cfg.auth.oidc).toMatchObject({ issuer: 'https://env-idp', allowlistClaim: 'oid', allowedEmails: ['ID-1'] });
    // The variable alone sets up no SSO and leaves the stored settings as they are.
    const claimOnly = mergeSettings(loadConfig({ PORT: '0', OIDC_ALLOWLIST_CLAIM: 'oid' }), stored);
    expect(claimOnly.sources.oidc).toBe('app');
    expect(claimOnly.cfg.auth.oidc).toMatchObject({ issuer: 'https://idp', allowlistClaim: 'email', allowedEmails: ['me@example.com'] });
  });

  it('reads SSO settings saved before the claim could be chosen as matching the verified email', async () => {
    const dir = tempDir();
    const { allowlistClaim: _, ...old } = storedOidc;
    writeFileSync(join(dir, 'app-settings.json'), JSON.stringify({ version: 1, sessionSecret: 'x'.repeat(64), instances: [], auth: { oidc: old } }));
    expect((await new SettingsFile(dir).read())?.auth.oidc?.allowlistClaim).toBe('email');
    // A hand-edited claim is trimmed like the environment variable.
    writeFileSync(join(dir, 'app-settings.json'), JSON.stringify({ version: 1, sessionSecret: 'x'.repeat(64), instances: [], auth: { oidc: { ...old, allowlistClaim: ' oid ' } } }));
    expect((await new SettingsFile(dir).read())?.auth.oidc?.allowlistClaim).toBe('oid');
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

  it('switches SSO on after a successful test sign-in, and keeps it off otherwise', async () => {
    // Starts a test sign-in as the signed-in admin and comes back from the
    // provider as `email`; returns where the callback sends the browser.
    const testAs = async (email: string, between?: () => Promise<void>) => {
      const res = await c.req('/auth/oidc/test', { method: 'POST', json: {} });
      expect(res.status).toBe(200);
      const state = new URL(((await res.json()) as { url: string }).url).searchParams.get('state') ?? '';
      await between?.();
      const back = await c.req(`/auth/oidc/callback?code=${encodeURIComponent(email)}&state=${state}`);
      return back.headers.get('location');
    };
    const view = async () => (await (await c.req('/api/admin/auth')).json()) as AuthSettingsView;
    const pending = (await view()).oidc.pending;
    expect(pending).not.toBeNull();
    const input = { ...pending, clientSecret: undefined, allowEveryone: false } as Record<string, unknown>;
    delete input.clientSecretSet;

    expect(await testAs('stranger@example.com')).toBe('/signin?oidc=denied');
    expect(await testAs('me@example.com', async () => {
      expect((await c.req('/api/admin/auth/oidc', { method: 'PUT', json: { ...input, label: 'Changed' } })).status).toBe(200);
    })).toBe('/signin?oidc=changed');
    expect((await c.me()).methods.oidc).toBeNull();

    // Someone already signed in with a password stays signed in.
    const other = new Client(app.url);
    expect((await other.login('admin', 'new password')).status).toBe(200);
    expect(await testAs('me@example.com')).toBe('/signin?oidc=ok');
    const after = await view();
    expect(after.oidc).toMatchObject({ source: 'app', pending: null, settings: { label: 'Changed', clientSecretSet: true } });
    expect((await c.me()).methods.oidc).toEqual({ label: 'Changed' });
    expect((await other.me()).authenticated).toBe(true);

    // A real SSO sign-in now works, and only for allowed accounts.
    const ssoLogin = async (email: string) => {
      const user = new Client(app.url);
      const start = await user.req('/auth/oidc/login');
      const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
      const back = await user.req(`/auth/oidc/callback?code=${encodeURIComponent(email)}&state=${state}`);
      return { user, location: back.headers.get('location') };
    };
    expect((await ssoLogin('stranger@example.com')).location).toBe('/login?error=denied');
    const { user: ssoUser, location } = await ssoLogin('me@example.com');
    expect(location).toBe('/');
    expect(await ssoUser.me()).toMatchObject({ authenticated: true, method: 'oidc', user: 'me@example.com' });

    // A new SSO configuration signs out the SSO sessions of the old one.
    // Editing it again without a secret keeps the new (waiting) secret, not the active one.
    const edited = { ...input, label: 'Changed', allowedEmails: ['me@example.com', 'you@example.com'] };
    expect((await c.req('/api/admin/auth/oidc', { method: 'PUT', json: { ...edited, clientSecret: 'second-secret' } })).status).toBe(200);
    expect((await c.req('/api/admin/auth/oidc', { method: 'PUT', json: edited })).status).toBe(200);
    idp.secrets.length = 0;
    expect(await testAs('you@example.com')).toBe('/signin?oidc=ok');
    expect(idp.secrets).toEqual(['second-secret', 'second-secret']);
    expect((await ssoUser.me()).authenticated).toBe(false);
  });

  it('signs out other password sessions on a password change, and sessions of removed methods for good', async () => {
    const other = new Client(app.url);
    expect((await other.login('admin', 'new password')).status).toBe(200);
    const ok = await c.req('/api/admin/auth/local', {
      method: 'PUT',
      json: { username: 'admin', password: 'third password', currentPassword: 'new password' },
    });
    expect(ok.status).toBe(200);
    expect((await c.me()).authenticated).toBe(true);
    expect((await other.me()).authenticated).toBe(false);

    // An SSO session ends with SSO and doesn't come back when SSO is set up again.
    const sso = new Client(app.url);
    const start = await sso.req('/auth/oidc/login');
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    await sso.req(`/auth/oidc/callback?code=me%40example.com&state=${state}`);
    expect((await sso.me()).authenticated).toBe(true);
    const settings = (await (await c.req('/api/admin/auth')).json()) as AuthSettingsView;
    expect((await c.req('/api/admin/auth/oidc', { method: 'DELETE' })).status).toBe(200);
    expect((await sso.me()).authenticated).toBe(false);
    const again = { ...settings.oidc.settings, allowEveryone: false } as Record<string, unknown>;
    delete again.clientSecretSet;
    // Without a stored secret any more, the secret has to be given again.
    expect((await c.req('/api/admin/auth/oidc', { method: 'PUT', json: { ...again, clientSecret: 'super-secret-client' } })).status).toBe(200);
    const res = await c.req('/auth/oidc/test', { method: 'POST', json: {} });
    const s2 = new URL(((await res.json()) as { url: string }).url).searchParams.get('state') ?? '';
    expect((await c.req(`/auth/oidc/callback?code=me%40example.com&state=${s2}`)).headers.get('location')).toBe('/signin?oidc=ok');
    expect((await sso.me()).authenticated).toBe(false);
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

  it('adds a name only once when two adds race, and the replaced fleet takes no queued work', async () => {
    const oldFleet = app.runtime.app?.fleet;
    const add = () => c.req('/api/admin/instances', { method: 'POST', json: { name: 'twin', url: fakeUrl, password: 'pi-pw', insecureTls: false } });
    const statuses = (await Promise.all([add(), add()])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    const list = (await (await c.req('/api/admin/instances')).json()) as InstanceView[];
    expect(list.filter((i) => i.name === 'twin')).toHaveLength(1);
    await expect(oldFleet?.exclusive(async () => 'ran')).rejects.toThrow(/settings were changed/);
    expect((await c.req('/api/admin/instances/twin', { method: 'DELETE' })).status).toBe(200);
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

describe('SSO allowlist claim', () => {
  let app: Awaited<ReturnType<typeof start>>;
  let c: Client;
  const OIDS = new Map([
    ['Me@Contoso.com', '0f1e2d3c-abcd-4000-8000-000000000001'],
    ['Other@Contoso.com', '0f1e2d3c-abcd-4000-8000-000000000002'],
  ]);
  const base = {
    issuer: 'https://login.microsoftonline.com/tenant-id/v2.0',
    clientId: 'fleet',
    clientSecret: 'entra-secret',
    scopes: 'openid profile email',
    label: 'Microsoft',
    allowedGroups: [],
    groupsClaim: 'groups',
    acceptStringEmailVerified: false,
    allowEveryone: false,
  };
  const save = async (allowlistClaim: string, allowedEmails: string[]) =>
    (await c.req('/api/admin/auth/oidc', { method: 'PUT', json: { ...base, allowlistClaim, allowedEmails } })).status;
  // Test sign-in as the Entra account `upn`; returns where the callback sends the browser.
  const testAs = async (upn: string, between?: () => Promise<void>) => {
    const res = await c.req('/auth/oidc/test', { method: 'POST', json: {} });
    expect(res.status).toBe(200);
    const state = new URL(((await res.json()) as { url: string }).url).searchParams.get('state') ?? '';
    await between?.();
    return (await c.req(`/auth/oidc/callback?code=${encodeURIComponent(upn)}&state=${state}`)).headers.get('location');
  };
  const view = async () => (await (await c.req('/api/admin/auth')).json()) as AuthSettingsView;

  beforeAll(async () => {
    // Entra ID tokens: no email_verified, a UPN and an immutable object ID.
    idp.claims = (upn) => ({ sub: `pairwise-${upn}`, oid: OIDS.get(upn) ?? 'unknown', preferred_username: upn, email: upn, groups: [] });
    app = await start({ DATA_DIR: tempDir(), PIHOLE_INSTANCES: `envpi|${fakeUrl}|pi-pw` });
    c = new Client(app.url);
    await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'password', username: 'admin', password: 'correct horse' } });
    await c.login();
  });
  afterAll(async () => {
    idp.claims = null;
    await app.close();
  });

  it('denies an Entra account matched on the unverified email, and a claim change needs a new test', async () => {
    expect(await save('email', ['me@contoso.com'])).toBe(200);
    expect((await view()).oidc.pending).toMatchObject({ allowlistClaim: 'email' });
    expect(await testAs('Me@Contoso.com')).toBe('/signin?oidc=denied');
    // Changing only the claim during a test sign-in invalidates that test.
    expect(await testAs('Me@Contoso.com', async () => {
      expect(await save('preferred_username', ['me@contoso.com'])).toBe(200);
    })).toBe('/signin?oidc=changed');
    expect((await c.me()).methods.oidc).toBeNull();
  });

  it('switches SSO on for an account matched on preferred_username, ignoring case', async () => {
    expect(await save('preferred_username', ['ME@contoso.COM'])).toBe(200);
    expect((await view()).oidc.pending).toMatchObject({ allowlistClaim: 'preferred_username', allowedEmails: ['me@contoso.com'] });
    expect(await testAs('Other@Contoso.com')).toBe('/signin?oidc=denied');
    expect(await testAs('Me@Contoso.com')).toBe('/signin?oidc=ok');
    expect((await view()).oidc).toMatchObject({ source: 'app', pending: null, settings: { allowlistClaim: 'preferred_username' } });
    // A real sign-in: allowed account only, named by its username (its email is unverified).
    const user = new Client(app.url);
    const login = async (upn: string) => {
      const start = await user.req('/auth/oidc/login');
      const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
      return (await user.req(`/auth/oidc/callback?code=${encodeURIComponent(upn)}&state=${state}`)).headers.get('location');
    };
    expect(await login('Other@Contoso.com')).toBe('/login?error=denied');
    expect(await login('Me@Contoso.com')).toBe('/');
    expect(await user.me()).toMatchObject({ authenticated: true, method: 'oidc', user: 'Me@Contoso.com' });
  });

  it('matches the object ID exactly', async () => {
    const oid = OIDS.get('Me@Contoso.com') ?? '';
    // An object ID in other case is a different value, kept as entered.
    expect(await save('oid', [oid.toUpperCase()])).toBe(200);
    expect((await view()).oidc.pending).toMatchObject({ allowlistClaim: 'oid', allowedEmails: [oid.toUpperCase()] });
    expect(await testAs('Me@Contoso.com')).toBe('/signin?oidc=denied');
    expect(await save('oid', [oid])).toBe(200);
    expect(await testAs('Other@Contoso.com')).toBe('/signin?oidc=denied');
    expect(await testAs('Me@Contoso.com')).toBe('/signin?oidc=ok');
    // The activity log names the user with the object ID that was checked.
    const audit = await (await c.req('/api/audit')).text();
    expect(audit).toContain(`Me@Contoso.com (${oid})`);
    const stored = JSON.parse(readFileSync(join(app.runtime.config.dataDir as string, 'app-settings.json'), 'utf8')) as {
      auth: { oidc: { allowlistClaim: string; allowedEmails: string[] } };
    };
    expect(stored.auth.oidc).toMatchObject({ allowlistClaim: 'oid', allowedEmails: [oid] });
  });

  it('does not switch on tested settings that were replaced while waiting to be written', async () => {
    expect(await save('preferred_username', ['me@contoso.com'])).toBe(200);
    const res = await c.req('/auth/oidc/test', { method: 'POST', json: {} });
    const state = new URL(((await res.json()) as { url: string }).url).searchParams.get('state') ?? '';
    // Hold the settings queue with another change, then let the test reach it.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const write = SettingsFile.prototype.write;
    const writeSpy = vi.spyOn(SettingsFile.prototype, 'write').mockImplementationOnce(async function (this: SettingsFile, v) {
      await gate;
      return write.call(this, v);
    });
    const rt = app.runtime as unknown as { changeAuth: (...a: unknown[]) => Promise<void> };
    let promoting!: () => void;
    const promoteQueued = new Promise<void>((r) => { promoting = r; });
    const changeAuth = rt.changeAuth.bind(rt);
    const changeSpy = vi.spyOn(rt, 'changeAuth').mockImplementation((...args: unknown[]) => {
      if (args[2] === 'signin.oidc') promoting();
      return changeAuth(...args);
    });
    try {
      const busy = c.req('/api/admin/auth/local', { method: 'PUT', json: { username: 'admin' } });
      const callback = c.req(`/auth/oidc/callback?code=${encodeURIComponent('Me@Contoso.com')}&state=${state}`);
      await promoteQueued;
      expect(await save('upn', ['me@contoso.com'])).toBe(200);
      release();
      expect((await busy).status).toBe(200);
      expect((await callback).headers.get('location')).toBe('/signin?oidc=changed');
    } finally {
      release();
      writeSpy.mockRestore();
      changeSpy.mockRestore();
    }
    // The tested settings were not switched on; the newer ones still wait for their test.
    const after = (await view()).oidc;
    expect(after.settings?.allowlistClaim).not.toBe('preferred_username');
    expect(after.pending).toMatchObject({ allowlistClaim: 'upn' });
  });
});

describe('stored backup settings', () => {
  const base = (env: Record<string, string> = {}) => loadConfig({ PORT: '0', AUTH_DISABLED: 'true', DATA_DIR: '/data', ...env });
  const stored = (backups: unknown) => ({ ...emptyStored(), backups }) as never;

  it('keeps the built-in DATA_DIR destination when the app adds one, so its backups stay listed', () => {
    const m = mergeSettings(base(), stored({ destinations: [{ id: 'nas', type: 'local', path: '/mnt/nas' }] }));
    expect(m.cfg.backups.destinations.map((d) => d.id)).toEqual(['local', 'nas']);
    expect([...m.cfg.backups.sources.destinations]).toEqual([
      ['local', 'default'],
      ['nas', 'app'],
    ]);
  });

  it('turns the built-in destination off only when told to', () => {
    const m = mergeSettings(base(), stored({ destinations: [], builtIn: false }));
    expect(m.cfg.backups.destinations).toEqual([]);
  });

  it('lets the environment win per destination id and per setting, with a warning', () => {
    const m = mergeSettings(
      base({ BACKUP_DIR: '/env-backups', BACKUP_KEEP_LAST: '7', BACKUP_SCHEDULE: '0 3 * * *' }),
      stored({
        destinations: [{ id: 'local', type: 'local', path: '/elsewhere' }],
        schedule: { type: 'interval', minutes: 60 },
        retention: { keepLast: 99, keepPreSync: 3 },
      })
    );
    const b = m.cfg.backups;
    expect(b.destinations).toEqual([{ id: 'local', type: 'local', path: '/env-backups' }]);
    expect(b.schedule).toMatchObject({ type: 'cron', expression: '0 3 * * *' });
    expect(b.retention).toEqual({ keepLast: 7, keepPreSync: 3 });
    expect(b.sources.retention).toEqual({ keepLast: 'env', keepDays: 'default', keepPreSync: 'app' });
    expect(m.backupWarnings).toHaveLength(3);
    expect(m.warnings).toEqual(expect.arrayContaining(m.backupWarnings));
  });

  it('turns automatic backups off for a stored schedule that no longer works, without refusing to start', () => {
    const m = mergeSettings(base(), stored({ schedule: { type: 'cron', expression: '0 3 * * *', timezone: 'Mars/Olympus' } }));
    expect(m.cfg.backups.schedule).toEqual({ type: 'manual' });
    expect(m.backupWarnings.join(' ')).toMatch(/automatic backups are off/);
    // A schedule from the environment still runs.
    const withEnv = mergeSettings(
      base({ BACKUP_SCHEDULE: '0 4 * * *' }),
      stored({ schedule: { type: 'cron', expression: '0 3 * * *', timezone: 'Mars/Olympus' } })
    );
    expect(withEnv.cfg.backups.schedule).toMatchObject({ type: 'cron', expression: '0 4 * * *' });
    expect(withEnv.backupWarnings).toHaveLength(1);
    expect(withEnv.backupWarnings[0]).toMatch(/environment or config file is used/);
  });

  it('reads settings saved before backups could be set up in the app', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'app-settings.json'), JSON.stringify(emptyStored()));
    expect((await new SettingsFile(dir).read())?.backups).toBeUndefined();
  });
});

function emptyStored() {
  return { version: 1, sessionSecret: 's'.repeat(64), auth: { noLogin: true }, instances: [] };
}

describe('Backup settings page', () => {
  let app: Awaited<ReturnType<typeof start>>;
  let c: Client;
  let dav: { server: Server; url: string };
  let other: { server: Server; url: string };
  let s3: { server: Server; url: string };
  const s3Seen: { method: string; path: string; auth: string }[] = [];
  const davAuth = `Basic ${Buffer.from('me:dav-secret').toString('base64')}`;
  const seen: { origin: string; method: string; path: string; auth: string | undefined }[] = [];
  const marker = /\/\.pihole-fleet-write-test-[0-9a-f]{12}$/;

  // Reads the request body, then answers.
  const withBody =
    (handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, body: Buffer) => void) =>
    (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        handler(req, res, Buffer.concat(chunks));
      });
    };

  // A WebDAV server that wants me:dav-secret and keeps what is put there.
  const davHandler = (origin: string) => {
    const files = new Map<string, Buffer>();
    return withBody((req, res, body) => {
    seen.push({ origin, method: req.method ?? '', path: req.url ?? '', auth: req.headers.authorization });
    if (req.headers.authorization !== davAuth) {
      res.writeHead(401, { 'content-type': 'text/plain' }).end(`denied for ${req.headers.authorization ?? 'nobody'}`);
      return;
    }
    if (req.url?.includes('/long')) {
      // The echoed token straddles the 300-character cut of error messages.
      res.writeHead(500, { 'content-type': 'text/plain' }).end(`${'y'.repeat(290)}${req.headers.authorization ?? ''}`);
      return;
    }
    if (req.url?.includes('/broken')) {
      res.writeHead(500, { 'content-type': 'text/plain' }).end(`failed for ${req.headers.authorization ?? 'nobody'}`);
      return;
    }
    if (req.method === 'PROPFIND' && req.url?.endsWith('/partial/x/')) {
      res.writeHead(500).end();
      return;
    }
    if (req.method === 'PROPFIND' && req.url?.endsWith('/partial/')) {
      res
        .writeHead(207, { 'content-type': 'application/xml' })
        .end(
          '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/partial/x/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>'
        );
      return;
    }
    if (req.method === 'PROPFIND') {
      res.writeHead(207, { 'content-type': 'application/xml' }).end('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>');
      return;
    }
    const path = req.url ?? '';
    if (req.method === 'PUT') files.set(path, body);
    if (req.method === 'DELETE') files.delete(path);
    if (req.method === 'GET') {
      const file = files.get(path);
      if (file) res.writeHead(200).end(file);
      else res.writeHead(404).end();
      return;
    }
    res.writeHead(req.method === 'DELETE' ? 204 : 201).end();
    });
  };

  const view = async () => (await (await c.req('/api/admin/backups')).json()) as BackupSettingsView;
  const error = async (res: Response) => ((await res.json()) as { error: string }).error;

  beforeAll(async () => {
    dav = await listen(davHandler('dav'));
    other = await listen(davHandler('other'));
    // An S3-compatible store (path-style), accepting any signature. Objects
    // in bucket "writeonly" can be written but not read.
    const objects = new Map<string, Buffer>();
    s3 = await listen(
      withBody((req, res, body) => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        s3Seen.push({ method: req.method ?? '', path, auth: req.headers.authorization ?? '' });
        if (req.method === 'GET' && path.endsWith('/')) {
          res.writeHead(200, { 'content-type': 'application/xml' }).end('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>');
          return;
        }
        if (req.method === 'GET') {
          const object = path.startsWith('/writeonly/') ? undefined : objects.get(path);
          if (object) res.writeHead(200).end(object);
          else res.writeHead(403, { 'content-type': 'application/xml' }).end('<Error><Code>AccessDenied</Code></Error>');
          return;
        }
        if (req.method === 'PUT') objects.set(path, body);
        if (req.method === 'DELETE') objects.delete(path);
        res.writeHead(req.method === 'DELETE' ? 204 : 200).end();
      })
    );
    app = await start({ DATA_DIR: tempDir(), PIHOLE_INSTANCES: `envpi|${fakeUrl}|pi-pw`, BACKUP_KEEP_LAST: '7' });
    c = new Client(app.url);
    await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'password', username: 'admin', password: 'correct horse' } });
    await c.login();
  });
  afterAll(async () => {
    await app.close();
    dav.server.close();
    other.server.close();
    s3.server.close();
  });

  it('shows where each setting comes from', async () => {
    const v = await view();
    expect(v.destinations).toEqual([
      { id: 'local', type: 'local', source: 'default', target: expect.stringMatching(/backups$/), fields: null },
    ]);
    expect(v.retention).toEqual({
      keepLast: { source: 'env', value: 7 },
      keepDays: { source: 'default', value: null },
      keepPreSync: { source: 'default', value: 10 },
    });
    expect(v.schedule).toEqual({ source: 'default', value: { type: 'manual' } });
  });

  it('adds an existing folder only after writing to it, and leaves no test file behind', async () => {
    const folder = tempDir();
    const add = (json: unknown) => c.req('/api/admin/backups/destinations', { method: 'POST', json });
    expect((await add({ id: 'nas', type: 'local', path: 'relative/dir' })).status).toBe(400);
    // A folder that isn't there (a typo, or a share not mounted) is refused, not created.
    const missing = await add({ id: 'nas', type: 'local', path: join(folder, 'not-mounted') });
    expect(missing.status).toBe(400);
    expect(await error(missing)).toMatch(/not a folder/);
    expect(readdirSync(folder)).toEqual([]);
    expect((await add({ id: 'local', type: 'local', path: folder })).status).toBe(409);
    expect((await add({ id: 'nas', type: 'local', path: folder })).status).toBe(200);
    expect(readdirSync(folder)).toEqual([]);
    const v = await view();
    expect(v.destinations.map((d) => [d.id, d.source])).toEqual([
      ['local', 'default'],
      ['nas', 'app'],
    ]);
    // Part of the running backups right away.
    const overview = (await (await c.req('/api/backups')).json()) as BackupsOverview;
    expect(overview.destinations.map((d) => d.id)).toEqual(['local', 'nas']);
    expect((await c.req('/api/admin/backups/destinations/local', { method: 'DELETE' })).status).toBe(409);
  });

  it('tests WebDAV credentials, keeps them on edits to the same server only, and never shows them', async () => {
    const add = (json: unknown) => c.req('/api/admin/backups/destinations', { method: 'POST', json });
    const input = { id: 'cloud', type: 'webdav', url: `${dav.url}/pihole`, username: 'me', insecureTls: false };
    const withUserinfo = await add({ ...input, url: dav.url.replace('http://', 'http://me:dav-secret@') });
    expect(withUserinfo.status).toBe(400);
    // A password is only sent with a username.
    const noUser = await add({ ...input, username: '', password: 'dav-secret' });
    expect(noUser.status).toBe(400);
    expect(await error(noUser)).toMatch(/username/);
    const wrong = await add({ ...input, password: 'not-it' });
    expect(wrong.status).toBe(400);
    const wrongError = await error(wrong);
    expect(wrongError).toMatch(/HTTP 401/);
    expect(wrongError).not.toContain('not-it');
    expect(wrongError).not.toContain(Buffer.from('me:not-it').toString('base64'));
    expect((await add({ ...input, password: 'dav-secret' })).status).toBe(200);
    const put = seen.filter((s) => s.method === 'PUT' && marker.test(s.path)).at(-1)?.path;
    expect(put).toBeDefined();
    expect(seen.some((s) => s.method === 'GET' && s.path === put)).toBe(true);
    expect(seen.some((s) => s.method === 'DELETE' && s.path === put)).toBe(true);

    const cloud = (await view()).destinations.find((d) => d.id === 'cloud');
    expect(cloud?.fields).toEqual({ type: 'webdav', url: `${dav.url}/pihole`, username: 'me', passwordSet: true, insecureTls: false });

    // No password in the edit: the stored one is used.
    const edit = (json: unknown) => c.req('/api/admin/backups/destinations/cloud', { method: 'PUT', json });
    expect((await edit({ ...input, url: `${dav.url}/other-folder` })).status).toBe(200);
    // A failing test with the stored password never shows it, not even as the Basic token the server echoes.
    const failed = await edit({ ...input, url: `${dav.url}/broken` });
    expect(failed.status).toBe(400);
    const failedError = await error(failed);
    expect(failedError).toMatch(/HTTP 500/);
    expect(failedError).not.toContain(davAuth.slice('Basic '.length));
    expect(failedError).not.toContain('dav-secret');
    const cut = await edit({ ...input, url: `${dav.url}/long` });
    expect(cut.status).toBe(400);
    expect(await error(cut)).not.toContain('Basic bWU6');
    // A share where a folder can't be listed would hide its backups.
    const partial = await edit({ ...input, url: `${dav.url}/partial` });
    expect(partial.status).toBe(400);
    expect(await error(partial)).toMatch(/failed for one of its folders/);
    // Another server never gets the stored password.
    seen.length = 0;
    expect((await edit({ ...input, url: `${other.url}/pihole` })).status).toBe(400);
    const toOther = seen.filter((s) => s.origin === 'other');
    expect(toOther.length).toBeGreaterThan(0);
    expect(toOther.every((s) => s.auth !== davAuth)).toBe(true);
    expect((await edit({ ...input, id: 'renamed' })).status).toBe(400);

    const bodies = [await (await c.req('/api/admin/backups')).text(), await (await c.req('/api/backups')).text(), await (await c.req('/api/audit')).text()];
    for (const b of bodies) expect(b).not.toContain('dav-secret');
  });

  it('saves schedule, instances and retention, except what the environment sets', async () => {
    const save = (json: unknown) => c.req('/api/admin/backups/settings', { method: 'PUT', json });
    expect((await save({ retention: { keepLast: 3 } })).status).toBe(409);
    expect((await save({ schedule: { type: 'cron', expression: '0 3 * * *', timezone: 'Mars/Olympus' } })).status).toBe(400);
    expect((await save({ instances: ['nope'] })).status).toBe(400);
    expect(
      (await save({ schedule: { type: 'cron', expression: '0 3 * * *' }, instances: ['envpi'], retention: { keepDays: 14, keepPreSync: 4 } })).status
    ).toBe(200);
    let v = await view();
    expect(v.schedule).toEqual({ source: 'app', value: { type: 'cron', expression: '0 3 * * *' } });
    expect(v.instances).toEqual({ source: 'app', value: ['envpi'], effective: ['envpi'] });
    expect(v.retention.keepDays).toEqual({ source: 'app', value: 14 });
    const overview = (await (await c.req('/api/backups')).json()) as BackupsOverview;
    expect(overview.nextRun).not.toBeNull();
    expect(overview.retention).toEqual({ keepLast: 7, keepDays: 14, keepPreSync: 4 });
    // null removes the age limit; an empty selection means all instances.
    expect((await save({ instances: [], retention: { keepDays: null } })).status).toBe(200);
    v = await view();
    expect(v.retention.keepDays).toEqual({ source: 'default', value: null });
    expect(v.instances).toEqual({ source: 'default', value: [], effective: ['envpi'] });
  });

  it('tests and stores S3 credentials, keeps them on edits, and never shows them', async () => {
    const input = {
      id: 'offsite',
      type: 's3',
      endpoint: s3.url,
      region: 'eu-central-1',
      bucket: 'bkt',
      prefix: '/pf/',
      forcePathStyle: true,
      insecureTls: false,
    };
    const add = (json: unknown) => c.req('/api/admin/backups/destinations', { method: 'POST', json });
    expect((await add(input)).status).toBe(400); // no credentials
    const withUserinfo = await add({ ...input, endpoint: s3.url.replace('http://', 'http://AKIDTEST:s3-secret-value@'), accessKeyId: 'a', secretAccessKey: 'b' });
    expect(withUserinfo.status).toBe(400);
    expect(await error(withUserinfo)).not.toContain('s3-secret-value');
    expect((await add({ ...input, accessKeyId: 'AKIDTEST', secretAccessKey: 's3-secret-value' })).status).toBe(200);
    const probe = s3Seen.at(0)?.path ?? '';
    expect(probe).toMatch(/^\/bkt\/pf\/\.pihole-fleet-write-test-[0-9a-f]{12}$/);
    expect(s3Seen.map((r) => [r.method, r.path])).toEqual([
      ['PUT', probe],
      ['GET', probe],
      ['GET', '/bkt/'],
      ['DELETE', probe],
    ]);
    expect(s3Seen.every((r) => r.auth.includes('Credential=AKIDTEST/'))).toBe(true);
    const offsite = (await view()).destinations.find((d) => d.id === 'offsite');
    expect(offsite?.fields).toEqual({
      type: 's3',
      endpoint: s3.url,
      region: 'eu-central-1',
      bucket: 'bkt',
      prefix: 'pf',
      forcePathStyle: true,
      insecureTls: false,
      accessKeyIdSet: true,
      secretAccessKeySet: true,
    });
    // Secrets left out are kept.
    s3Seen.length = 0;
    expect((await c.req('/api/admin/backups/destinations/offsite', { method: 'PUT', json: { ...input, prefix: 'home' } })).status).toBe(200);
    expect(s3Seen[0]?.path).toMatch(/^\/bkt\/home\/\.pihole-fleet-write-test-/);
    expect(s3Seen.every((r) => r.auth.includes('Credential=AKIDTEST/'))).toBe(true);
    // Another store never gets the stored keys: they must be entered again.
    s3Seen.length = 0;
    const moved = await c.req('/api/admin/backups/destinations/offsite', { method: 'PUT', json: { ...input, endpoint: other.url } });
    expect(moved.status).toBe(400);
    expect(await error(moved)).toMatch(/access key/);
    expect(seen.some((s) => s.origin === 'other' && (s.auth ?? '').includes('AKIDTEST'))).toBe(false);
    // A store that takes the test file but won't give it back is no place for backups.
    const writeOnly = await c.req('/api/admin/backups/destinations/offsite', { method: 'PUT', json: { ...input, bucket: 'writeonly' } });
    expect(writeOnly.status).toBe(400);
    expect(await error(writeOnly)).toMatch(/Download from offsite.*403/);
    expect(s3Seen.some((r) => r.method === 'DELETE' && r.path.startsWith('/writeonly/'))).toBe(true);
    const bodies = [await (await c.req('/api/admin/backups')).text(), await (await c.req('/api/backups')).text(), await (await c.req('/api/audit')).text()];
    for (const b of bodies) {
      expect(b).not.toContain('s3-secret-value');
      expect(b).not.toContain('AKIDTEST');
    }
    expect((await c.req('/api/admin/backups/destinations/offsite', { method: 'DELETE' })).status).toBe(200);
  });

  it('turns the built-in destination off and on again', async () => {
    const set = (enabled: boolean) => c.req('/api/admin/backups/builtin', { method: 'PUT', json: { enabled } });
    expect((await set(false)).status).toBe(200);
    let v = await view();
    expect(v.builtIn).toEqual({ available: true, enabled: false });
    expect(v.destinations.map((d) => d.id)).not.toContain('local');
    expect((await set(true)).status).toBe(200);
    v = await view();
    expect(v.builtIn).toEqual({ available: true, enabled: true });
    expect(v.destinations[0]).toMatchObject({ id: 'local', source: 'default' });
  });

  it('starts no backup while new settings are being stored', async () => {
    const write = SettingsFile.prototype.write;
    let during: Response | undefined;
    const spy = vi.spyOn(SettingsFile.prototype, 'write').mockImplementationOnce(async function (this: SettingsFile, v) {
      during = await c.req('/api/backups/run', { method: 'POST', json: { destinations: ['local'] } });
      return write.call(this, v);
    });
    try {
      expect((await c.req('/api/admin/backups/settings', { method: 'PUT', json: { retention: { keepPreSync: 5 } } })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(during?.status).toBe(400);
    expect(during && (await error(during))).toMatch(/being changed/);
  });

  it('removes a destination only when no sync job backs up to it, and keeps its backups', async () => {
    const job = await c.req('/api/sync/jobs', {
      method: 'POST',
      json: { name: 'nightly', mode: 'two-way', schedule: { type: 'manual' }, backup: { beforeRun: 'always', destinations: ['nas'] } },
    });
    expect(job.status).toBeLessThan(300);
    const refused = await c.req('/api/admin/backups/destinations/nas', { method: 'DELETE' });
    expect(refused.status).toBe(409);
    expect(await error(refused)).toMatch(/nightly/);
    expect((await c.req('/api/admin/backups/destinations/cloud', { method: 'DELETE' })).status).toBe(200);
    expect((await view()).destinations.map((d) => d.id)).toEqual(['local', 'nas']);
  });

  it('keeps the last destination while a sync job must back up to all of them first', async () => {
    const jobs = async () => ((await (await c.req('/api/sync')).json()) as SyncOverview).jobs;
    const removeJob = async (name: string) => {
      const job = (await jobs()).find((j) => j.name === name);
      expect((await c.req(`/api/sync/jobs/${job?.id ?? ''}/delete`, { method: 'POST' })).status).toBe(200);
    };
    const created = await c.req('/api/sync/jobs', {
      method: 'POST',
      json: { name: 'everywhere', mode: 'two-way', schedule: { type: 'manual' }, backup: { beforeRun: 'always', destinations: [] } },
    });
    expect(created.status).toBe(201);
    await removeJob('nightly');
    const setBuiltIn = (enabled: boolean) => c.req('/api/admin/backups/builtin', { method: 'PUT', json: { enabled } });
    // Each alone would leave one destination; both at once would leave none.
    const [removed, turnedOff] = await Promise.all([c.req('/api/admin/backups/destinations/nas', { method: 'DELETE' }), setBuiltIn(false)]);
    expect([removed.status, turnedOff.status].sort()).toEqual([200, 409]);
    expect(await error(removed.status === 409 ? removed : turnedOff)).toMatch(/everywhere/);
    expect((await view()).destinations).toHaveLength(1);
    await removeJob('everywhere');
    if (turnedOff.status === 409) expect((await setBuiltIn(false)).status).toBe(200);
    expect((await setBuiltIn(true)).status).toBe(200);
    expect((await view()).destinations.map((d) => d.id)).toContain('local');
  });
});
