import express, { type Request } from 'express';
import type { CompanionRange } from '../../shared/types.js';
import { FetchError } from '../companions/http.js';
import type { CompanionMonitor } from '../companions/monitor.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { allVisible, type Ctx, isLimited, wrap } from './context.js';

const RANGES: ReadonlySet<string> = new Set<CompanionRange>(['1h', '24h', '7d']);

export function companionsRouter(ctx: Ctx, monitor: CompanionMonitor, registry: ApiRegistry) {
  const r = express.Router();
  const api = documented(r, registry, 'Unbound and dnsdist');

  // For a limited token: endpoints that serve only its own instances. One
  // without instances serves the whole fleet.
  const mayRead = (req: Request, instances: string[]) =>
    !isLimited(ctx, req) || allVisible(ctx, req, instances.length ? instances : ctx.fleet.names());

  api.get('/companions', { scope: 'read', summary: 'Unbound and dnsdist endpoints with their current stats' }, wrap(async (req, res) => {
    res.json((await monitor.list()).filter((c) => mayRead(req, c.instances)));
  }));

  api.get('/companions/:name/history', { scope: 'read', summary: 'Stats history of one endpoint', query: [{ name: 'range', description: '1h, 24h (default) or 7d.' }] }, wrap(async (req, res) => {
    const range = String(req.query.range ?? '24h');
    if (!RANGES.has(range)) {
      res.status(400).json({ error: 'range must be 1h, 24h or 7d' });
      return;
    }
    const served = monitor.instancesOf(String(req.params.name));
    if (!served || !mayRead(req, served)) {
      res.status(404).json({ error: 'No such companion' });
      return;
    }
    let view;
    try {
      view = await monitor.history(String(req.params.name), range as CompanionRange);
    } catch (err) {
      // Prometheus failed: say why, as the stats do.
      if (!(err instanceof FetchError)) throw err;
      res.status(502).json({ error: err.message });
      return;
    }
    if (!view) {
      res.status(404).json({ error: 'No such companion' });
      return;
    }
    res.json(view);
  }));

  return r;
}
