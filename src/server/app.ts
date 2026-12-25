import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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
import { type Ctx, wrap } from './routes/context.js';
import { VersionChecker } from './version.js';
import { dnsRouter } from './routes/dns.js';
import { entriesRouter } from './routes/entries.js';
import { overviewRouter } from './routes/overview.js';
import { settingsRouter } from './routes/settings.js';
import { sitesRouter } from './routes/sites.js';
import { syncRouter } from './routes/sync.js';
import { SyncModule } from './sync/index.js';
import { BackupService } from './backups/service.js';
import { backupsRouter } from './routes/backups.js';
import { CompanionMonitor } from './companions/monitor.js';
import { companionsRouter } from './routes/companions.js';
import { queriesRouter } from './routes/queries.js';
import { logsRouter } from './routes/logs.js';
import { networkRouter } from './routes/network.js';
import { systemRouter } from './routes/system.js';
import { searchRouter } from './routes/search.js';
import { ApiRegistry, documented } from './api/registry.js';
import { buildOpenApi } from './api/openapi.js';
import { type ApiTokenConfig, TokenStore } from './api/tokens.js';
import { API_TOKEN_PREFIX } from '../shared/api.js';

declare module 'express-serve-static-core' {
  interface Request {
    // Set on /api/v1 requests: the API token they carry.
    apiToken?: ApiTokenConfig;
  }
}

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
  // Kept across rebuilds; built from the configuration when not given.
  tokens?: TokenStore;
  // Kept across rebuilds, so GitHub isn't asked again.
  version?: VersionChecker;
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
  const backups = new BackupService(cfg.backups, fleet, ctx.audit, () => cfg.sites.implied());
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

  // The routes both the app (/api, with a session) and API tokens (/api/v1)
  // use. Only those registered with their scope are reachable with a token.
  const registry = new ApiRegistry();
  const features = express.Router();
  // Optional parts that are set up, so the app shows their pages.
  documented(features, registry, 'Overview').get('/features', { scope: 'read', summary: 'Optional parts that are set up' }, (_req, res) => {
    res.json({ companions: companions.configured });
  });
  const version = opts.version ?? new VersionChecker(cfg.build);
  documented(features, registry, 'Overview').get('/version', { scope: 'read', summary: 'The version of this app, and whether GitHub has a newer one' }, wrap(async (_req, res) => {
    res.json(await version.view());
  }));
  const shared = [
    features,
    overviewRouter(ctx, registry),
    entriesRouter(ctx, registry),
    dnsRouter(ctx, registry),
    queriesRouter(ctx, registry),
    logsRouter(ctx, registry),
    networkRouter(ctx, registry),
    systemRouter(ctx, registry),
    searchRouter(ctx, registry),
    settingsRouter(ctx, registry),
    syncRouter(ctx, sync, registry),
    backupsRouter(ctx, backups, registry),
    companionsRouter(ctx, companions, registry),
    ...(opts.admin ? [sitesRouter(ctx, opts.admin, registry)] : []),
  ];
  const openApi = buildOpenApi(registry);
  const tokens = opts.tokens ?? new TokenStore(cfg.apiTokens);
  const notFound = (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  };

  // Before /api, which would otherwise take these requests.
  const v1 = express.Router();
  v1.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    tokenGuard(tokens, registry)(req, res, next);
  });
  v1.use(express.json({ limit: '2mb' }));
  v1.get('/openapi.json', (_req, res) => {
    res.json(openApi);
  });
  for (const router of shared) v1.use(router);
  v1.use(notFound);
  app.use('/api/v1', v1);

  const api = express.Router();
  // Signed in first: strangers can't make the app read large bodies.
  api.use((req, res, next) => {
    void authGuard(current.auth)(req, res, next);
  });
  api.use(express.json({ limit: '2mb' }));
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  // For the API docs page.
  api.get('/openapi.json', (_req, res) => {
    res.json(openApi);
  });
  for (const router of shared) api.use(router);
  if (opts.admin) api.use(adminRouter(opts.admin));
  api.use(notFound);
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

// /api/v1: an API token (Authorization: Bearer pft_…) is the only way in. No
// cookies are read or set, so no CSRF token is needed. A token reaches only
// the registered routes its scopes allow; the admin pages' routes aren't
// mounted here at all.
function tokenGuard(tokens: TokenStore, registry: ApiRegistry) {
  const refuse = (res: Response, status: 401 | 403, error: string) => {
    if (status === 401) res.set('WWW-Authenticate', 'Bearer');
    res.status(status).json({ error });
  };
  return (req: Request, res: Response, next: NextFunction): void => {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.get('authorization') ?? '');
    const value = m?.[1];
    if (!value?.startsWith(API_TOKEN_PREFIX)) {
      refuse(res, 401, `Send an API token: Authorization: Bearer ${API_TOKEN_PREFIX}…`);
      return;
    }
    const checked = tokens.check(value);
    if (!checked.ok) {
      refuse(res, 401, checked.reason === 'expired' ? 'This API token has expired' : 'Unknown API token');
      return;
    }
    req.apiToken = checked.token;
    if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/openapi.json') {
      next();
      return;
    }
    const route = registry.match(req.method, req.path);
    if (!route) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (!checked.token.scopes.includes(route.scope)) {
      refuse(res, 403, `This API token lacks the "${route.scope}" scope this route needs`);
      return;
    }
    next();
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
  const files = express.static(webDir, {
    index: false,
    maxAge: '1h',
    setHeaders: (res, path) => {
      if (basename(path) === 'index.html') res.setHeader('Cache-Control', 'no-store');
    },
  });
  app.use(files);
  // Every other path is a page of the app.
  app.get(/^\/(?!api\/|auth\/|setup\/).*/, (req, res, next) => {
    req.url = '/index.html';
    files(req, res, next);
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
