// Local admin login: argon2id password hash from ADMIN_PASSWORD_HASH.
//
// Brute-force protection without letting strangers lock the admin out:
//  - per client: at most `maxAttempts` failures per window, then that client
//    (only) waits for the window to end;
//  - fleet-wide: password checks are throttled by a token bucket
//    (`checksPerMinute`) and at most `maxConcurrent` run at once. When the
//    throttle is full a request is told to retry in a moment — a short,
//    self-healing delay, not a lockout.
// Every limit is reserved before the (slow) password check, so concurrent
// requests can't slip past them.

import { isIPv6 } from 'node:net';
import { verify } from '@node-rs/argon2';
import { safeEqual } from './session.js';

export type LoginResult = 'ok' | 'invalid' | 'rate_limited' | 'busy';

// Who the limit counts: an IPv4 address, or an IPv6 /64, since one home or
// server usually has a whole /64 to pick addresses from.
export function clientKey(ip: string): string {
  const given = ip.split('%')[0] ?? ip;
  if (!isIPv6(given)) return given;
  // The end may be written as an IPv4 address: ::ffff:192.0.2.7.
  const address = given.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_all, ...parts: string[]) => {
    const [a = 0, b = 0, c = 0, d = 0] = parts.slice(0, 4).map(Number);
    return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  // `::` stands for as many zero groups as are missing.
  const [start = [], end = []] = address.split('::').map((part) => part.split(':').filter(Boolean));
  const zeros = Array.from({ length: Math.max(0, 8 - start.length - end.length) }, () => '0');
  const groups = [...start, ...zeros, ...end];
  const [n0, n1, n2, n3, n4, n5, high = 0, low = 0] = groups.map((g) => Number.parseInt(g, 16));
  // ::ffff:c000:207 is the IPv4 address 192.0.2.7.
  if (n5 === 0xffff && [n0, n1, n2, n3, n4].every((n) => n === 0)) return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  return `${groups.slice(0, 4).map((g) => Number.parseInt(g, 16).toString(16)).join(':')}::/64`;
}

export class LocalAuth {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();
  private tokens: number;
  private lastRefill = Date.now();
  private inFlight = 0;

  constructor(
    private readonly username: string,
    private readonly passwordHash: string,
    private readonly maxAttempts = 10,
    private readonly windowMs = 15 * 60_000,
    private readonly checksPerMinute = 30,
    private readonly maxConcurrent = 4
  ) {
    this.tokens = checksPerMinute;
  }

  private takeToken(now: number): boolean {
    // The wall clock can step back (an NTP correction on a small board):
    // count that as no time passed, never as a debt that blocks every login.
    const elapsed = Math.max(0, now - this.lastRefill);
    this.lastRefill = now;
    this.tokens = Math.min(this.checksPerMinute, this.tokens + (elapsed / 60_000) * this.checksPerMinute);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  async check(address: string, username: string, password: string): Promise<LoginResult> {
    const ip = clientKey(address);
    const now = Date.now();
    const existing = this.attempts.get(ip);
    const current = existing && existing.resetAt >= now ? existing : undefined;
    if (current && current.count >= this.maxAttempts) return 'rate_limited';
    // Throttled requests return before anything is stored for their address.
    if (this.inFlight >= this.maxConcurrent || !this.takeToken(now)) return 'busy';

    // Admitted: record the attempt before the await, so it counts even while
    // it's being checked. Expired entries are swept as the map grows.
    if (this.attempts.size >= 10_000) {
      for (const [key, v] of this.attempts) if (v.resetAt < now) this.attempts.delete(key);
    }
    const a = current ?? { count: 0, resetAt: now + this.windowMs };
    a.count++;
    this.attempts.set(ip, a);
    this.inFlight++;

    let ok: boolean;
    try {
      ok = (await verify(this.passwordHash, password)) && safeEqual(username, this.username);
    } catch {
      ok = false;
    } finally {
      this.inFlight--;
    }
    if (ok) this.attempts.delete(ip);
    return ok ? 'ok' : 'invalid';
  }
}
