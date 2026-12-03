import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { JWTVerifyGetKey } from 'jose';
import type { AdminApi } from './admin/api.js';
import { adminRouter } from './admin/routes.js';
import { AuditLog } from './audit.js';
import { Auth, type OidcTestHooks } from './auth/index.js';
import type { SessionManager } from './auth/session.js';
import type { AppConfig } from './config.js';
import { Fleet } from './fleet/fleet.js';
import { PiholeClient } from './pihole/client.js';
import type { Ctx } from './routes/context.js';
import { dnsRouter } from './routes/dns.js';
import { entriesRouter } from './routes/entries.js';
import { overviewRouter } from './routes/overview.js';
import { settingsRouter } from './routes/settings.js';
import { syncRouter } from './routes/sync.js';
import { SyncModule } from './sync/index.js';
import { BackupService } from './backups/service.js';
import { backupsRouter } from './routes/backups.js';
import { CompanionMonitor } from './companions/monitor.js';
import { companionsRouter } from './routes/companions.js';
import { queriesRouter } from './routes/queries.js';

export interface AppOptions {
  cfJwks?: JWTVerifyGetKey;
  // Kept across rebuilds (instance changes), so activity and sessions survive.
  audit?: AuditLog;
  sessions?: SessionManager;
  // The Sign-in and Instances pages; without it those routes don't exist.
  admin?: AdminApi;
  oidcTest?: OidcTestHooks;
  // Kept across rebuilds, so the stats history survives settings changes.
  companions?: CompanionMonitor;
}

export interface BuiltApp {
  app: Express;
  fleet: Fleet;
  sync: SyncModule;
  backups: BackupService;
  companions: CompanionMonitor;
  auth(): Auth;
  // Switches to a new sign-in configuration (same sessions) without
  // touching the fleet, sync or backups.
  replaceAuth(cfg: AppConfig): void;
}

export function createApp(cfg: AppConfig, opts: AppOptions = {}): BuiltApp {
  const fleet = new Fleet(
    cfg.instances.map(
      (i) => new PiholeClient(i, { timeoutMs: cfg.requestTimeoutMs, concurrency: cfg.limits.piholeConcurrency })
    ),
    { timeoutMs: cfg.limits.healthTimeoutSeconds * 1000, probeName: cfg.limits.healthProbeName }
  );
  const ctx: Ctx = { cfg, fleet, audit: opts.audit ?? new AuditLog(cfg.limits.auditLogSize) };
  // Routes and middleware go through `current`, so a sign-in change can
  // replace it while requests keep flowing.
  const authOpts = { cfJwks: opts.cfJwks, oidcTest: opts.oidcTest, managed: Boolean(opts.admin) };
  let current = { auth: new Auth(cfg, { ...authOpts, sessions: opts.sessions }) };
  const routerOf = new WeakMap<Auth, ReturnType<Auth['router']>>();
  const guardOf = new WeakMap<Auth, ReturnType<Auth['requireAuth']>>();
  const authRouter = (a: Auth) => {
    let r = routerOf.get(a);
    if (!r) routerOf.set(a, (r = a.router()));
    return r;
  };
  const authGuard = (a: Auth) => {
    let g = guardOf.get(a);
    if (!g) guardOf.set(a, (g = a.requireAuth()));
    return g;
  };
  const backups = new BackupService(cfg.backups, fleet, ctx.audit);
  backups.start();
  const sync = new SyncModule(cfg, fleet, ctx.audit, backups);
  const companions = opts.companions ?? new CompanionMonitor(cfg.companions);
  companions.start();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);
  app.use(securityHeaders(cfg));
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.use('/auth', (req, res, next) => {
    authRouter(current.auth)(req, res, next);
  });

  const api = express.Router();
  api.use(express.json({ limit: '2mb' }));
  api.use((req, res, next) => {
    void authGuard(current.auth)(req, res, next);
  });
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  // Optional parts that are set up, so the app shows their pages.
  api.get('/features', (_req, res) => {
    res.json({ companions: companions.configured });
  });
  api.use(overviewRouter(ctx));
  api.use(entriesRouter(ctx));
  api.use(dnsRouter(ctx));
  api.use(queriesRouter(ctx));
  api.use(settingsRouter(ctx));
  api.use(syncRouter(ctx, sync));
  api.use(backupsRouter(ctx, backups));
  api.use(companionsRouter(companions));
  if (opts.admin) api.use(adminRouter(opts.admin));
  api.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
  app.use('/api', api);

  serveSpa(app);
  app.use(errorHandler);

  return {
    app,
    fleet,
    sync,
    backups,
    companions,
    auth: () => current.auth,
    replaceAuth(next: AppConfig) {
      const old = current.auth;
      current = { auth: new Auth(next, { ...authOpts, sessions: old.sessions }) };
      old.retire();
    },
  };
}

export function securityHeaders(cfg: AppConfig) {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: cfg.cookieSecure ? [] : null,
      },
    },
    strictTransportSecurity: cfg.cookieSecure,
  });
}

// Static SPA (built by Vite into dist/web).
export function serveSpa(app: Express): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const webDir = join(here, '..', 'web');
  if (!existsSync(webDir)) return;
  app.use(express.static(webDir, { index: false, maxAge: '1h' }));
  app.get(/^\/(?!api\/|auth\/|setup\/).*/, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(join(webDir, 'index.html'));
  });
}

// Request bodies can hold passwords and secrets (sign-in, Sign-in and
// Instances pages), and body-parser errors carry the rejected body: log only
// safe fields, and answer parser errors with their own status.
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const e = (err ?? {}) as { type?: unknown; status?: unknown; message?: unknown; stack?: unknown };
  const parserError = typeof e.type === 'string' && typeof e.status === 'number' && e.status >= 400 && e.status < 500;
  if (parserError) {
    console.warn(`request rejected: ${req.method} ${req.path} ${String(e.status)} ${String(e.type)}`);
  } else {
    console.error(`request failed: ${req.method} ${req.path}: ${typeof e.stack === 'string' ? e.stack : String(e.message ?? err)}`);
  }
  if (res.headersSent) {
    res.end();
    return;
  }
  if (parserError) {
    res.status(e.status as number).json({ error: e.status === 413 ? 'Request too large' : 'Invalid request body' });
    return;
  }
  res.status(500).json({ error: 'Internal error' });
}
