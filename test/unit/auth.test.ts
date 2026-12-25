import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { hash } from '@node-rs/argon2';
import express from 'express';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { loadConfig } from '../../src/server/config.js';

// Minimal fake Pi-hole: auth + blocking endpoints.
let fake: Server;
let fakeUrl = '';
const blockingCalls: unknown[] = [];

function listen(app: express.Express): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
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
    res.status(204).end();
  });
  app.get('/api/dns/blocking', (req, res) => {
    if (req.get('x-ftl-sid') !== 'sid-1') {
      res.status(401).json({ error: { key: 'unauthorized', message: 'Unauthorized' } });
      return;
    }
    res.json({ blocking: 'enabled', timer: null });
  });
  app.post('/api/dns/blocking', (req, res) => {
    blockingCalls.push(req.body);
    res.json({ blocking: req.body.blocking ? 'enabled' : 'disabled', timer: req.body.timer });
  });
  ({ server: fake, url: fakeUrl } = await listen(app));
});

afterAll(() => {
  fake.close();
});

class Client {
  cookies = new Map<string, string>();
  constructor(readonly base: string) {}
  async req(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = await fetch(this.base + path, { ...init, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const [k, ...v] = (pair ?? '').split('=');
      if (k) this.cookies.set(k, v.join('='));
    }
    return res;
  }
  post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return this.req(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  }
}

async function startApp(env: Record<string, string>, opts = {}) {
  const cfg = loadConfig({ PIHOLE_INSTANCES: `one|${fakeUrl}|pi-pw`, ...env });
  const { app } = createApp(cfg, opts);
  return listen(app);
}

describe('sign-in settings changes', () => {
  it('creates no session for a password check that finishes after the settings changed', async () => {
    const cfg = loadConfig({ PIHOLE_INSTANCES: `one|${fakeUrl}|pi-pw`, ADMIN_PASSWORD_HASH: await hash('correct horse'), SESSION_SECRET: 'x'.repeat(40) });
    const built = createApp(cfg);
    const { server, url } = await listen(built.app);
    try {
      const local = built.auth().local;
      if (!local) throw new Error('local login expected');
      const check = local.check.bind(local);
      let entered!: () => void;
      let release!: () => void;
      const inCheck = new Promise<void>((r) => { entered = r; });
      const gate = new Promise<void>((r) => { release = r; });
      vi.spyOn(local, 'check').mockImplementation(async (...args: Parameters<typeof local.check>) => {
        entered();
        await gate;
        return check(...args);
      });
      const login = new Client(url).post('/auth/login', { username: 'admin', password: 'correct horse' });
      await inCheck;
      built.replaceAuth(cfg);
      release();
      const res = await login;
      expect(res.status).toBe(409);
      expect(res.headers.getSetCookie().some((c) => c.startsWith('pf_session=') && !c.startsWith('pf_session=;'))).toBe(false);
      // The new configuration signs in normally.
      expect((await new Client(url).post('/auth/login', { username: 'admin', password: 'correct horse' })).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe('local login', () => {
  let server: Server;
  let url = '';
  beforeAll(async () => {
    ({ server, url } = await startApp({
      ADMIN_PASSWORD_HASH: await hash('correct horse'),
      SESSION_SECRET: 'x'.repeat(40),
    }));
  });
  afterAll(() => {
    server.close();
  });

  it('rejects API calls without a session', async () => {
    const res = await fetch(`${url}/api/instances`);
    expect(res.status).toBe(401);
  });

  it('rejects a wrong password', async () => {
    const c = new Client(url);
    const res = await c.post('/auth/login', { username: 'admin', password: 'nope' });
    expect(res.status).toBe(401);
  });

  it('logs in, reads, and requires the CSRF token for writes', async () => {
    const c = new Client(url);
    const login = await c.post('/auth/login', { username: 'admin', password: 'correct horse' });
    expect(login.status).toBe(200);
    const me = (await login.json()) as { csrfToken: string; user: string };
    expect(me.user).toBe('admin');

    const list = await c.req('/api/instances');
    expect(await list.json()).toEqual([{ name: 'one', url: fakeUrl, site: 'home' }]);

    const noCsrf = await c.post('/api/blocking', { blocking: false, timer: 60 });
    expect(noCsrf.status).toBe(403);

    const ok = await c.post('/api/blocking', { blocking: false, timer: 60 }, { 'x-csrf-token': me.csrfToken });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { results: { ok: boolean }[] };
    expect(body.results[0]?.ok).toBe(true);
    expect(blockingCalls.at(-1)).toEqual({ blocking: false, timer: 60 });
  });

  it('never exposes instance passwords', async () => {
    const c = new Client(url);
    const login = await c.post('/auth/login', { username: 'admin', password: 'correct horse' });
    expect(login.status).toBe(200);
    const text = await (await c.req('/api/instances')).text();
    expect(text).not.toContain('pi-pw');
  });

  it('revokes the session on logout, so the old cookie stops working', async () => {
    const c = new Client(url);
    const login = await c.post('/auth/login', { username: 'admin', password: 'correct horse' });
    const me = (await login.json()) as { csrfToken: string };
    const oldCookie = c.cookies.get('pf_session') ?? '';
    expect((await c.req('/api/instances')).status).toBe(200);
    expect((await c.post('/auth/logout', {}, { 'x-csrf-token': me.csrfToken })).status).toBe(200);
    c.cookies.set('pf_session', oldCookie); // replay the pre-logout cookie
    expect((await c.req('/api/instances')).status).toBe(401);
  });

  it('rejects a tampered session cookie', async () => {
    const c = new Client(url);
    await c.post('/auth/login', { username: 'admin', password: 'correct horse' });
    const v = c.cookies.get('pf_session') ?? '';
    c.cookies.set('pf_session', v.slice(0, -2) + (v.endsWith('A') ? 'BB' : 'AA'));
    expect((await c.req('/api/instances')).status).toBe(401);
  });
});

describe('Cloudflare Access', () => {
  let server: Server;
  let url = '';
  let sign: (claims: Record<string, unknown>, aud?: string) => Promise<string>;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
    const jwks = createLocalJWKSet({ keys: [jwk] });
    sign = (claims, aud = 'the-aud') =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer('https://team.cloudflareaccess.com')
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
    ({ server, url } = await startApp({ CF_ACCESS_TEAM_DOMAIN: 'team', CF_ACCESS_AUD: 'the-aud' }, { cfJwks: jwks }));
  });
  afterAll(() => {
    server.close();
  });

  it('accepts a valid Access JWT', async () => {
    const c = new Client(url);
    const token = await sign({ email: 'me@example.com' });
    const res = await c.req('/auth/me', { headers: { 'cf-access-jwt-assertion': token } });
    const me = (await res.json()) as { authenticated: boolean; user: string; method: string };
    expect(me).toMatchObject({ authenticated: true, user: 'me@example.com', method: 'cfaccess' });
  });

  it('rejects a JWT for another audience', async () => {
    const c = new Client(url);
    const token = await sign({ email: 'me@example.com' }, 'other-aud');
    expect((await c.req('/api/instances', { headers: { 'cf-access-jwt-assertion': token } })).status).toBe(401);
  });

  it('does not keep a CF session alive once the Access header is gone', async () => {
    const c = new Client(url);
    const token = await sign({ email: 'me@example.com' });
    expect((await c.req('/api/instances', { headers: { 'cf-access-jwt-assertion': token } })).status).toBe(200);
    expect((await c.req('/api/instances')).status).toBe(401);
  });
});

describe('auth disabled', () => {
  it('serves the API but still demands the CSRF token on writes', async () => {
    const { server, url } = await startApp({ AUTH_DISABLED: 'true' });
    try {
      const c = new Client(url);
      const me = (await (await c.req('/auth/me')).json()) as { csrfToken: string; authenticated: boolean };
      expect(me.authenticated).toBe(true);
      expect((await c.post('/api/blocking', { blocking: true })).status).toBe(403);
      expect((await c.post('/api/blocking', { blocking: true }, { 'x-csrf-token': me.csrfToken })).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe('facing the internet', () => {
  it('reads no request body before the session is checked', async () => {
    const { server, url } = await startApp({ ADMIN_PASSWORD_HASH: await hash('correct horse'), SESSION_SECRET: 'x'.repeat(40) });
    try {
      const res = await fetch(`${url}/api/blocking`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
      expect(res.status).toBe(401);
    } finally {
      server.close();
    }
  });

  it('logs a failed sign-in with its address and without the name', async () => {
    const { server, url } = await startApp({ ADMIN_PASSWORD_HASH: await hash('correct horse'), SESSION_SECRET: 'x'.repeat(40) });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await new Client(url).post('/auth/login', { username: 'typed-by-mistake', password: 'nope' });
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(JSON.parse(lines.find((l) => l.includes('login.failed')) ?? '{}')).toMatchObject({ action: 'login.failed', ip: expect.stringContaining('127.0.0.1') as string });
      expect(lines.join()).not.toContain('typed-by-mistake');
    } finally {
      log.mockRestore();
      server.close();
    }
  });

  it('binds cookies to the host over https, and can clear them', async () => {
    const { server, url } = await startApp({ ADMIN_PASSWORD_HASH: await hash('correct horse'), SESSION_SECRET: 'x'.repeat(40), BASE_URL: 'https://fleet.example.com' });
    try {
      const c = new Client(url);
      const login = await c.post('/auth/login', { username: 'admin', password: 'correct horse' });
      expect(login.headers.getSetCookie().join()).toMatch(/^__Host-pf_session=.*Path=\/.*HttpOnly; Secure; SameSite=Lax/);
      const { csrfToken } = (await login.json()) as { csrfToken: string };
      expect((await c.req('/api/instances')).status).toBe(200);
      const out = await c.post('/auth/logout', {}, { 'x-csrf-token': csrfToken });
      expect(out.headers.getSetCookie().join()).toMatch(/^__Host-pf_session=;.*Secure/);
    } finally {
      server.close();
    }
  });

  it('warns about settings that are unsafe behind a proxy', async () => {
    const { exposureWarnings } = await import('../../src/server/auth/warnings.js');
    const cfg = (env: Record<string, string>) => loadConfig({ PIHOLE_INSTANCES: `one|${fakeUrl}|x`, ...env });
    const via = { forwardedFor: true, forwardedHttps: true };
    expect(exposureWarnings(cfg({}))).toEqual([]);
    expect(exposureWarnings(cfg({}), via).join()).toMatch(/TRUST_PROXY is not set.*BASE_URL/);
    expect(exposureWarnings(cfg({ TRUST_PROXY: 'true' })).join()).toMatch(/TRUST_PROXY=true/);
    expect(exposureWarnings(cfg({ TRUST_PROXY: '172.18.0.0/16', BASE_URL: 'https://fleet.example.com' }), via)).toEqual([]);
    expect(exposureWarnings(cfg({ AUTH_DISABLED: 'true' })).join()).toMatch(/Sign-in is off/);
  });
});

describe('cookie purposes', () => {
  it('never accepts a pending OIDC cookie as a session', async () => {
    const { SessionManager, OIDC_COOKIE, SESSION_COOKIE } = await import('../../src/server/auth/session.js');
    const sm = new SessionManager('s'.repeat(40), 3600_000, false);
    let value = '';
    const res = {
      cookie: (_name: string, v: string) => {
        value = v;
      },
    } as unknown as import('express').Response;
    sm.setTransient(res, OIDC_COOKIE, { state: 's', nonce: 'n', verifier: 'v' }, 60_000);
    const req = { cookies: { [SESSION_COOKIE]: value } } as unknown as import('express').Request;
    expect(sm.read(req)).toBeNull();
    // …and the transient reader still accepts it under its own name.
    const req2 = { cookies: { [OIDC_COOKIE]: value } } as unknown as import('express').Request;
    expect(sm.readTransient(req2, OIDC_COOKIE)).toMatchObject({ state: 's' });
  });
});

describe('login limiter', () => {
  it('counts an IPv6 /64 as one client', async () => {
    const { clientKey } = await import('../../src/server/auth/local.js');
    expect(clientKey('2001:db8:1:2::5')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8:1:2:a:b:c:d')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientKey('2001:db8:1:3::5')).not.toBe(clientKey('2001:db8:1:2::5'));
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
    expect(clientKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(clientKey('::ffff:192.0.2.7')).toBe('192.0.2.7');
    expect(clientKey('::ffff:c000:207')).toBe('192.0.2.7');
    expect(clientKey('0:0:0:0:0:ffff:c000:208')).toBe('192.0.2.8');
    expect(clientKey('0:0:0:0:0:ffff:192.0.2.8')).toBe('192.0.2.8');
    expect(clientKey('2001:db8:1:2::192.0.2.8')).toBe('2001:db8:1:2::/64');
    expect(clientKey('192.0.2.7')).toBe('192.0.2.7');
  });

  it('locks out only the failing client, not other clients', async () => {
    const { LocalAuth } = await import('../../src/server/auth/local.js');
    const auth = new LocalAuth('admin', await hash('right password'), 2, 60_000, 1000);
    expect(await auth.check('10.0.0.1', 'admin', 'wrong')).toBe('invalid');
    expect(await auth.check('10.0.0.1', 'admin', 'wrong')).toBe('invalid');
    expect(await auth.check('10.0.0.1', 'admin', 'right password')).toBe('rate_limited');
    // Many other failing clients don't lock the admin's address out.
    for (let i = 2; i < 40; i++) await auth.check(`10.0.0.${i}`, 'admin', 'wrong');
    expect(await auth.check('10.0.9.9', 'admin', 'right password')).toBe('ok');
  });

  it('stores nothing for addresses whose attempts are throttled', async () => {
    const { LocalAuth } = await import('../../src/server/auth/local.js');
    const auth = new LocalAuth('admin', await hash('right password'), 10, 60_000, 1, 1);
    expect(await auth.check('10.2.0.1', 'admin', 'wrong')).toBe('invalid');
    for (let i = 2; i < 200; i++) expect(await auth.check(`10.2.0.${i}`, 'admin', 'wrong')).toBe('busy');
    expect((auth as unknown as { attempts: Map<string, unknown> }).attempts.size).toBe(1);
  });

  it('throttles password checks fleet-wide, reserving before the slow check', async () => {
    const { LocalAuth } = await import('../../src/server/auth/local.js');
    // 3 checks per minute, 2 at a time.
    const auth = new LocalAuth('admin', await hash('right password'), 100, 60_000, 3, 2);
    const burst = await Promise.all(
      Array.from({ length: 10 }, (_, i) => auth.check(`10.1.0.${i}`, 'admin', 'wrong'))
    );
    expect(burst.filter((r) => r === 'invalid')).toHaveLength(2); // concurrency cap
    expect(burst.filter((r) => r === 'busy')).toHaveLength(8);
    expect(await auth.check('10.1.1.1', 'admin', 'wrong')).toBe('invalid'); // third token
    expect(await auth.check('10.1.1.2', 'admin', 'right password')).toBe('busy'); // bucket empty
  });

  it('does not lock logins out when the clock steps back', async () => {
    const { LocalAuth } = await import('../../src/server/auth/local.js');
    const auth = new LocalAuth('admin', await hash('right password'), 100, 60_000, 30, 4);
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(Date.UTC(2026, 0, 1, 12));
      expect(await auth.check('10.3.0.1', 'admin', 'wrong')).toBe('invalid');
      now.mockReturnValue(Date.UTC(2026, 0, 1, 11)); // an hour back
      expect(await auth.check('10.3.0.2', 'admin', 'right password')).toBe('ok');
    } finally {
      now.mockRestore();
    }
  });
});

describe('OIDC identity resolution', () => {
  it('accepts only a boolean true for email_verified unless opted in', async () => {
    const { verifiedEmailOf } = await import('../../src/server/auth/oidc.js');
    expect(verifiedEmailOf({ email: 'a@x.io', email_verified: true })).toBe('a@x.io');
    expect(verifiedEmailOf({ email: 'a@x.io', email_verified: 'true' })).toBeUndefined();
    expect(verifiedEmailOf({ email: 'a@x.io', email_verified: false })).toBeUndefined();
    expect(verifiedEmailOf({ email: 'a@x.io' })).toBeUndefined();
    expect(verifiedEmailOf({ email: 'a@x.io', email_verified: 'true' }, true)).toBe('a@x.io');
    expect(verifiedEmailOf({ email: 'a@x.io', email_verified: 'false' }, true)).toBeUndefined();
  });

  it('binds email verification to the claim set that carries the email', async () => {
    const { resolveIdentity } = await import('../../src/server/auth/oidc.js');
    // ID token email unverified; userinfo verifies a *different* address.
    const conflicting = resolveIdentity(
      { sub: 's1', email: 'allowed@example.com' },
      { email: 'attacker@example.com', email_verified: true },
      'groups'
    );
    expect(conflicting.verifiedEmail).toBeUndefined();
    // An unverified email never names the user.
    expect(conflicting.name).toBe('s1');
    expect(resolveIdentity({ sub: 's2', email: 'boss@example.com', preferred_username: 'me' }, {}, 'groups').name).toBe('me');

    // Same address verified by userinfo → accepted.
    const same = resolveIdentity(
      { sub: 's1', email: 'Me@Example.com' },
      { email: 'me@example.com', email_verified: true },
      'groups'
    );
    expect(same.verifiedEmail).toBe('me@example.com');

    // ID token verifies its own email; groups fall back to userinfo.
    const fromToken = resolveIdentity(
      { sub: 's1', email: 'me@example.com', email_verified: true },
      { groups: ['admins'] },
      'groups'
    );
    expect(fromToken).toEqual({ name: 'me@example.com', verifiedEmail: 'me@example.com', allowlistValue: 'me@example.com', groups: ['admins'] });
  });

  // An Entra ID token: no email_verified, so its email never counts as verified.
  const entra = {
    sub: 'pairwise-sub',
    oid: '0f1e2d3c-AbCd-4000-8000-000000000001',
    preferred_username: 'Me@Contoso.com',
    upn: 'Me@Contoso.com',
    email: 'Me@Contoso.com',
    employee_id: 'E-12',
    numeric: 12,
    list: ['a'],
  };

  it('matches the allowlist on the chosen claim, and requires verification only for email', async () => {
    const { resolveIdentity } = await import('../../src/server/auth/oidc.js');
    const value = (claim: string, id: Record<string, unknown> = entra, info: Record<string, unknown> = {}) =>
      resolveIdentity(id, info, 'groups', false, claim).allowlistValue;
    expect(value('email')).toBeUndefined();
    expect(value('email', { ...entra, email_verified: true })).toBe('me@contoso.com');
    expect(value('preferred_username')).toBe('me@contoso.com');
    expect(value('upn')).toBe('me@contoso.com');
    // Identifiers are kept as sent.
    expect(value('oid')).toBe('0f1e2d3c-AbCd-4000-8000-000000000001');
    expect(value('employee_id')).toBe('E-12');
    // Missing, empty or non-string claims match nothing.
    expect(value('missing')).toBeUndefined();
    expect(value('numeric')).toBeUndefined();
    expect(value('list')).toBeUndefined();
    expect(value('upn', { ...entra, upn: '' })).toBeUndefined();
    // Prototype keys are never read as claims.
    expect(value('__proto__')).toBeUndefined();
    expect(value('constructor')).toBeUndefined();
    // Userinfo fills a gap; the ID token wins.
    expect(value('upn', { sub: 's' }, { upn: 'Info@Contoso.com' })).toBe('info@contoso.com');
    expect(value('upn', entra, { upn: 'other@contoso.com' })).toBe('me@contoso.com');
    // The default is still the verified email.
    expect(resolveIdentity(entra, {}, 'groups').allowlistValue).toBeUndefined();
    // Whatever the claim, an unverified email never names the user.
    expect(resolveIdentity({ sub: 's', email: 'boss@example.com' }, {}, 'groups', false, 'email').name).toBe('s');
  });

  it('names the user by the identity the allowlist checked', async () => {
    const { resolveIdentity } = await import('../../src/server/auth/oidc.js');
    const name = (claim: string, id: Record<string, unknown> = entra) => resolveIdentity(id, {}, 'groups', false, claim).name;
    // A matched username names the user as sent.
    expect(name('upn', { ...entra, preferred_username: 'renamed-by-user' })).toBe('Me@Contoso.com');
    expect(name('preferred_username')).toBe('Me@Contoso.com');
    // An identifier claim keeps the identifier next to the readable name, which may be editable.
    expect(name('oid')).toBe('Me@Contoso.com (0f1e2d3c-AbCd-4000-8000-000000000001)');
    expect(name('oid', { ...entra, preferred_username: 'admin' })).toBe('admin (0f1e2d3c-AbCd-4000-8000-000000000001)');
    expect(name('employee_id', { sub: 'E-12', employee_id: 'E-12' })).toBe('E-12');
    // A verified email is shown, with the identifier.
    expect(name('oid', { ...entra, email_verified: true })).toBe('me@contoso.com (0f1e2d3c-AbCd-4000-8000-000000000001)');
    // Allowed by a group without the claim: the usual name.
    expect(name('oid', { sub: 's', preferred_username: 'me' })).toBe('me');
  });

  it('compares names ignoring case and identifiers exactly', async () => {
    const { OidcAuth } = await import('../../src/server/auth/oidc.js');
    const auth = (allowlistClaim: string, allowedEmails: string[], allowedGroups: string[] = []) =>
      new OidcAuth(
        { issuer: 'https://idp', clientId: 'c', clientSecret: 's', scopes: 'openid', label: '', groupsClaim: 'groups', acceptStringEmailVerified: false, allowlistClaim, allowedEmails, allowedGroups },
        'http://localhost/cb'
      );
    expect(auth('preferred_username', ['Me@Contoso.com']).isAllowed('me@contoso.com', [])).toBe(true);
    expect(auth('upn', ['me@contoso.com']).isAllowed('you@contoso.com', [])).toBe(false);
    expect(auth('oid', ['0f1e2d3c-abcd']).isAllowed('0f1e2d3c-abcd', [])).toBe(true);
    expect(auth('oid', ['0f1e2d3c-abcd']).isAllowed('0f1e2d3c-ABCD', [])).toBe(false);
    expect(auth('employee_id', ['e-12']).isAllowed('E-12', [])).toBe(false);
    expect(auth('oid', ['x']).isAllowed(undefined, [])).toBe(false);
    // Groups still admit, and empty lists still admit everyone.
    expect(auth('oid', ['x'], ['admins']).isAllowed(undefined, ['admins'])).toBe(true);
    expect(auth('oid', []).isAllowed(undefined, [])).toBe(true);
  });

  it('reads the claim from OIDC_ALLOWLIST_CLAIM, keeping identifiers as written', () => {
    const base = { OIDC_ISSUER: 'https://idp', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's' };
    expect(loadConfig({ ...base, OIDC_ALLOWED_EMAILS: 'Me@Example.com' }).auth.oidc).toMatchObject({
      allowlistClaim: 'email',
      allowedEmails: ['me@example.com'],
    });
    expect(loadConfig({ ...base, OIDC_ALLOWLIST_CLAIM: ' ', OIDC_ALLOWED_EMAILS: 'a@b.c' }).auth.oidc?.allowlistClaim).toBe('email');
    expect(loadConfig({ ...base, OIDC_ALLOWLIST_CLAIM: 'preferred_username', OIDC_ALLOWED_EMAILS: 'Me@Contoso.com' }).auth.oidc).toMatchObject({
      allowlistClaim: 'preferred_username',
      allowedEmails: ['me@contoso.com'],
    });
    expect(loadConfig({ ...base, OIDC_ALLOWLIST_CLAIM: ' oid ', OIDC_ALLOWED_EMAILS: 'AbC-1, def-2' }).auth.oidc).toMatchObject({
      allowlistClaim: 'oid',
      allowedEmails: ['AbC-1', 'def-2'],
    });
  });
});
