// Query log: the newest queries of one or more instances, merged, with
// Pi-hole's filters and paging back to older queries.

import express, { type Router } from 'express';
import { z } from 'zod';
import { setOwn } from '../../shared/safe.js';
import type { QueryLogPage, QueryPosition, QueryRow } from '../../shared/types.js';
import {
  filterParams,
  type InstancePage,
  mergePages,
  mergeSuggestions,
  parseQueries,
  reachesPastMemory,
  resolveRules,
  RuleBook,
  type RuleLookup,
} from '../fleet/queries.js';
import type { PiholeClient } from '../pihole/client.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { checkInstances, type Ctx, instancesSchema, parseBody, readable, visible, wrap } from './context.js';

const filter = z.string().trim().max(255).optional();
// Unix seconds, from 2000 on.
const time = z.number().finite().min(946_684_800).max(32_503_680_000).optional();

const bodySchema = z
  .object({
  instances: instancesSchema,
  limit: z.number().int().min(1).max(500).default(100),
  filters: z
    .object({ domain: filter, client: filter, status: filter, type: filter, upstream: filter })
    .default({}),
  from: time,
  until: time,
  page: z
    .array(
      z.object({
        instance: z.string().min(1),
        cursor: z.number().int().min(1),
        disk: z.boolean().optional(),
      })
    )
    .max(200)
    .optional(),
  })
  .refine((b) => b.from === undefined || b.until === undefined || b.from < b.until, {
    message: '`from` must be before `until`',
    path: ['until'],
  });

interface Range {
  from?: number;
  until?: number;
}

// One instance's part of a page: `limit` rows from where its position says,
// in memory first. When the in-memory queries run out before the range does,
// the rest of the page comes from the long-term database, just below the
// last in-memory row (ids are the same in both). A failed read fails the
// whole instance, so an older page is never shown with a hole in it.
async function readInstance(
  c: PiholeClient,
  params: Record<string, string | undefined>,
  range: Range,
  limit: number,
  pos: QueryPosition | undefined
): Promise<InstancePage> {
  const base = { ...params, from: range.from, until: range.until };
  const onDisk = pos?.disk === true;
  const first = parseQueries(c.name, await c.getQueries({ ...base, length: limit, cursor: pos?.cursor }, onDisk));
  let rows = first.rows;
  let cursor = pos ? pos.cursor : first.cursor;
  let diskFrom: number | null = onDisk ? 0 : null;
  if (!onDisk && rows.length < limit && reachesPastMemory(range.from, first.earliest)) {
    const below = rows.length ? (rows.at(-1)?.id ?? 1) - 1 : cursor;
    if (below === null || below >= 1) {
      const answer = await c.getQueries({ ...base, length: limit - rows.length, cursor: below ?? undefined }, true);
      const more = parseQueries(c.name, answer);
      diskFrom = rows.length;
      rows = [...rows, ...more.rows];
      cursor ??= more.cursor;
    }
  }
  return { instance: c.name, rows, cursor, requested: limit, diskFrom };
}

export function queriesRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Query log');
  const rules = new RuleBook();

  // Which allow/deny entry or adlist each shown row's `list_id` points at.
  const withRules = async (rows: QueryRow[]): Promise<QueryRow[]> => {
    const named = [...new Set(rows.flatMap((row) => (row.rule ? [row.instance] : [])))];
    if (!named.length) return rows;
    const found = await ctx.fleet.runAll((c) => rules.lookup(c, rows), named);
    const lookups = new Map<string, RuleLookup>(found.flatMap((x) => (x.ok ? [[x.instance, x.data] as const] : [])));
    return resolveRules(rows, lookups);
  };

  api.post(
    '/queries',
    {
      scope: 'read',
      summary: 'The newest queries of the selected instances, merged, with filters',
      description:
        'For older queries, send the `next` value of the previous answer as `page`, with the same filters and range. ' +
        'With a `from` older than an instance keeps in memory, that instance reads on into its long-term database.',
      body: bodySchema,
    },
    wrap(async (req, res) => {
    const body = parseBody(bodySchema, req, res);
    if (!body || !checkInstances(ctx, req, body.instances, res)) return;
    const positions = body.page ? new Map(body.page.map((p) => [p.instance, p])) : null;
    if (positions && !checkInstances(ctx, req, [...positions.keys()], res)) return;

    // Fleet order, so ties between instances always fall the same way. An
    // older page only reads the instances that still have queries left.
    const wanted = new Set(body.instances ?? visible(ctx, req));
    const names = ctx.fleet.names().filter((n) => wanted.has(n) && (!positions || positions.has(n)));
    const params = filterParams(body.filters);
    const range: Range = { from: body.from, until: body.until };

    const results = await ctx.fleet.runAll(
      (c) => readInstance(c, params, range, body.limit, positions?.get(c.name)),
      names
    );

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
    const merged = mergePages(pages, body.limit);
    const page: QueryLogPage = {
      rows: await withRules(merged.rows),
      next: merged.positions.length ? merged.positions : null,
      errors,
    };
    res.json(page);
  }));

  api.get('/queries/suggestions', { scope: 'read', summary: 'Values for the query log filters', bySite: true }, wrap(async (req, res) => {
    const names = readable(ctx, req, res);
    if (!names) return;
    const results = await ctx.fleet.runAll((c) => c.getQuerySuggestions(), names);
    res.json(mergeSuggestions(results.flatMap((x) => (x.ok ? [x.data] : []))));
  }));

  return r;
}
