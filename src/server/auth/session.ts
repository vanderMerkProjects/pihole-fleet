// Stateless signed cookies (HMAC-SHA256). The session cookie carries the user,
// the login method, an expiry and the CSRF token for this session.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { own } from '../../shared/safe.js';

export type AuthMethod = 'local' | 'oidc' | 'cfaccess' | 'none';

export interface Session {
  u: string; // user
  m: AuthMethod;
  exp: number; // epoch ms
  csrf: string;
}

export const SESSION_COOKIE = 'pf_session';
export const OIDC_COOKIE = 'pf_oidc';

export class CookieSigner {
  constructor(private readonly secret: string) {}

  // `purpose` is mixed into the MAC so a cookie signed for one purpose (e.g. a
  // pending OIDC login) can never be replayed as another (a session).
  private mac(purpose: string, body: string): string {
    return createHmac('sha256', this.secret).update(`${purpose}\n${body}`).digest('base64url');
  }

  sign(purpose: string, payload: unknown): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${this.mac(purpose, body)}`;
  }

  verify<T>(purpose: string, value: string | undefined): T | null {
    if (!value) return null;
    const dot = value.lastIndexOf('.');
    if (dot < 1) return null;
    const body = value.slice(0, dot);
    const sig = Buffer.from(value.slice(dot + 1));
    const expected = Buffer.from(this.mac(purpose, body));
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
    try {
      return JSON.parse(Buffer.from(body, 'base64url').toString()) as T;
    } catch {
      return null;
    }
  }
}

const METHODS: ReadonlySet<string> = new Set(['local', 'oidc', 'cfaccess', 'none']);

function isSession(s: Partial<Session> | null): s is Session {
  return (
    !!s &&
    typeof s.u === 'string' &&
    s.u.length > 0 &&
    typeof s.m === 'string' &&
    METHODS.has(s.m) &&
    typeof s.csrf === 'string' &&
    s.csrf.length >= 16 &&
    typeof s.exp === 'number'
  );
}

function cookieOf(req: Request, name: string): string | undefined {
  const v = own(req.cookies as Record<string, unknown> | undefined, name);
  return typeof v === 'string' ? v : undefined;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class SessionManager {
  private readonly signer: CookieSigner;

  constructor(
    secret: string,
    private readonly ttlMs: number,
    private readonly secure: boolean
  ) {
    this.signer = new CookieSigner(secret);
  }

  // Over HTTPS the browser then accepts the cookie only from this exact host,
  // so another subdomain can't plant one.
  private named(name: string): string {
    return this.secure ? `__Host-${name}` : name;
  }

  get cookieSigner(): CookieSigner {
    return this.signer;
  }

  // Sessions live in memory; the cookie only carries a signed random id, so
  // logging out (or restarting the app) revokes them for good.
  private readonly store = new Map<string, Session>();
  private static readonly MAX_SESSIONS = 10_000;

  private prune(): void {
    const now = Date.now();
    for (const [id, s] of this.store) if (s.exp < now) this.store.delete(id);
  }

  private idFrom(req: Request): string | null {
    const v = this.signer.verify<{ id?: unknown }>('session', cookieOf(req, this.named(SESSION_COOKIE)));
    return v && typeof v.id === 'string' ? v.id : null;
  }

  read(req: Request): Session | null {
    const id = this.idFrom(req);
    const s = id ? this.store.get(id) : undefined;
    if (!s || !isSession(s)) return null;
    if (s.exp < Date.now()) {
      this.store.delete(id as string);
      return null;
    }
    return s;
  }

  create(res: Response, user: string, method: AuthMethod): Session {
    this.prune();
    if (this.store.size >= SessionManager.MAX_SESSIONS) {
      // Drop the oldest session rather than grow without bound.
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    const id = randomBytes(24).toString('base64url');
    const s: Session = {
      u: user,
      m: method,
      exp: Date.now() + this.ttlMs,
      csrf: randomBytes(24).toString('base64url'),
    };
    this.store.set(id, s);
    res.cookie(this.named(SESSION_COOKIE), this.signer.sign('session', { id }), {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: this.ttlMs,
    });
    return s;
  }

  // Revokes every session signed in with this method, except `keep`.
  revokeMethod(method: AuthMethod, keep?: Session | null): void {
    for (const [id, s] of this.store) if (s.m === method && s !== keep) this.store.delete(id);
  }

  // Revokes the request's session server-side and clears the cookie.
  clear(req: Request, res: Response): void {
    const id = this.idFrom(req);
    if (id) this.store.delete(id);
    res.clearCookie(this.named(SESSION_COOKIE), { path: '/', secure: this.secure });
  }

  clearTransient(res: Response, name: string): void {
    res.clearCookie(this.named(name), { path: '/', secure: this.secure });
  }

  setTransient(res: Response, name: string, payload: object, maxAgeMs: number): void {
    res.cookie(this.named(name), this.signer.sign(`transient:${name}`, { ...payload, exp: Date.now() + maxAgeMs }), {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: maxAgeMs,
    });
  }

  readTransient<T extends { exp: number }>(req: Request, name: string): T | null {
    const v = this.signer.verify<T>(`transient:${name}`, cookieOf(req, this.named(name)));
    if (!v || typeof v.exp !== 'number' || v.exp < Date.now()) return null;
    return v;
  }
}
