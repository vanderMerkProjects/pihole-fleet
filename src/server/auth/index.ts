// Ties the login methods together: routes under /auth, the requireAuth
// middleware for /api, and CSRF checks on state-changing requests.

import { randomBytes } from 'node:crypto';
import type { JWTVerifyGetKey } from 'jose';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import type { AppConfig, OidcConfig } from '../config.js';
import type { MeResponse } from '../../shared/types.js';
import { CfAccessVerifier } from './cfaccess.js';
import { LocalAuth } from './local.js';
import { OidcAuth, OidcDeniedError } from './oidc.js';
import { OIDC_COOKIE, safeEqual, type Session, SessionManager } from './session.js';

declare module 'express-serve-static-core' {
  interface Request {
    session?: Session;
  }
}

const CF_HEADER = 'cf-access-jwt-assertion';

// Lets the Sign-in page try an SSO configuration before it is switched on:
// the test sign-in runs through the normal callback, creates no session, and
// only a successful one (allowlist included) promotes the configuration.
export interface OidcTestHooks {
  // The configuration waiting for its test, with a hash identifying it.
  pending(): { config: OidcConfig; hash: string } | null;
  // Switches the tested configuration on; `user` is the identity that passed,
  // `keep` the tester's own session (other SSO sessions are signed out).
  promote(hash: string, user: string, keep: Session | null): Promise<void>;
}

// The tested SSO configuration was replaced before it could be switched on.
export class OidcTestStaleError extends Error {
  constructor() {
    super('The SSO settings changed during the test');
  }
}

export interface AuthOptions {
  cfJwks?: JWTVerifyGetKey;
  // Keep the sessions of the Auth this one replaces (same session secret),
  // so a sign-in change doesn't sign everybody out.
  sessions?: SessionManager;
  oidcTest?: OidcTestHooks;
  // The Sign-in and Instances pages are available.
  managed?: boolean;
}
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export class Auth {
  readonly sessions: SessionManager;
  readonly local: LocalAuth | null;
  readonly oidc: OidcAuth | null;
  readonly cf: CfAccessVerifier | null;

  private readonly oidcTest: OidcTestHooks | null;
  private readonly managed: boolean;
  // Set once a newer sign-in configuration replaced this one: a sign-in that
  // started here (a password check, an SSO round trip) then creates no
  // session, since the change may have removed or changed that method.
  private retired = false;

  constructor(
    private readonly cfg: AppConfig,
    opts: AuthOptions = {}
  ) {
    const a = cfg.auth;
    // With only CF Access (or auth disabled) no secret is required: sessions
    // then only carry the CSRF token and are re-issued after a restart.
    const secret = a.sessionSecret ?? randomBytes(32).toString('hex');
    this.sessions = opts.sessions ?? new SessionManager(secret, a.sessionTtlHours * 3600_000, cfg.cookieSecure);
    this.oidcTest = opts.oidcTest ?? null;
    this.managed = opts.managed ?? false;
    this.local = a.local
      ? new LocalAuth(
          a.local.username,
          a.local.passwordHash,
          cfg.limits.loginMaxAttempts,
          cfg.limits.loginWindowMinutes * 60_000,
          cfg.limits.loginChecksPerMinute,
          cfg.limits.loginMaxConcurrent
        )
      : null;
    this.oidc = a.oidc ? new OidcAuth(a.oidc, `${cfg.baseUrl}/auth/oidc/callback`) : null;
    this.cf = a.cfAccess ? new CfAccessVerifier(a.cfAccess.teamDomain, a.cfAccess.aud, opts.cfJwks) : null;
  }

  // Resolves (and if needed creates) the session for this request.
  retire(): void {
    this.retired = true;
  }

  async resolve(req: Request, res: Response): Promise<Session | null> {
    const existing = this.sessions.read(req);
    const cfToken = req.get(CF_HEADER);

    if (existing) {
      if (existing.m === 'cfaccess') {
        // A CF Access session stays valid only while Access keeps vouching for it.
        const user = this.cf ? await this.cf.verify(cfToken) : null;
        if (user === existing.u) return existing;
      } else if (existing.m === 'none') {
        if (this.cfg.auth.disabled) return existing;
      } else if ((existing.m === 'local' && this.local) || (existing.m === 'oidc' && this.oidc)) {
        // Only honour methods that are still enabled.
        return existing;
      }
    }

    if (this.cf && cfToken) {
      const user = await this.cf.verify(cfToken);
      if (user && !this.retired) return this.sessions.create(res, user, 'cfaccess');
    }
    if (this.cfg.auth.disabled && !this.retired) return this.sessions.create(res, 'anonymous', 'none');
    return null;
  }

  me(session: Session | null): MeResponse {
    return {
      authenticated: Boolean(session),
      user: session?.u,
      method: session?.m,
      csrfToken: session?.csrf,
      methods: {
        local: Boolean(this.local),
        oidc: this.oidc ? { label: this.oidc.label } : null,
        cfAccess: Boolean(this.cf),
      },
      managed: this.managed,
    };
  }

  // Middleware for /api: 401 without a session; 403 on a state-changing
  // request without the session's CSRF token.
  requireAuth() {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        const session = await this.resolve(req, res);
        if (!session) {
          res.status(401).json({ error: 'Not signed in' });
          return;
        }
        if (!SAFE_METHODS.has(req.method)) {
          const token = req.get('x-csrf-token') ?? '';
          if (!safeEqual(token, session.csrf)) {
            res.status(403).json({ error: 'Missing or invalid CSRF token — reload the page.' });
            return;
          }
        }
        req.session = session;
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  router(): Router {
    const r = express.Router();
    r.use(express.json({ limit: '16kb' }));

    r.get('/me', async (req, res, next) => {
      try {
        res.set('Cache-Control', 'no-store');
        res.json(this.me(await this.resolve(req, res)));
      } catch (err) {
        next(err);
      }
    });

    const loginBody = z.object({ username: z.string().max(200), password: z.string().max(1000) });
    r.post('/login', async (req, res) => {
      if (!this.local) {
        res.status(404).json({ error: 'Local login is not enabled' });
        return;
      }
      const parsed = loginBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Username and password are required' });
        return;
      }
      const result = await this.local.check(req.ip ?? 'unknown', parsed.data.username, parsed.data.password);
      if (result === 'rate_limited') {
        res.status(429).json({ error: 'Too many attempts from this address — try again later' });
        return;
      }
      if (result === 'busy') {
        res.set('Retry-After', '5');
        res.status(429).json({ error: 'Too many sign-in attempts right now — try again in a few seconds' });
        return;
      }
      if (result !== 'ok') {
        // Never the name: people type passwords into that field.
        audit('-', 'login.failed', 'local', req.ip);
        res.status(401).json({ error: 'Invalid username or password' });
        return;
      }
      if (this.retired) {
        res.status(409).json({ error: 'The sign-in settings changed just now. Please sign in again.' });
        return;
      }
      const s = this.sessions.create(res, parsed.data.username, 'local');
      audit(s.u, 'login', 'local', req.ip);
      res.json(this.me(s));
    });

    r.post('/logout', (req, res) => {
      const s = this.sessions.read(req);
      if (s && !safeEqual(req.get('x-csrf-token') ?? '', s.csrf)) {
        res.status(403).json({ error: 'Invalid CSRF token' });
        return;
      }
      this.sessions.clear(req, res);
      res.json({ ok: true });
    });

    r.get('/oidc/login', async (_req, res, next) => {
      if (!this.oidc) {
        res.status(404).send('SSO is not enabled');
        return;
      }
      try {
        const start = await this.oidc.start();
        this.sessions.setTransient(
          res,
          OIDC_COOKIE,
          { state: start.state, nonce: start.nonce, verifier: start.verifier },
          10 * 60_000
        );
        // The target is the identity provider's authorization endpoint from
        // OIDC discovery (never request input); only http(s) is allowed.
        const target = new URL(start.url);
        if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new Error('Unexpected authorization URL');
        res.location(target.href).status(302).end();
      } catch (err) {
        next(err);
      }
    });

    // Starts a test sign-in with the SSO configuration waiting on the
    // Sign-in page. Signed-in users only (with the CSRF token); returns the
    // identity provider URL for the browser to open.
    r.post('/oidc/test', async (req, res) => {
      try {
        const session = await this.resolve(req, res);
        if (!session || !safeEqual(req.get('x-csrf-token') ?? '', session.csrf)) {
          res.status(403).json({ error: 'Sign in first' });
          return;
        }
        const pending = this.oidcTest?.pending();
        if (!pending) {
          res.status(404).json({ error: 'There is no SSO configuration waiting for a test' });
          return;
        }
        const tester = new OidcAuth(pending.config, `${this.cfg.baseUrl}/auth/oidc/callback`);
        const start = await tester.start();
        // The URL comes from the issuer's discovery document: the browser is
        // only sent to a web address.
        const protocol = new URL(start.url).protocol;
        if (protocol !== 'https:' && protocol !== 'http:') throw new Error(`authorization endpoint uses ${protocol}`);
        this.sessions.setTransient(
          res,
          OIDC_COOKIE,
          { state: start.state, nonce: start.nonce, verifier: start.verifier, test: pending.hash },
          10 * 60_000
        );
        res.json({ url: start.url });
      } catch (err) {
        console.warn(`OIDC test sign-in could not start: ${err instanceof Error ? err.message : String(err)}`);
        res.status(502).json({ error: 'Could not reach the identity provider with these settings (check the issuer URL)' });
      }
    });

    r.get('/oidc/callback', async (req, res) => {
      const pending = this.sessions.readTransient<{ state: string; nonce: string; verifier: string; exp: number; test?: string }>(
        req,
        OIDC_COOKIE
      );
      if (pending?.test !== undefined) {
        this.sessions.clearTransient(res, OIDC_COOKIE);
        await this.finishTest(req, res, pending as typeof pending & { test: string });
        return;
      }
      if (!this.oidc) {
        res.status(404).send('SSO is not enabled');
        return;
      }
      this.sessions.clearTransient(res, OIDC_COOKIE);
      if (!pending) {
        res.redirect('/login?error=expired');
        return;
      }
      try {
        const callbackUrl = new URL(req.originalUrl, this.cfg.baseUrl);
        const user = await this.oidc.finish(callbackUrl, pending);
        if (this.retired) {
          res.redirect('/login?error=expired');
          return;
        }
        this.sessions.create(res, user, 'oidc');
        audit(user, 'login', 'oidc', req.ip);
        res.redirect('/');
      } catch (err) {
        // Details go to the log; the login page shows a fixed message per code.
        const denied = err instanceof OidcDeniedError;
        audit('-', 'login.failed', 'oidc', req.ip);
        console.warn(`OIDC sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
        if (denied) res.redirect('/login?error=denied');
        else res.redirect('/login?error=failed');
      }
    });

    return r;
  }

  // Completes a test sign-in: no session is created; on success the tested
  // configuration is switched on. The result is shown on the Sign-in page.
  private async finishTest(
    req: Request,
    res: Response,
    pending: { state: string; nonce: string; verifier: string; test: string }
  ): Promise<void> {
    // Fixed addresses only: the result never comes from the request.
    const back = (result: 'ok' | 'denied' | 'failed' | 'changed') => {
      switch (result) {
        case 'ok':
          res.redirect('/signin?oidc=ok');
          return;
        case 'denied':
          res.redirect('/signin?oidc=denied');
          return;
        case 'failed':
          res.redirect('/signin?oidc=failed');
          return;
        case 'changed':
          res.redirect('/signin?oidc=changed');
          return;
      }
    };
    const waiting = this.oidcTest?.pending();
    if (!waiting || waiting.hash !== pending.test) {
      back('changed');
      return;
    }
    try {
      const tester = new OidcAuth(waiting.config, `${this.cfg.baseUrl}/auth/oidc/callback`);
      const user = await tester.finish(new URL(req.originalUrl, this.cfg.baseUrl), pending);
      await this.oidcTest?.promote(pending.test, user, this.sessions.read(req));
      back('ok');
    } catch (err) {
      console.warn(`OIDC test sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
      back(err instanceof OidcDeniedError ? 'denied' : err instanceof OidcTestStaleError ? 'changed' : 'failed');
    }
  }
}

function audit(user: string, action: string, detail: string, ip: string | undefined) {
  console.log(JSON.stringify({ time: new Date().toISOString(), audit: true, user, action, detail, ip }));
}
