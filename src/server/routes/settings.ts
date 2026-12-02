// Settings diff across instances, plus preview/apply of setting changes.
// Changes are applied one instance at a time with a health check in between.

import express, { type Router } from 'express';
import { z } from 'zod';
import type { InstanceResult, SettingsDiff } from '../../shared/types.js';
import { buildSettingsRows, flattenDetailedConfig, type FlatConfigItem, isSecretPath, mergeDeep, nestPath } from '../fleet/diff.js';
import { own } from '../../shared/safe.js';
import { checkInstances, type Ctx, instancesSchema, parseBody, userOf, wrap } from './context.js';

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
  instances: instancesSchema,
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

interface PlannedChange {
  path: string;
  from: unknown;
  to: unknown;
  restartsDns: boolean;
}

interface Plan {
  // instance → changes that actually change something
  perInstance: Record<string, PlannedChange[]>;
  errors: Record<string, string>;
  problems: string[];
}

export function settingsRouter(ctx: Ctx): Router {
  const r = express.Router();

  const readFlat = async (names?: string[]) => {
    const flat: Record<string, Map<string, FlatConfigItem>> = {};
    const errors: Record<string, string> = {};
    for (const res of await ctx.fleet.runAll(async (c) => (await c.getConfigDetailed()).config, names)) {
      if (res.ok) flat[res.instance] = flattenDetailedConfig(res.data);
      else errors[res.instance] = res.error;
    }
    return { flat, errors };
  };

  r.get('/settings', wrap(async (_req, res) => {
    const { flat, errors } = await readFlat();
    const body: SettingsDiff = {
      instances: ctx.fleet.names(),
      errors,
      rows: buildSettingsRows(ctx.fleet.names(), flat, ctx.cfg.settingsDiff.ignore),
    };
    res.json(body);
  }));

  const plan = async (changes: z.infer<typeof changeSchema>[], targets: string[]): Promise<Plan> => {
    const sources = changes.map((c) => c.fromInstance).filter((s): s is string => Boolean(s));
    const { flat, errors } = await readFlat([...new Set([...targets, ...sources])]);
    const problems: string[] = [];
    const flatOf = new Map(Object.entries(flat));
    const errorOf = new Map(Object.entries(errors));
    const planned = new Map<string, PlannedChange[]>(targets.map((t) => [t, []]));

    for (const ch of changes) {
      if (isSecretPath(ch.path)) {
        problems.push(`${ch.path} holds a secret and can't be copied or set from here.`);
        continue;
      }
      let value = ch.value;
      if (ch.fromInstance) {
        const src = flatOf.get(ch.fromInstance)?.get(ch.path);
        if (!src) {
          const why = errorOf.get(ch.fromInstance);
          problems.push(`${ch.path} not found on ${ch.fromInstance}${why ? ` (${why})` : ''}.`);
          continue;
        }
        value = src.value;
      }
      for (const t of targets) {
        if (t === ch.fromInstance) continue;
        const items = flatOf.get(t);
        if (!items) continue; // unreadable — reported in errors
        const cur = items.get(ch.path);
        if (!cur) {
          problems.push(`${ch.path} does not exist on ${t} (different Pi-hole version?).`);
          continue;
        }
        // Already the requested value: nothing to do, even if env-locked.
        if (JSON.stringify(cur.value) === JSON.stringify(value)) continue;
        if (cur.envLocked) {
          problems.push(`${ch.path} on ${t} is set by an environment variable (FTLCONF_…) and can't be changed via the API.`);
          continue;
        }
        planned.get(t)?.push({ path: ch.path, from: cur.value, to: value, restartsDns: cur.restartsDns });
      }
    }
    return { perInstance: Object.fromEntries(planned), errors, problems };
  };

  r.post('/settings/preview', wrap(async (req, res) => {
    const body = parseBody(previewSchema, req, res);
    if (!body) return;
    const sources = body.changes.map((c) => c.fromInstance).filter((s): s is string => Boolean(s));
    if (!checkInstances(ctx, [...(body.instances ?? []), ...sources], res)) return;
    const targets = body.instances ?? ctx.fleet.names();
    res.json(await plan(body.changes, targets));
  }));

  r.post('/settings/apply', wrap(async (req, res) => {
    const body = parseBody(applySchema, req, res);
    if (!body) return;
    const sources = body.changes.map((c) => c.fromInstance).filter((s): s is string => Boolean(s));
    if (!checkInstances(ctx, [...(body.instances ?? []), ...sources], res)) return;
    const targets = body.instances ?? ctx.fleet.names();
    // Plan, check against the approved preview and write while holding the
    // rolling lock, so a concurrent apply can't change the values in between.
    const outcome = await ctx.fleet.exclusive(async () => {
      const p = await plan(body.changes, targets);
      if (p.problems.length) {
        return { status: 409, body: { error: 'Some changes cannot be applied', problems: p.problems } };
      }
      if (planKey(body.expected) !== planKey(p.perInstance)) {
        return { status: 409, body: { error: 'The settings changed since the preview. Review the changes again.' } };
      }
      const plannedFor = (name: string) => own(p.perInstance, name) ?? [];
      const toChange = targets.filter((t) => plannedFor(t).length > 0);
      const results: InstanceResult[] = await ctx.fleet.runSequentialLocked(
        async (c) => {
          const changes = plannedFor(c.name);
          const patch = changes.reduce<Record<string, unknown>>((acc, ch) => mergeDeep(acc, nestPath(ch.path, ch.to)), {});
          await c.patchConfig(patch);
          return { changed: changes.map((ch) => ch.path) };
        },
        toChange,
        { healthCheck: true }
      );
      for (const t of targets) {
        const readError = own(p.errors, t);
        if (readError) results.push({ instance: t, ok: false, error: readError });
        else if (!toChange.includes(t)) results.push({ instance: t, ok: true, data: { changed: [] } });
      }
      ctx.audit.record(userOf(req), 'settings.apply', body.changes.map((c) => c.path).slice(0, 5).join(', '), results);
      return { status: 200, body: { results } };
    });
    res.status(outcome.status).json(outcome.body);
  }));

  return r;
}
