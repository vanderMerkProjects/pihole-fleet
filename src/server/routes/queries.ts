// Query log: the newest queries of one or more instances, merged, with
// Pi-hole's filters and paging back to older queries.

import express, { type Router } from 'express';
import { z } from 'zod';
import { setOwn } from '../../shared/safe.js';
import type { QueryLogPage } from '../../shared/types.js';
import { filterParams, type InstancePage, mergePages, mergeSuggestions, parseQueries } from '../fleet/queries.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { checkInstances, type Ctx, instancesSchema, parseBody, wrap } from './context.js';

const filter = z.string().trim().max(255).optional();

const bodySchema = z.object({
  instances: instancesSchema,
  limit: z.number().int().min(1).max(500).default(100),
  filters: z
    .object({ domain: filter, client: filter, status: filter, type: filter, upstream: filter })
    .default({}),
  page: z
    .array(
      z.object({
        instance: z.string().min(1),
        cursor: z.number().int().min(1),
      })
    )
    .max(200)
    .optional(),
});

export function queriesRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Query log');

  api.post(
    '/queries',
    {
      scope: 'read',
      summary: 'The newest queries of the selected instances, merged, with filters',
      description: 'For older queries, send the `next` value of the previous answer as `page`.',
      body: bodySchema,
    },
    wrap(async (req, res) => {
    const body = parseBody(bodySchema, req, res);
    if (!body || !checkInstances(ctx, body.instances, res)) return;
    const positions = body.page ? new Map(body.page.map((p) => [p.instance, p])) : null;
    if (positions && !checkInstances(ctx, [...positions.keys()], res)) return;

    // Fleet order, so ties between instances always fall the same way. An
    // older page only reads the instances that still have queries left.
    const wanted = new Set(body.instances ?? ctx.fleet.names());
    const names = ctx.fleet.names().filter((n) => wanted.has(n) && (!positions || positions.has(n)));
    const params = filterParams(body.filters);
    const limit = body.limit;

    const results = await ctx.fleet.runAll(async (c) => {
      const pos = positions?.get(c.name);
      const answer = await c.getQueries({ ...params, length: limit, cursor: pos?.cursor });
      const { rows, cursor } = parseQueries(c.name, answer);
      return { instance: c.name, rows, cursor: pos ? pos.cursor : cursor, requested: limit };
    }, names);

    const pages: InstancePage[] = [];
    const errors: Record<string, string> = {};
    for (const x of results) {
      if (x.ok) pages.push(x.data);
      else setOwn(errors, x.instance, x.error);
    }
    // Older queries come from every instance or from none: showing the others
    // first would put the failed one's queries out of order once it answers.
    // The newest page simply leaves a failed instance out; a refresh retries.
    if (body.page && Object.keys(errors).length > 0) {
      const page: QueryLogPage = { rows: [], next: body.page, errors };
      res.json(page);
      return;
    }
    const merged = mergePages(pages, limit);
    const page: QueryLogPage = { rows: merged.rows, next: merged.positions.length ? merged.positions : null, errors };
    res.json(page);
  }));

  api.get('/queries/suggestions', { scope: 'read', summary: 'Values for the query log filters' }, wrap(async (_req, res) => {
    const results = await ctx.fleet.runAll((c) => c.getQuerySuggestions());
    res.json(mergeSuggestions(results.flatMap((x) => (x.ok ? [x.data] : []))));
  }));

  return r;
}
