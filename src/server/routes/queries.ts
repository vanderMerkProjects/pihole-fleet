// Query log: the newest queries of one or more instances, merged, with
// Pi-hole's filters and paging back to older queries.

import express, { type Router } from 'express';
import { z } from 'zod';
import { setOwn } from '../../shared/safe.js';
import type { QueryLogPage, QueryPosition } from '../../shared/types.js';
import { filterParams, type InstancePage, mergePages, mergeSuggestions, parseQueries } from '../fleet/queries.js';
import { checkInstances, type Ctx, instancesSchema, parseBody, wrap } from './context.js';

const filter = z.string().trim().max(255).optional();

const bodySchema = z.object({
  instances: instancesSchema,
  length: z.number().int().min(1).max(500).default(100),
  filters: z
    .object({ domain: filter, client: filter, status: filter, type: filter, upstream: filter })
    .default({}),
  page: z
    .array(
      z.object({
        instance: z.string().min(1),
        cursor: z.number().int().min(0),
        start: z.number().int().min(0).max(100_000_000),
      })
    )
    .max(200)
    .optional(),
});

export function queriesRouter(ctx: Ctx): Router {
  const r = express.Router();

  r.post('/queries', wrap(async (req, res) => {
    const body = parseBody(bodySchema, req, res);
    if (!body || !checkInstances(ctx, body.instances, res)) return;
    const positions = body.page ? new Map(body.page.map((p) => [p.instance, p])) : null;
    if (positions && !checkInstances(ctx, [...positions.keys()], res)) return;

    // Fleet order, so ties between instances always fall the same way. An
    // older page only reads the instances that still have queries left.
    const wanted = new Set(body.instances ?? ctx.fleet.names());
    const names = ctx.fleet.names().filter((n) => wanted.has(n) && (!positions || positions.has(n)));
    const params = filterParams(body.filters);

    const results = await ctx.fleet.runAll(async (c) => {
      const pos = positions?.get(c.name);
      const answer = await c.getQueries({ ...params, length: body.length, cursor: pos?.cursor, start: pos?.start });
      const { rows, cursor } = parseQueries(c.name, answer);
      // Later pages keep the first page's cursor: Pi-hole counts `start` from it.
      return { instance: c.name, rows, cursor: pos ? pos.cursor : cursor, start: pos?.start ?? 0, requested: body.length };
    }, names);

    const pages: InstancePage[] = [];
    const errors: Record<string, string> = {};
    const kept: QueryPosition[] = [];
    for (const x of results) {
      if (x.ok) {
        pages.push(x.data);
        continue;
      }
      setOwn(errors, x.instance, x.error);
      // Keep a failed instance's place, so loading more tries it again.
      const pos = positions?.get(x.instance);
      if (pos) kept.push(pos);
    }
    const merged = mergePages(pages, body.length);
    const next = [...merged.positions, ...kept];
    const page: QueryLogPage = { rows: merged.rows, next: next.length ? next : null, errors };
    res.json(page);
  }));

  r.get('/queries/suggestions', wrap(async (_req, res) => {
    const results = await ctx.fleet.runAll((c) => c.getQuerySuggestions());
    res.json(mergeSuggestions(results.flatMap((x) => (x.ok ? [x.data] : []))));
  }));

  return r;
}
