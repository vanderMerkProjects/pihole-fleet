// First-run setup: with nothing configured (no sign-in method in the
// environment and no stored settings) the app serves only this, the health
// check and the web pages. Nothing under /api exists until setup is done.
//
// Whoever reaches the port first must not be able to claim the app, so
// setup needs a one-time code that is printed in the container log.

import { randomInt } from 'node:crypto';
import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import { z } from 'zod';
import { MIN_PASSWORD } from '../../shared/auth.js';
import type { MeResponse } from '../../shared/types.js';
import { errorHandler, securityHeaders, serveSpa } from '../app.js';
import { safeEqual } from '../auth/session.js';
import type { AppConfig } from '../config.js';

// No 0/O, 1/I/L: easy to copy from a log by hand.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newSetupCode(): string {
  const chars = Array.from({ length: 12 }, () => ALPHABET.charAt(randomInt(ALPHABET.length)));
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8).join('')}`;
}

const normalize = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

const setupSchema = z.discriminatedUnion('mode', [
  z.object({
    code: z.string().max(100),
    mode: z.literal('password'),
    username: z.string().trim().min(1).max(100),
    password: z.string().min(MIN_PASSWORD, `Use at least ${MIN_PASSWORD} characters`).max(1000),
  }),
  z.object({ code: z.string().max(100), mode: z.literal('none') }),
]);

export type SetupChoice = { mode: 'password'; username: string; password: string } | { mode: 'none' };

// Wrong codes allowed per window, for all clients together (the client
// address can't be trusted without a configured proxy).
const MAX_FAILURES = 10;
const WINDOW_MS = 10 * 60_000;

export function createSetupApp(
  cfg: AppConfig,
  code: string,
  complete: (choice: SetupChoice) => Promise<void>
): Express {
  const expected = normalize(code);
  let failures: number[] = [];
  let busy = false;
  let done = false;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);
  app.use(securityHeaders(cfg));
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    res.json({ ok: true, setupRequired: true });
  });

  app.get('/auth/me', (_req, res) => {
    const me: MeResponse = {
      authenticated: false,
      methods: { local: false, oidc: null, cfAccess: false },
      setupRequired: true,
    };
    res.set('Cache-Control', 'no-store').json(me);
  });

  app.post('/setup', express.json({ limit: '16kb' }), async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (done) {
      res.status(409).json({ error: 'Setup is already complete — reload the page' });
      return;
    }
    const now = Date.now();
    failures = failures.filter((t) => t > now - WINDOW_MS);
    if (failures.length >= MAX_FAILURES) {
      res.status(429).json({ error: 'Too many wrong setup codes — try again in a few minutes' });
      return;
    }
    // The code is checked before anything else (and before any hashing).
    const given = normalize(String((req.body as { code?: unknown } | undefined)?.code ?? ''));
    if (!safeEqual(given, expected)) {
      failures.push(now);
      res.status(403).json({ error: 'Wrong setup code — copy it from the container log' });
      return;
    }
    const parsed = setupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
      return;
    }
    if (busy) {
      res.status(409).json({ error: 'Setup is already being completed' });
      return;
    }
    busy = true;
    try {
      const d = parsed.data;
      await complete(d.mode === 'password' ? { mode: 'password', username: d.username, password: d.password } : { mode: 'none' });
      done = true;
      res.json({ ok: true });
    } catch (err) {
      next(err);
    } finally {
      busy = false;
    }
  });

  app.use(['/api', '/auth'], (_req, res) => {
    res.status(503).json({ error: 'Setup required', setupRequired: true });
  });

  serveSpa(app);
  app.use(errorHandler);
  return app;
}
