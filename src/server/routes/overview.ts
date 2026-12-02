// Status, combined stats, blocking toggle, gravity, restart, teleporter, audit.

import { Readable } from 'node:stream';
import express, { type Router } from 'express';
import { z } from 'zod';
import { own, setOwn } from '../../shared/safe.js';
import type { CombinedStats, InstanceStatus } from '../../shared/types.js';
import { errorResult } from '../fleet/fleet.js';
import {
  clientKeyOf,
  clientLabelOf,
  domainKeyOf,
  mergeCounts,
  mergeHistory,
  mergeTotals,
  normalizeSummary,
  RANGES,
  upstreamKeyOf,
  upstreamLabelOf,
  type NormalizedSummary,
} from '../fleet/stats.js';
import { checkInstances, type Ctx, instancesSchema, parseBody, userOf, wrap } from './context.js';

type Raw = Record<string, unknown>;

const TOP_DEPTH = 100;

const ESC = String.fromCharCode(27);

// Removes ANSI escape sequences (ESC [ params letter) and carriage returns
// from gravity output, without a control-character regex.
export function stripAnsi(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (ch === ESC && line.charAt(i + 1) === '[') {
      i += 2;
      while (i < line.length && !/[A-Za-z]/.test(line.charAt(i))) i++;
      continue;
    }
    if (ch !== '\r') out += ch;
  }
  return out;
}

export function overviewRouter(ctx: Ctx): Router {
  const r = express.Router();

  r.get('/instances', (_req, res) => {
    res.json(ctx.fleet.list());
  });

  r.get('/status', wrap(async (_req, res) => {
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
    });
    const urls = new Map(ctx.fleet.list().map((i) => [i.name, i.url]));
    const status: InstanceStatus[] = results.map((res) =>
      res.ok
        ? { name: res.instance, url: urls.get(res.instance) ?? '', reachable: true, ...res.data }
        : { name: res.instance, url: urls.get(res.instance) ?? '', reachable: false, error: res.error }
    );
    res.json(status);
  }));

  r.get('/stats', wrap(async (req, res) => {
    const requested = typeof req.query.range === 'string' ? req.query.range : '24h';
    const range = Object.hasOwn(RANGES, requested) ? requested : '24h';
    const count = Math.min(Math.max(Number(req.query.count ?? 10) || 10, 1), 50);
    // Each instance only returns its own top list, so a fleet-wide ranking is
    // built from a deeper slice per instance than what is finally shown.
    // Entries beyond that depth on one instance can still be missed.
    const depth = Math.max(TOP_DEPTH, count * 5);
    const span = own(RANGES, range) ?? null;
    const now = Math.floor(Date.now() / 1000);
    const window = span ? { from: now - span, until: now } : undefined;

    const results = await ctx.fleet.runAll(async (c) => {
      const [summary, topDomains, topBlocked, topClients, upstreams, history] = await Promise.all([
        window ? c.getDatabaseSummary(window.from, window.until) : c.getSummary(),
        c.getTopDomains(depth, false, window),
        c.getTopDomains(depth, true, window),
        c.getTopClients(depth, false, window),
        c.getUpstreams(window),
        c.getHistory(window),
      ]);
      return { summary, topDomains, topBlocked, topClients, upstreams, history };
    });

    type Data = { summary: Raw; topDomains: Raw; topBlocked: Raw; topClients: Raw; upstreams: Raw; history: Raw };
    const ok: [string, Data][] = [];
    const errors: Record<string, string> = {};
    for (const x of results) {
      if (x.ok) ok.push([x.instance, x.data]);
      else setOwn(errors, x.instance, x.error);
    }
    const pick = (select: (d: Data) => Raw) => Object.fromEntries(ok.map(([i, d]) => [i, select(d)]));

    const summaries: Record<string, NormalizedSummary> = Object.fromEntries(
      Object.entries(pick((d) => d.summary)).map(([i, s]) => [i, normalizeSummary(s)])
    );
    const body: CombinedStats = {
      range,
      topDepth: depth,
      instances: ctx.fleet.names(),
      errors,
      totals: mergeTotals(summaries),
      topDomains: mergeCounts(pick((d) => d.topDomains), 'domains', domainKeyOf, domainKeyOf, count),
      topBlocked: mergeCounts(pick((d) => d.topBlocked), 'domains', domainKeyOf, domainKeyOf, count),
      topClients: mergeCounts(pick((d) => d.topClients), 'clients', clientKeyOf, clientLabelOf, count),
      upstreams: mergeCounts(pick((d) => d.upstreams), 'upstreams', upstreamKeyOf, upstreamLabelOf, 20),
      history: mergeHistory(pick((d) => d.history)),
    };
    res.json(body);
  }));

  const blockingSchema = z.object({
    blocking: z.boolean(),
    timer: z.number().int().positive().max(7 * 86400).nullable().default(null),
    instances: instancesSchema,
  });
  r.post('/blocking', wrap(async (req, res) => {
    const body = parseBody(blockingSchema, req, res);
    if (!body || !checkInstances(ctx, body.instances, res)) return;
    const results = await ctx.fleet.runAll((c) => c.setBlocking(body.blocking, body.timer), body.instances);
    ctx.audit.record(
      userOf(req),
      'blocking',
      `${body.blocking ? 'enable' : 'disable'}${body.timer ? ` for ${body.timer}s` : ''}`,
      results
    );
    res.json({ results });
  }));

  const targetSchema = z.object({ instances: instancesSchema });

  r.post('/actions/restartdns', wrap(async (req, res) => {
    const body = parseBody(targetSchema, req, res);
    if (!body || !checkInstances(ctx, body.instances, res)) return;
    const results = await ctx.fleet.runSequential((c) => c.restartDns(), body.instances, { healthCheck: true });
    ctx.audit.record(userOf(req), 'restartdns', '', results);
    res.json({ results });
  }));

  // Runs gravity one instance at a time and streams the output as NDJSON:
  // {"instance":"a","line":"..."} … {"instance":"a","done":true,"ok":true}
  r.post('/actions/gravity', wrap(async (req, res) => {
    const body = parseBody(targetSchema, req, res);
    if (!body || !checkInstances(ctx, body.instances, res)) return;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    const write = (obj: unknown) => res.write(`${JSON.stringify(obj)}\n`);
    const summary: { instance: string; ok: boolean; error?: string }[] = [];

    for (const c of ctx.fleet.targets(body.instances)) {
      write({ instance: c.name, line: `── Updating gravity on ${c.name} ──` });
      try {
        const resp = await c.runGravity();
        if (resp.body) {
          let buf = '';
          for await (const chunk of Readable.fromWeb(resp.body as import('node:stream/web').ReadableStream)) {
            buf += Buffer.from(chunk as Uint8Array).toString('utf8');
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? '';
            for (const line of lines) {
              const clean = stripAnsi(line).trimEnd();
              if (clean) write({ instance: c.name, line: clean });
            }
          }
          if (buf.trim()) write({ instance: c.name, line: buf.trim() });
        }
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

  r.get('/teleporter/:instance', wrap(async (req, res) => {
    const name = String(req.params.instance);
    if (!checkInstances(ctx, [name], res)) return;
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

  r.get('/audit', (_req, res) => {
    res.json(ctx.audit.list());
  });

  return r;
}
