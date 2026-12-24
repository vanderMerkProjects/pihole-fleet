// Settings diff across instances, plus preview/apply of setting changes.
// Changes are applied one instance at a time with a health check in between.

import express, { type Router } from 'express';
import { z } from 'zod';
import type { SettingsDiff } from '../../shared/types.js';
import { buildSettingsRows } from '../fleet/diff.js';
import { applySettingsPlanLocked, planSettings, readFlatConfig } from '../fleet/settings.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { type Ctx, parseBody, readable, resolveTargets, targetFields, userOf, wrap } from './context.js';

// Never let a request-supplied path walk into object internals.
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

// "topic.key[.key…]": at least two segments of letters, digits and _.
function validSettingPath(p: string): boolean {
  const segs = p.split('.');
  return segs.length >= 2 && segs.every((seg) => /^\w+$/.test(seg) && !FORBIDDEN_SEGMENTS.has(seg));
}

const changeSchema = z
  .object({
    path: z
      .string()
      .max(200)
      .refine(validSettingPath, 'Invalid setting path'),
    // Either an explicit value, or copy the value from another instance.
    value: z.unknown().optional(),
    fromInstance: z.string().optional(),
  })
  .refine((c) => (c.value !== undefined) !== (c.fromInstance !== undefined), {
    message: 'Give either value or fromInstance',
  });

const previewSchema = z.object({
  changes: z.array(changeSchema).min(1).max(200),
  ...targetFields,
});

// Apply must carry the preview the user approved (instance → [{path, from,
// to}]); it refuses to run if the current plan differs from it.
const applySchema = previewSchema.extend({
  expected: z.record(z.string(), z.array(z.object({ path: z.string(), from: z.unknown(), to: z.unknown() }))),
});

function planKey(perInstance: Record<string, { path: string; from: unknown; to: unknown }[]>): string {
  const norm = Object.entries(perInstance)
    .filter(([, list]) => list.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([i, list]) => [i, [...list].sort((x, y) => x.path.localeCompare(y.path)).map((c) => [c.path, c.from, c.to])]);
  return JSON.stringify(norm);
}

export function settingsRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Settings');

  api.get('/settings', { scope: 'read', summary: 'Pi-hole settings compared within each site (secrets redacted), with the upstream DNS providers Pi-hole suggests', bySite: true }, wrap(async (req, res) => {
    const names = readable(ctx, req, res);
    if (!names) return;
    const { flat, errors, dnsServers } = await readFlatConfig(ctx.fleet, names);
    const body: SettingsDiff = {
      instances: names,
      errors,
      rows: buildSettingsRows(names, flat, ctx.cfg.settingsDiff.ignore, ctx.cfg.sites.compareGroups(names)),
      dnsServers,
    };
    res.json(body);
  }));

  api.post('/settings/preview', { scope: 'read', summary: 'Preview setting changes: what would change on each instance', body: previewSchema }, wrap(async (req, res) => {
    const body = parseBody(previewSchema, req, res);
    if (!body) return;
    const sources = body.changes.map((c) => c.fromInstance).filter((s): s is string => Boolean(s));
    const targets = resolveTargets(ctx, req, body, res, { sources });
    if (!targets) return;
    res.json(await planSettings(ctx.fleet, body.changes, targets));
  }));

  api.post(
    '/settings/apply',
    {
      scope: 'settings',
      summary: 'Apply setting changes, one instance at a time',
      description: 'Send the preview\'s per-instance changes as `expected`; the apply is refused (409) when the plan changed since.',
      body: applySchema,
    },
    wrap(async (req, res) => {
    const body = parseBody(applySchema, req, res);
    if (!body) return;
    const sources = body.changes.map((c) => c.fromInstance).filter((s): s is string => Boolean(s));
    const targets = resolveTargets(ctx, req, body, res, { sources });
    if (!targets) return;
    // Plan, check against the approved preview and write while holding the
    // rolling lock, so a concurrent apply can't change the values in between.
    const outcome = await ctx.fleet.exclusive(async () => {
      const p = await planSettings(ctx.fleet, body.changes, targets);
      if (p.problems.length) {
        return { status: 409, body: { error: 'Some changes cannot be applied', problems: p.problems } };
      }
      if (planKey(body.expected) !== planKey(p.perInstance)) {
        return { status: 409, body: { error: 'The settings changed since the preview. Review the changes again.' } };
      }
      const results = await applySettingsPlanLocked(ctx.fleet, p, targets);
      ctx.audit.record(userOf(req), 'settings.apply', body.changes.map((c) => c.path).slice(0, 5).join(', '), results, sources);
      return { status: 200, body: { results } };
    });
    res.status(outcome.status).json(outcome.body);
  }));

  return r;
}
