// Ties the login methods together: routes under /auth, the requireAuth
// middleware for /api, and CSRF checks on state-changing requests.

import { randomBytes } from 'node:crypto';
import type { JWTVerifyGetKey } from 'jose';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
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
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export class Auth {
  readonly sessions: SessionManager;
  readonly local: LocalAuth | null;
  readonly oidc: OidcAuth | null;
  readonly cf: CfAccessVerifier | null;

  constructor(
    private readonly cfg: AppConfig,
    opts: { cfJwks?: JWTVerifyGetKey } = {}
  ) {
    const a = cfg.auth;
    // With only CF Access (or auth disabled) no secret is required: sessions
    // then only carry the CSRF token and are re-issued after a restart.
    const secret = a.sessionSecret ?? randomBytes(32).toString('hex');
    this.sessions = new SessionManager(secret, a.sessionTtlHours * 3600_000, cfg.cookieSecure);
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
      if (user) return this.sessions.create(res, user, 'cfaccess');
    }
    if (this.cfg.auth.disabled) return this.sessions.create(res, 'anonymous', 'none');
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
        res.status(401).json({ error: 'Invalid username or password' });
        return;
      }
      const s = this.sessions.create(res, parsed.data.username, 'local');
      audit(s.u, 'login', 'local');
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

    r.get('/oidc/callback', async (req, res) => {
      if (!this.oidc) {
        res.status(404).send('SSO is not enabled');
        return;
      }
      const pending = this.sessions.readTransient<{ state: string; nonce: string; verifier: string; exp: number }>(
        req,
        OIDC_COOKIE
      );
      res.clearCookie(OIDC_COOKIE, { path: '/' });
      if (!pending) {
        res.redirect('/login?error=expired');
        return;
      }
      try {
        const callbackUrl = new URL(req.originalUrl, this.cfg.baseUrl);
        const user = await this.oidc.finish(callbackUrl, pending);
        this.sessions.create(res, user, 'oidc');
        audit(user, 'login', 'oidc');
        res.redirect('/');
      } catch (err) {
        // Details go to the log; the login page shows a fixed message per code.
        const denied = err instanceof OidcDeniedError;
        console.warn(`OIDC sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
        if (denied) res.redirect('/login?error=denied');
        else res.redirect('/login?error=failed');
      }
    });

    return r;
  }
}

function audit(user: string, action: string, detail: string) {
  console.log(JSON.stringify({ time: new Date().toISOString(), audit: true, user, action, detail }));
}
