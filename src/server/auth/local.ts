// Local admin login: argon2id password hash from ADMIN_PASSWORD_HASH, with a
// simple per-IP attempt limit.

import { verify } from '@node-rs/argon2';
import { safeEqual } from './session.js';

export class LocalAuth {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();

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
    if (a.count >= this.maxAttempts) return 'rate_limited';
    a.count++;

    let ok: boolean;
    try {
      ok = (await verify(this.passwordHash, password)) && safeEqual(username, this.username);
    } catch {
      ok = false;
    }
    if (ok) this.attempts.delete(ip);
    return ok ? 'ok' : 'invalid';
  }
}
