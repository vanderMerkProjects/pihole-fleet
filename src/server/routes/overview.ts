// Status, combined stats, blocking toggle, gravity, restart, teleporter, audit.

import express, { type Router } from 'express';
import { z } from 'zod';
import { own, setOwn } from '../../shared/safe.js';
import type { CombinedStats, DiagnosisMessage, DiagnosisMessages, InstanceStatus, SitesView } from '../../shared/types.js';
import { TtlCache } from '../fleet/cache.js';
import { errorResult } from '../fleet/fleet.js';
import { readGravityOutput } from '../pihole/gravity.js';
import {
  CLIENT_ACTIVITY_STEP,
  clientKeyOf,
  clientLabelOf,
  domainKeyOf,
  mergeClientActivity,
  mergeCounts,
  mergeHistory,
  mergeQueryTypes,
  mergeTotals,
  normalizeSummary,
  parseClientHistory,
  parseQueryTypes,
  RANGES,
  upstreamKeyOf,
  upstreamLabelOf,
  type NormalizedSummary,
  type ParsedClientHistory,
} from '../fleet/stats.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { allVisible, checkInstances, type Ctx, isLimited, parseBody, readable, resolveTargets, targetFields, userOf, visible, visibleSites, wrap } from './context.js';

type Raw = Record<string, unknown>;

// Clients drawn separately in the client activity chart (one per series colour).
const CLIENT_ACTIVITY_SERIES = 6;

// How long an instance's long-term client history is reused. It is the
// largest read of the dashboard (every client in every 10-minute slot of up to
// 90 days) and changes little between refreshes; the live range is not cached.
const CLIENT_HISTORY_TTL_MS = 5 * 60_000;

type Settled<T> = { value: T } | { error: string };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> =>
  p.then(
    (value) => ({ value }),
    (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) })
  );


export function overviewRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Overview');
  // Lives as long as this fleet: a change to the instances builds a new one.
  const clientHistoryCache = new TtlCache<ParsedClientHistory>(CLIENT_HISTORY_TTL_MS);

  api.get('/instances', { scope: 'read', summary: 'List the Pi-hole instances' }, (req, res) => {
    const names = new Set(visible(ctx, req));
    res.json(ctx.fleet.list().filter((i) => names.has(i.name)).map((i) => ({ ...i, site: ctx.cfg.sites.of(i.name) })));
  });

  api.get('/sites', { scope: 'read', summary: 'The sites, their instances, the default site, and whether sites are compared with each other' }, (req, res) => {
    const { sites } = ctx.cfg;
    const names = visible(ctx, req);
    const list = visibleSites(ctx, req);
    const body: SitesView = {
      sites: list.map((s) => ({ id: s.id, name: s.name, instances: names.filter((n) => sites.of(n) === s.id) })),
      unassigned: names.filter((n) => sites.of(n) === null),
      default: list.some((s) => s.id === sites.defaultId) ? sites.defaultId : null,
      original: list.some((s) => s.id === sites.originalId) ? sites.originalId : null,
      compareAcross: sites.compareAcross,
    };
    res.json(body);
  });

  api.get('/status', { scope: 'read', summary: 'Status of each instance: reachable, blocking, versions, gravity', bySite: true }, wrap(async (req, res) => {
    const names = readable(ctx, req, res);
    if (!names) return;
    const results = await ctx.fleet.runAll(async (c) => {
      const [blocking, summary, version, messages] = await Promise.all([
        c.getBlocking(),
        c.getSummary(),
        c.getVersion().catch(() => null),
        c.getMessagesCount().catch(() => null),
      ]);
      const gravity = (summary.gravity ?? {}) as Raw;
      const v = ((version?.version ?? {}) as Raw);
      const core = ((v.core as Raw | undefined)?.local ?? {}) as Raw;
      const ftl = ((v.ftl as Raw | undefined)?.local ?? {}) as Raw;
      return {
        blocking: blocking.blocking,
        blockingTimer: blocking.timer,
        version: [core.version, ftl.version].filter(Boolean).join(' / ') || undefined,
        gravityLastUpdate: typeof gravity.last_update === 'number' ? gravity.last_update : null,
        domainsBlocked: typeof gravity.domains_being_blocked === 'number' ? gravity.domains_being_blocked : null,
        messages: messages?.count ?? null,
      };
    }, names);
    const urls = new Map(ctx.fleet.list().map((i) => [i.name, i.url]));
    const status: InstanceStatus[] = results.map((res) =>
      res.ok
        ? { name: res.instance, url: urls.get(res.instance) ?? '', reachable: true, ...res.data }
        : { name: res.instance, url: urls.get(res.instance) ?? '', reachable: false, error: res.error }
    );
    res.json(status);
  }));

  api.get(
    '/stats',
    {
      scope: 'read',
      summary: 'Combined stats: totals, top domains, blocked domains, clients, upstreams, query types, history and client activity',
      query: [
        { name: 'range', description: 'Time range, as on the dashboard (for example 24h). Default 24h.' },
        { name: 'count', description: 'Entries per top list, 1 to 50. Default 10.' },
      ],
      bySite: true,
    },
    wrap(async (req, res) => {
    const names = readable(ctx, req, res);
    if (!names) return;
    const requested = typeof req.query.range === 'string' ? req.query.range : '24h';
    const range = Object.hasOwn(RANGES, requested) ? requested : '24h';
    const count = Math.min(Math.max(Number(req.query.count ?? 10) || 10, 1), 50);
    // Each instance only returns its own top list, so a fleet-wide ranking is
    // built from a deeper slice per instance than what is finally shown.
    // Entries beyond that depth on one instance can still be missed.
    const depth = Math.max(ctx.cfg.limits.statsTopDepth, count * 5);
    const span = own(RANGES, range) ?? null;
    const now = Math.floor(Date.now() / 1000);
    const window = span ? { from: now - span, until: now } : undefined;

    const results = await ctx.fleet.runAll(async (c) => {
      const [summary, topDomains, topBlocked, topClients, upstreams, history, clientHistory, queryTypes] = await Promise.all([
        window ? c.getDatabaseSummary(window.from, window.until) : c.getSummary(),
        c.getTopDomains(depth, false, window),
        c.getTopDomains(depth, true, window),
        c.getTopClients(depth, false, window),
        c.getUpstreams(window),
        c.getHistory(window),
        // Parsed here, so a response without its list is an error for this
        // instance. These two fail on their own: the instance's other stats
        // are still shown.
        settle(
          window
            ? clientHistoryCache.get(`${range}:${c.name}`, () => c.getClientHistory(window).then(parseClientHistory))
            : c.getClientHistory().then(parseClientHistory)
        ),
        settle(c.getQueryTypes(window).then(parseQueryTypes)),
      ]);
      return {
        summary,
        topDomains,
        topBlocked,
        topClients,
        upstreams,
        history,
        clientHistory,
        queryTypes,
      };
    }, names);

    type Data = {
      summary: Raw;
      topDomains: Raw;
      topBlocked: Raw;
      topClients: Raw;
      upstreams: Raw;
      history: Raw;
      clientHistory: Settled<ParsedClientHistory>;
      queryTypes: Settled<Map<string, number>>;
    };
    const ok: [string, Data][] = [];
    const errors: Record<string, string> = {};
    for (const x of results) {
      if (x.ok) ok.push([x.instance, x.data]);
      else setOwn(errors, x.instance, x.error);
    }
    const pick = <T>(select: (d: Data) => T): Record<string, T> => Object.fromEntries(ok.map(([i, d]) => [i, select(d)]));
    const step = own(CLIENT_ACTIVITY_STEP, range);
    // Splits one chart's per-instance results into data and errors.
    const part = <T>(select: (d: Data) => Settled<T>) => {
      const data: Record<string, T> = {};
      const failed: Record<string, string> = {};
      for (const [i, d] of ok) {
        const s = select(d);
        if ('value' in s) setOwn(data, i, s.value);
        else setOwn(failed, i, s.error);
      }
      return { data, failed };
    };
    const clientHistory = part((d) => d.clientHistory);
    const queryTypes = part((d) => d.queryTypes);

    const summaries: Record<string, NormalizedSummary> = Object.fromEntries(
      Object.entries(pick((d) => d.summary)).map(([i, s]) => [i, normalizeSummary(s)])
    );
    const body: CombinedStats = {
      range,
      topDepth: depth,
      instances: names,
      errors,
      totals: mergeTotals(summaries),
      topDomains: mergeCounts(pick((d) => d.topDomains), 'domains', domainKeyOf, domainKeyOf, count),
      topBlocked: mergeCounts(pick((d) => d.topBlocked), 'domains', domainKeyOf, domainKeyOf, count),
      topClients: mergeCounts(pick((d) => d.topClients), 'clients', clientKeyOf, clientLabelOf, count),
      upstreams: mergeCounts(pick((d) => d.upstreams), 'upstreams', upstreamKeyOf, upstreamLabelOf, 20),
      history: mergeHistory(pick((d) => d.history)),
      clientActivity: {
        ...mergeClientActivity(clientHistory.data, CLIENT_ACTIVITY_SERIES, window && step ? { ...window, step } : undefined),
        errors: clientHistory.failed,
      },
      queryTypes: { types: mergeQueryTypes(queryTypes.data), errors: queryTypes.failed },
    };
    res.json(body);
  }));

  api.get('/messages', { scope: 'read', summary: 'Diagnosis messages of each instance, newest first', bySite: true }, wrap(async (req, res) => {
    const names = readable(ctx, req, res);
    if (!names) return;
    const results = await ctx.fleet.runAll((c) => c.getMessages(), names);
    const messages: DiagnosisMessage[] = [];
    const errors: Record<string, string> = {};
    for (const x of results) {
      if (x.ok) messages.push(...x.data.map((m) => ({ ...m, instance: x.instance })));
      else setOwn(errors, x.instance, x.error);
    }
    messages.sort((a, b) => b.timestamp - a.timestamp || a.instance.localeCompare(b.instance) || b.id - a.id);
    const body: DiagnosisMessages = { instances: names, messages, errors };
    res.json(body);
  }));

  // Message ids are per instance, so a dismissal names exactly one instance.
  const dismissSchema = z.object({
    instance: z.string().min(1),
    id: z.number().int().positive(),
  });
  api.post('/messages/dismiss', { scope: 'maintenance', summary: 'Dismiss a diagnosis message on one instance', body: dismissSchema }, wrap(async (req, res) => {
    const body = parseBody(dismissSchema, req, res);
    if (!body || !checkInstances(ctx, req, [body.instance], res)) return;
    const results = await ctx.fleet.runAll(
      async (c) => ({ dismissed: (await c.deleteMessage(body.id)) ? 1 : 0 }),
      [body.instance]
    );
    ctx.audit.record(userOf(req), 'messages.dismiss', `message ${body.id} on ${body.instance}`, results);
    res.json({ results });
  }));

  const blockingSchema = z.object({
    blocking: z.boolean(),
    timer: z.number().int().positive().max(7 * 86400).nullable().default(null),
    ...targetFields,
  });
  api.post('/blocking', { scope: 'blocking', summary: 'Turn blocking on or off, optionally for a number of seconds', body: blockingSchema }, wrap(async (req, res) => {
    const body = parseBody(blockingSchema, req, res);
    if (!body) return;
    const targets = resolveTargets(ctx, req, body, res);
    if (!targets) return;
    const results = await ctx.fleet.runAll((c) => c.setBlocking(body.blocking, body.timer), targets);
    ctx.audit.record(
      userOf(req),
      'blocking',
      `${body.blocking ? 'enable' : 'disable'}${body.timer ? ` for ${body.timer}s` : ''}`,
      results
    );
    res.json({ results });
  }));

  const targetSchema = z.object(targetFields);

  api.post('/actions/restartdns', { scope: 'maintenance', summary: 'Restart DNS, one instance at a time with a health check in between', body: targetSchema }, wrap(async (req, res) => {
    const body = parseBody(targetSchema, req, res);
    if (!body) return;
    const targets = resolveTargets(ctx, req, body, res);
    if (!targets) return;
    const results = await ctx.fleet.runSequential((c) => c.restartDns(), targets, { healthCheck: true });
    ctx.audit.record(userOf(req), 'restartdns', '', results);
    res.json({ results });
  }));

  // Runs gravity one instance at a time and streams the output as NDJSON:
  // {"instance":"a","line":"..."} … {"instance":"a","done":true,"ok":true}
  api.post(
    '/actions/gravity',
    {
      scope: 'maintenance',
      summary: 'Update gravity, one instance at a time',
      description: 'Streams the output as NDJSON: {"instance","line"} lines, then {"instance","done":true,"ok"} per instance.',
      body: targetSchema,
      response: 'ndjson',
    },
    wrap(async (req, res) => {
    const body = parseBody(targetSchema, req, res);
    if (!body) return;
    const targets = resolveTargets(ctx, req, body, res);
    if (!targets) return;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    const write = (obj: unknown) => res.write(`${JSON.stringify(obj)}\n`);
    const summary: { instance: string; ok: boolean; error?: string }[] = [];

    for (const c of ctx.fleet.targets(targets)) {
      write({ instance: c.name, line: `── Updating gravity on ${c.name} ──` });
      try {
        await readGravityOutput(await c.runGravity(), (line) => write({ instance: c.name, line }));
        write({ instance: c.name, done: true, ok: true });
        summary.push({ instance: c.name, ok: true });
      } catch (err) {
        const e = errorResult(c.name, err);
        const error = e.ok ? 'unknown error' : e.error;
        write({ instance: c.name, done: true, ok: false, error });
        summary.push({ instance: c.name, ok: false, error });
      }
    }
    ctx.audit.record(
      userOf(req),
      'gravity',
      '',
      summary.map((s) => (s.ok ? { instance: s.instance, ok: true, data: null } : { instance: s.instance, ok: false, error: s.error ?? '' }))
    );
    res.end();
  }));

  api.get('/teleporter/:instance', { scope: 'backups', summary: 'Download a Teleporter export of one instance (holds its secrets)', response: 'zip' }, wrap(async (req, res) => {
    const name = String(req.params.instance);
    if (!checkInstances(ctx, req, [name], res)) return;
    const c = ctx.fleet.get(name);
    try {
      const resp = await c.getTeleporter();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const safeName = name.replace(/[^A-Za-z0-9_-]/g, '_');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="pihole-${safeName}-teleporter-${stamp}.zip"`);
      res.send(Buffer.from(await resp.arrayBuffer()));
      ctx.audit.record(userOf(req), 'teleporter.export', name, [{ instance: name, ok: true, data: null }]);
    } catch (err) {
      const e = errorResult(name, err);
      res.status(502).json({ error: e.ok ? 'failed' : e.error });
    }
  }));

  api.get('/audit', { scope: 'read', summary: 'Recent activity (the Activity page)' }, (req, res) => {
    // A limited token sees what happened on its own instances only; changes
    // to the app itself, and those that also reached another site, stay out.
    const all = ctx.audit.list();
    res.json(isLimited(ctx, req) ? all.filter((e) => e.results.length > 0 && allVisible(ctx, req, [...e.results.map((x) => x.instance), ...(e.sources ?? [])])) : all);
  });

  return r;
}
