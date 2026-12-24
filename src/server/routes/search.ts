// Search Lists: which allow/deny entries, regexes and adlists match a domain,
// on every instance (Pi-hole's Tools → Search Lists).

import express, { type Router } from 'express';
import { z } from 'zod';
import { setOwn } from '../../shared/safe.js';
import type { InstanceListSearch, ListSearchResult } from '../../shared/types.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { instanceSearch } from '../fleet/search.js';
import { type Ctx, readable, wrap } from './context.js';

// Pi-hole's own upper limit for N.
const MAX_LIMIT = 10_000;

const flag = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const querySchema = z.object({
  // One path segment on Pi-hole's side; `%` would also be a wildcard in its
  // partial (LIKE) search.
  domain: z
    .string({ error: 'Enter a domain' })
    .trim()
    .min(1, 'Enter a domain')
    .max(255)
    .regex(/^[^\s/\\?#%]*$/, 'Enter a domain without spaces or / \\ ? # %'),
  partial: flag,
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(20),
});

export function searchRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Search lists');

  api.get(
    '/search',
    {
      scope: 'read',
      summary: 'The allow/deny entries, regexes and adlists of each instance that match a domain',
      query: [
        { name: 'domain', description: 'The domain to look up.', required: true },
        { name: 'partial', description: 'true to also find entries that contain the domain. Default false.' },
        { name: 'limit', description: `Matches of each kind per instance, 1 to ${MAX_LIMIT}. Default 20.` },
      ],
      bySite: true,
    },
    wrap(async (req, res) => {
      const parsed = querySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid request',
          issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        });
        return;
      }
      const { domain, partial, limit } = parsed.data;
      const names = readable(ctx, req, res);
      if (!names) return;

      const results = await ctx.fleet.runAll(async (c) => {
        const [search, groups] = await Promise.all([c.searchLists(domain, { partial, limit }), c.getGroups()]);
        return instanceSearch(c.name, search, groups);
      }, names);

      const instances: InstanceListSearch[] = [];
      const errors: Record<string, string> = {};
      for (const x of results) {
        if (x.ok) instances.push(x.data);
        else setOwn(errors, x.instance, x.error);
      }
      const body: ListSearchResult = { domain, partial, limit, instances, errors };
      res.json(body);
    })
  );

  return r;
}
