// API for the Sign-in, Instances, Backup settings and Unbound & dnsdist settings pages (under /api, so signed in and
// CSRF-checked). Responses never contain secrets.

import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import type { Session } from '../auth/session.js';
import { MIN_PASSWORD } from '../../shared/auth.js';
import { destinationIdSchema, scheduleSchema } from '../backups/config.js';
import { HEADER_NAME, labelPairsSchema } from '../companions/config.js';
import { DEFAULT_ALLOWLIST_CLAIM } from '../config.js';
import { parseBody } from '../routes/context.js';
import { API_SCOPES } from '../../shared/api.js';
import { scopesSchema, tokenNameSchema, tokenSitesSchema } from '../api/tokens.js';
import { siteIdSchema } from '../sites.js';
import { AdminError, type AdminApi } from './api.js';

const CF_HEADER = 'cf-access-jwt-assertion';

const localSchema = z.object({
  username: z.string().trim().min(1).max(100),
  password: z.string().min(MIN_PASSWORD, `Use at least ${MIN_PASSWORD} characters`).max(1000).optional(),
  currentPassword: z.string().max(1000).optional(),
});

const list = z.array(z.string().trim().min(1).max(320)).max(500);

const oidcSchema = z.object({
  issuer: z.string().trim().url().max(2000),
  clientId: z.string().trim().min(1).max(500),
  clientSecret: z.string().min(1).max(4000).optional(),
  scopes: z.string().trim().min(1).max(500),
  label: z.string().trim().min(1).max(100),
  allowedEmails: list,
  allowedGroups: list,
  groupsClaim: z.string().trim().min(1).max(200),
  acceptStringEmailVerified: z.boolean(),
  allowlistClaim: z.string().trim().min(1).max(200).default(DEFAULT_ALLOWLIST_CLAIM),
  allowEveryone: z.boolean(),
});

const cfSchema = z.object({
  teamDomain: z.string().trim().min(1).max(300),
  aud: z.string().trim().min(1).max(300),
});

const instanceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^|,]+$/, 'Names cannot contain | or ,'),
  url: z.string().trim().url().max(2000),
  password: z.string().max(1000).optional(),
  insecureTls: z.boolean(),
  dnsAddress: z.string().trim().max(300).optional(),
  site: siteIdSchema.optional(),
});

// An empty secret field means "keep the stored one".
const secret = z
  .string()
  .max(4000)
  .optional()
  .transform((v) => (v === '' ? undefined : v));

const httpUrl = z
  .string()
  .trim()
  .url()
  .max(2000)
  .refine((u) => /^https?:\/\//i.test(u), 'Use an http:// or https:// URL');

function withoutUserinfo(u: string): boolean {
  try {
    const url = new URL(u);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

const destinationSchema = z.discriminatedUnion('type', [
  z.object({ id: destinationIdSchema, type: z.literal('local'), path: z.string().trim().min(1).max(1000) }),
  z.object({
    id: destinationIdSchema,
    type: z.literal('s3'),
    endpoint: z
      .union([httpUrl.refine(withoutUserinfo, 'Put the keys in their own fields, not in the endpoint URL'), z.literal('')])
      .optional()
      .transform((v) => v || undefined),
    region: z.string().trim().max(100),
    bucket: z.string().trim().min(1).max(255),
    prefix: z.string().trim().max(500),
    accessKeyId: secret,
    secretAccessKey: secret,
    forcePathStyle: z.boolean(),
    insecureTls: z.boolean(),
  }),
  z.object({
    id: destinationIdSchema,
    type: z.literal('webdav'),
    // Credentials in the URL would be shown back on the page.
    url: httpUrl.refine(withoutUserinfo, 'Put the username and password in their own fields, not in the URL'),
    username: z.string().trim().max(500).optional(),
    password: secret,
    insecureTls: z.boolean(),
  }),
]);

const keep = z.number().int().min(1).max(100_000);

const policySchema = z.object({
  schedule: scheduleSchema.optional(),
  instances: z.array(z.string().trim().min(1).max(64)).max(500).optional(),
  retention: z
    .object({
      keepLast: keep.optional(),
      keepDays: z.number().int().min(1).max(36_500).nullable().optional(),
      keepPreSync: keep.optional(),
    })
    .optional(),
});

// Companion endpoints and the Prometheus server. Credentials are values (never
// file paths: those would let the page send any server file as a header).
const companionTargetSchema = z.object({
  url: httpUrl.refine(withoutUserinfo, 'Put credentials in their own fields, not in the URL'),
  auth: z.discriminatedUnion('type', [
    z.object({ type: z.literal('none') }),
    z.object({ type: z.literal('header'), header: z.string().trim().regex(HEADER_NAME, 'Not a valid header name').max(200), value: secret }),
    z.object({ type: z.literal('basic'), username: z.string().trim().min(1).max(500), password: secret }),
  ]),
  insecureTls: z.boolean(),
});

const companionSchema = z.object({
  // `.` and `..` would be read as path segments in the endpoint's URL.
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((n) => n !== '.' && n !== '..', 'Choose another name'),
  kind: z.enum(['unbound', 'dnsdist']),
  instances: z.array(z.string().trim().min(1).max(64)).max(500),
  source: z.discriminatedUnion('type', [
    companionTargetSchema.extend({ type: z.literal('scrape') }),
    z.object({ type: z.literal('prometheus'), labels: labelPairsSchema }),
  ]),
});

const tokenSchema = z.object({
  name: tokenNameSchema,
  scopes: scopesSchema,
  expiresInDays: z.number().int().min(1).max(3650).nullable(),
  sites: tokenSitesSchema.optional(),
});

const tokenRevisionSchema = z.object({ revision: z.string().min(1).max(64) });
const tokenUpdateSchema = tokenRevisionSchema.extend({
  name: tokenNameSchema,
  scopes: scopesSchema,
  sites: tokenSitesSchema.optional(),
  confirmed: z
    .object({ scopes: z.array(z.enum(API_SCOPES)), sites: z.union([z.literal('all'), z.array(z.string().max(64)).max(500)]) })
    .optional(),
});

type Handler = (req: Request, res: Response, session: Session) => Promise<void>;

function handle(fn: Handler) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.session) {
        res.status(401).json({ error: 'Not signed in' });
        return;
      }
      await fn(req, res, req.session);
    } catch (err) {
      if (err instanceof AdminError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      next(err);
    }
  };
}

export function adminRouter(admin: AdminApi): Router {
  const r = express.Router();
  const ok = (res: Response) => {
    res.json({ ok: true });
  };

  r.get('/admin/auth', handle(async (req, res) => {
    const via = {
      forwardedFor: req.get('x-forwarded-for') !== undefined,
      forwardedHttps: req.get('x-forwarded-proto')?.split(',')[0]?.trim() === 'https',
    };
    res.json(await admin.authView(req.get(CF_HEADER), via));
  }));

  r.put('/admin/auth/local', handle(async (req, res, s) => {
    const body = parseBody(localSchema, req, res);
    if (!body) return;
    await admin.saveLocal(body, s);
    ok(res);
  }));
  r.delete('/admin/auth/local', handle(async (_req, res, s) => {
    await admin.removeLocal(s);
    ok(res);
  }));

  r.put('/admin/auth/oidc', handle(async (req, res, s) => {
    const body = parseBody(oidcSchema, req, res);
    if (!body) return;
    await admin.saveOidc(body, s);
    ok(res);
  }));
  r.delete('/admin/auth/oidc/pending', handle(async (_req, res) => {
    admin.cancelOidc();
    ok(res);
  }));
  r.delete('/admin/auth/oidc', handle(async (_req, res, s) => {
    await admin.removeOidc(s);
    ok(res);
  }));

  r.put('/admin/auth/cfaccess', handle(async (req, res, s) => {
    const body = parseBody(cfSchema, req, res);
    if (!body) return;
    await admin.saveCfAccess(body, req.get(CF_HEADER), s);
    ok(res);
  }));
  r.delete('/admin/auth/cfaccess', handle(async (_req, res, s) => {
    await admin.removeCfAccess(s);
    ok(res);
  }));

  r.put('/admin/auth/nologin', handle(async (req, res, s) => {
    const body = parseBody(z.object({ enabled: z.boolean() }), req, res);
    if (!body) return;
    await admin.setNoLogin(body.enabled, s);
    ok(res);
  }));

  r.get('/admin/instances', handle(async (_req, res) => {
    res.json(admin.instances());
  }));
  r.post('/admin/instances/test', handle(async (req, res) => {
    const body = parseBody(instanceSchema, req, res);
    if (!body) return;
    await admin.testInstance(body);
    ok(res);
  }));
  r.post('/admin/instances', handle(async (req, res, s) => {
    const body = parseBody(instanceSchema, req, res);
    if (!body) return;
    await admin.addInstance(body, s);
    ok(res);
  }));
  r.put('/admin/instances/:name', handle(async (req, res, s) => {
    const body = parseBody(instanceSchema, req, res);
    if (!body) return;
    await admin.updateInstance(String(req.params.name), body, s);
    ok(res);
  }));
  r.delete('/admin/instances/:name', handle(async (req, res, s) => {
    await admin.removeInstance(String(req.params.name), s);
    ok(res);
  }));

  r.get('/admin/backups', handle(async (_req, res) => {
    res.json(admin.backupSettings());
  }));
  r.post('/admin/backups/destinations/test', handle(async (req, res) => {
    const body = parseBody(destinationSchema, req, res);
    if (!body) return;
    await admin.testBackupDestination(body);
    ok(res);
  }));
  // Testing changed settings of a stored destination: credentials left out
  // are the stored ones.
  r.post('/admin/backups/destinations/:id/test', handle(async (req, res) => {
    const body = parseBody(destinationSchema, req, res);
    if (!body) return;
    await admin.testBackupDestination(body, String(req.params.id));
    ok(res);
  }));
  r.post('/admin/backups/destinations', handle(async (req, res, s) => {
    const body = parseBody(destinationSchema, req, res);
    if (!body) return;
    await admin.addBackupDestination(body, s);
    ok(res);
  }));
  r.put('/admin/backups/destinations/:id', handle(async (req, res, s) => {
    const body = parseBody(destinationSchema, req, res);
    if (!body) return;
    await admin.updateBackupDestination(String(req.params.id), body, s);
    ok(res);
  }));
  r.delete('/admin/backups/destinations/:id', handle(async (req, res, s) => {
    await admin.removeBackupDestination(String(req.params.id), s);
    ok(res);
  }));
  r.put('/admin/backups/builtin', handle(async (req, res, s) => {
    const body = parseBody(z.object({ enabled: z.boolean() }), req, res);
    if (!body) return;
    await admin.setBuiltInDestination(body.enabled, s);
    ok(res);
  }));
  r.put('/admin/backups/settings', handle(async (req, res, s) => {
    const body = parseBody(policySchema, req, res);
    if (!body) return;
    await admin.saveBackupPolicy(body, s);
    ok(res);
  }));

  r.get('/admin/companions', handle(async (_req, res) => {
    res.json(admin.companionSettings());
  }));
  r.post('/admin/companions/endpoints/test', handle(async (req, res) => {
    const body = parseBody(companionSchema, req, res);
    if (!body) return;
    await admin.testCompanion(body);
    ok(res);
  }));
  // Testing changed settings of a stored endpoint: credentials left out are
  // the stored ones.
  r.post('/admin/companions/endpoints/:name/test', handle(async (req, res) => {
    const body = parseBody(companionSchema, req, res);
    if (!body) return;
    await admin.testCompanion(body, String(req.params.name));
    ok(res);
  }));
  r.post('/admin/companions/endpoints', handle(async (req, res, s) => {
    const body = parseBody(companionSchema, req, res);
    if (!body) return;
    await admin.addCompanion(body, s);
    ok(res);
  }));
  r.put('/admin/companions/endpoints/:name', handle(async (req, res, s) => {
    const body = parseBody(companionSchema, req, res);
    if (!body) return;
    await admin.updateCompanion(String(req.params.name), body, s);
    ok(res);
  }));
  r.delete('/admin/companions/endpoints/:name', handle(async (req, res, s) => {
    await admin.removeCompanion(String(req.params.name), s);
    ok(res);
  }));
  r.get('/admin/companions/prometheus/status', handle(async (_req, res) => {
    res.json(await admin.prometheusStatus());
  }));
  r.post('/admin/companions/prometheus/test', handle(async (req, res) => {
    const body = parseBody(companionTargetSchema, req, res);
    if (!body) return;
    await admin.testPrometheus(body);
    ok(res);
  }));
  r.put('/admin/companions/prometheus', handle(async (req, res, s) => {
    const body = parseBody(companionTargetSchema, req, res);
    if (!body) return;
    await admin.savePrometheus(body, s);
    ok(res);
  }));
  r.delete('/admin/companions/prometheus', handle(async (_req, res, s) => {
    await admin.removePrometheus(s);
    ok(res);
  }));

  // API tokens: managed with a session only, never with a token.
  r.get('/admin/tokens', handle(async (_req, res) => {
    res.json(admin.apiTokens());
  }));
  r.post('/admin/tokens', handle(async (req, res, s) => {
    const body = parseBody(tokenSchema, req, res);
    if (!body) return;
    res.status(201).json(await admin.createApiToken(body, s));
  }));
  r.put('/admin/tokens/:name', handle(async (req, res, s) => {
    const body = parseBody(tokenUpdateSchema, req, res);
    if (!body) return;
    await admin.updateApiToken(String(req.params.name), body, s);
    ok(res);
  }));
  r.post('/admin/tokens/:name/replace', handle(async (req, res, s) => {
    const body = parseBody(tokenRevisionSchema, req, res);
    if (!body) return;
    res.set('Cache-Control', 'no-store');
    res.json(await admin.replaceApiToken(String(req.params.name), body.revision, s));
  }));
  r.delete('/admin/tokens/:name', handle(async (req, res, s) => {
    await admin.removeApiToken(String(req.params.name), s);
    ok(res);
  }));

  return r;
}
