// Local admin login: argon2id password hash from ADMIN_PASSWORD_HASH, with a
// simple per-IP attempt limit.

import { verify } from '@node-rs/argon2';
import { safeEqual } from './session.js';

export class LocalAuth {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();
  // Fleet-wide ceiling on failed logins per window, independent of client IP,
  // so rotating addresses can't brute-force the password.
  private global = { count: 0, resetAt: 0 };

  constructor(
    private readonly username: string,
    private readonly passwordHash: string,
    private readonly maxAttempts = 10,
    private readonly windowMs = 15 * 60_000
  ) {}

  // Returns 'ok', 'invalid' or 'rate_limited'.
  async check(ip: string, username: string, password: string): Promise<'ok' | 'invalid' | 'rate_limited'> {
    const now = Date.now();
    let a = this.attempts.get(ip);
    if (!a || a.resetAt < now) {
      a = { count: 0, resetAt: now + this.windowMs };
      this.attempts.set(ip, a);
    }
    if (this.global.resetAt < now) this.global = { count: 0, resetAt: now + this.windowMs };
    if (a.count >= this.maxAttempts || this.global.count >= this.maxAttempts * 10) return 'rate_limited';
    a.count++;
    if (this.attempts.size > 10_000) {
      for (const [key, v] of this.attempts) if (v.resetAt < now) this.attempts.delete(key);
    }

    let ok: boolean;
    try {
      ok = (await verify(this.passwordHash, password)) && safeEqual(username, this.username);
    } catch {
      ok = false;
    }
    if (ok) this.attempts.delete(ip);
    else this.global.count++;
    return ok ? 'ok' : 'invalid';
  }
}
