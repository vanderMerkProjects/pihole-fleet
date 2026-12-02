import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { JWTVerifyGetKey } from 'jose';
import { AuditLog } from './audit.js';
import { Auth } from './auth/index.js';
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

export function createApp(
  cfg: AppConfig,
  opts: { cfJwks?: JWTVerifyGetKey } = {}
): { app: Express; fleet: Fleet; sync: SyncModule; backups: BackupService } {
  const fleet = new Fleet(
    cfg.instances.map(
      (i) => new PiholeClient(i, { timeoutMs: cfg.requestTimeoutMs, concurrency: cfg.limits.piholeConcurrency })
    ),
    { timeoutMs: cfg.limits.healthTimeoutSeconds * 1000, probeName: cfg.limits.healthProbeName }
  );
  const ctx: Ctx = { cfg, fleet, audit: new AuditLog(cfg.limits.auditLogSize) };
  const auth = new Auth(cfg, opts);
  const backups = new BackupService(cfg.backups, fleet, ctx.audit);
  backups.start();
  const sync = new SyncModule(cfg, fleet, ctx.audit, backups);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);
  app.use(
    helmet({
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
    })
  );
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.use('/auth', auth.router());

  const api = express.Router();
  api.use(express.json({ limit: '2mb' }));
  api.use(auth.requireAuth());
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(overviewRouter(ctx));
  api.use(entriesRouter(ctx));
  api.use(dnsRouter(ctx));
  api.use(settingsRouter(ctx));
  api.use(syncRouter(ctx, sync));
  api.use(backupsRouter(ctx, backups));
  api.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
  app.use('/api', api);

  // Static SPA (built by Vite into dist/web).
  const here = dirname(fileURLToPath(import.meta.url));
  const webDir = join(here, '..', 'web');
  if (existsSync(webDir)) {
    app.use(express.static(webDir, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/|auth\/).*/, (_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.sendFile(join(webDir, 'index.html'));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(500).json({ error: 'Internal error' });
  });

  return { app, fleet, sync, backups };
}
