import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { AuditLog } from '../audit.js';
import type { AppConfig } from '../config.js';
import type { Fleet } from '../fleet/fleet.js';
import type { SiteConfig } from '../sites.js';

export interface Ctx {
  cfg: AppConfig;
  fleet: Fleet;
  audit: AuditLog;
}

// An explicit list must name at least one: an empty
// selection is a mistake to report, never a silent "everything".
export const instancesSchema = z
  .array(z.string().min(1))
  .min(1, 'Select at least one instance')
  .optional();

export function userOf(req: Request): string {
  if (req.session) return req.session.u;
  return req.apiToken ? `token:${req.apiToken.name}` : 'unknown';
}

// Validates the body with zod; responds 400 on failure.
export function parseBody<T extends z.ZodType>(schema: T, req: Request, res: Response): z.infer<T> | null {
  const r = schema.safeParse(req.body);
  if (!r.success) {
    res.status(400).json({ error: 'Invalid request', issues: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    return null;
  }
  return r.data;
}

// The sites an API token is limited to; null when the caller may use all of
// them. A token saved without sites belongs to the original site.
function tokenSites(ctx: Ctx, req: Request): string[] | null {
  const { sites } = ctx.cfg;
  const token = req.apiToken;
  if (!token || token.sites === 'all') return null;
  // A named site is a limit even when it is not (or no longer) there.
  return token.sites ?? (sites.limited ? [sites.originalId] : null);
}

export const isLimited = (ctx: Ctx, req: Request): boolean => tokenSites(ctx, req) !== null;

export function visibleSites(ctx: Ctx, req: Request): SiteConfig[] {
  const allowed = tokenSites(ctx, req);
  return ctx.cfg.sites.list.filter((s) => !allowed || allowed.includes(s.id));
}

// The instances the caller may see and use. Unassigned ones are out of reach
// for a token limited to sites.
export function visible(ctx: Ctx, req: Request): string[] {
  const allowed = tokenSites(ctx, req);
  if (!allowed) return ctx.fleet.names();
  return ctx.fleet.names().filter((n) => {
    const site = ctx.cfg.sites.of(n);
    return site !== null && allowed.includes(site);
  });
}

export const allVisible = (ctx: Ctx, req: Request, names: string[]): boolean => {
  const known = new Set(visible(ctx, req));
  return names.every((n) => known.has(n));
};

// The members of the named sites (ids or names); responds 400 for a site
// that doesn't exist or that the caller may not use.
function membersOf(ctx: Ctx, req: Request, refs: string[], res: Response): string[] | null {
  const usable = visibleSites(ctx, req);
  const chosen = new Set<string>();
  for (const ref of refs) {
    const site = ctx.cfg.sites.find(ref);
    if (!site || !usable.includes(site)) {
      res.status(400).json({ error: `Unknown site: ${ref}`, sites: siteChoices(ctx, req) });
      return null;
    }
    chosen.add(site.id);
  }
  return ctx.fleet.names().filter((n) => chosen.has(ctx.cfg.sites.of(n) ?? ''));
}

const siteChoices = (ctx: Ctx, req: Request) =>
  visibleSites(ctx, req).map((s) => ({ id: s.id, name: s.name, instances: ctx.cfg.sites.members(s.id) }));

// The instances a read covers: those of `?site=` (several separated by
// commas), else every one the caller may see. Null when it responded.
export function readable(ctx: Ctx, req: Request, res: Response): string[] | null {
  const raw = req.query.site;
  if (raw === undefined) return visible(ctx, req);
  const refs = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => (typeof v === 'string' ? v.split(',') : []))
    .map((v) => v.trim())
    .filter(Boolean);
  if (!refs.length) {
    res.status(400).json({ error: 'Name at least one site', sites: siteChoices(ctx, req) });
    return null;
  }
  return membersOf(ctx, req, refs, res);
}

// Where a change goes: `instances`, or every instance of `site`.
export const targetFields = {
  instances: instancesSchema.describe('Instance names. Give these or `site`; required once there are several sites.'),
  site: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe('A site (id or name), or several: all of its instances. Give this or `instances`.'),
  crossSite: z
    .boolean()
    .default(false)
    .describe('Must be true for a change that touches more than one site or copies from one site to another.'),
};

export interface TargetInput {
  instances?: string[] | undefined;
  site?: string | string[] | undefined;
  crossSite: boolean;
}

// The instances a change applies to, or null when it responded. With several
// sites a request must say where it goes, and one that spans sites must say
// so too: nothing reaches another site by leaving a field out.
export function resolveTargets(
  ctx: Ctx,
  req: Request,
  body: TargetInput,
  res: Response,
  // sources: instances the change copies from. spanning: more than one site
  // is fine, because nothing changes on the instances.
  opts: { sources?: string[]; spanning?: boolean } = {}
): string[] | null {
  const { sites } = ctx.cfg;
  const sources = opts.sources ?? [];
  if (!checkInstances(ctx, req, [...(body.instances ?? []), ...sources], res)) return null;
  let targets: string[];
  if (body.instances && body.site !== undefined) {
    res.status(400).json({ error: 'Give either instances or site, not both' });
    return null;
  }
  if (body.instances) {
    targets = [...new Set(body.instances)];
  } else if (body.site !== undefined) {
    const members = membersOf(ctx, req, [body.site].flat(), res);
    if (!members) return null;
    if (!members.length) {
      res.status(400).json({ error: 'This site has no instances' });
      return null;
    }
    targets = members;
  } else if (sites.several) {
    res.status(400).json({
      error: 'There are several sites: name the site or the instances this is for.',
      sites: siteChoices(ctx, req),
    });
    return null;
  } else {
    // Not simply all: a token may be limited to a site that is gone.
    targets = visible(ctx, req);
    if (!targets.length) {
      res.status(400).json({ error: 'There are no instances to change' });
      return null;
    }
  }
  const involved = [...new Set([...sources, ...targets])];
  if (!opts.spanning && !body.crossSite && sites.spans(involved)) {
    res.status(400).json({
      error: `This involves more than one site: ${sites.describe(involved)}. Set crossSite to true if that is intended.`,
    });
    return null;
  }
  return targets;
}

// Rejects instance names that are unknown, or outside the sites of the
// caller's API token, with 400; returns false when it responded.
export function checkInstances(ctx: Ctx, req: Request, names: string[] | undefined, res: Response): boolean {
  const known = new Set(visible(ctx, req));
  const unknown = (names ?? []).filter((n) => !known.has(n));
  if (unknown.length) {
    const outside = isLimited(ctx, req) ? " (or outside this API token's sites)" : '';
    res.status(400).json({ error: `Unknown instance(s)${outside}: ${unknown.join(', ')}` });
    return false;
  }
  return true;
}

type Handler = (req: Request, res: Response) => Promise<void>;
export const wrap =
  (fn: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch(next);
  };

// Runs `fn` over items with at most `limit` in flight.
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Map<number, R>();
  const queue = items.entries();
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let n = queue.next(); !n.done; n = queue.next()) {
      const [idx, item] = n.value;
      results.set(idx, await fn(item));
    }
  });
  await Promise.all(workers);
  return items.map((_, idx) => results.get(idx) as R);
}
