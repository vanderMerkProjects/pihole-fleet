// Stateless signed cookies (HMAC-SHA256). The session cookie carries the user,
// the login method, an expiry and the CSRF token for this session.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';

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

  sign(payload: unknown): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${body}.${sig}`;
  }

  verify<T>(value: string | undefined): T | null {
    if (!value) return null;
    const dot = value.lastIndexOf('.');
    if (dot < 1) return null;
    const body = value.slice(0, dot);
    const sig = Buffer.from(value.slice(dot + 1));
    const expected = Buffer.from(createHmac('sha256', this.secret).update(body).digest('base64url'));
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
    try {
      return JSON.parse(Buffer.from(body, 'base64url').toString()) as T;
    } catch {
      return null;
    }
  }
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

  get cookieSigner(): CookieSigner {
    return this.signer;
  }

  read(req: Request): Session | null {
    const s = this.signer.verify<Session>(req.cookies?.[SESSION_COOKIE]);
    if (!s || typeof s.exp !== 'number' || s.exp < Date.now()) return null;
    return s;
  }

  create(res: Response, user: string, method: AuthMethod): Session {
    const s: Session = {
      u: user,
      m: method,
      exp: Date.now() + this.ttlMs,
      csrf: randomBytes(24).toString('base64url'),
    };
    res.cookie(SESSION_COOKIE, this.signer.sign(s), {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: this.ttlMs,
    });
    return s;
  }

  clear(res: Response): void {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  setTransient(res: Response, name: string, payload: unknown, maxAgeMs: number): void {
    res.cookie(name, this.signer.sign({ ...((payload as object) ?? {}), exp: Date.now() + maxAgeMs }), {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: maxAgeMs,
    });
  }

  readTransient<T extends { exp: number }>(req: Request, name: string): T | null {
    const v = this.signer.verify<T>(req.cookies?.[name]);
    if (!v || v.exp < Date.now()) return null;
    return v;
  }
}
