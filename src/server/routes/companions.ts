import express from 'express';
import type { CompanionRange } from '../../shared/types.js';
import { FetchError } from '../companions/http.js';
import type { CompanionMonitor } from '../companions/monitor.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { wrap } from './context.js';

const RANGES: ReadonlySet<string> = new Set<CompanionRange>(['1h', '24h', '7d']);

export function companionsRouter(monitor: CompanionMonitor, registry: ApiRegistry) {
  const r = express.Router();
  const api = documented(r, registry, 'Unbound and dnsdist');

  api.get('/companions', { scope: 'read', summary: 'Unbound and dnsdist endpoints with their current stats' }, wrap(async (_req, res) => {
    res.json(await monitor.list());
  }));

  api.get('/companions/:name/history', { scope: 'read', summary: 'Stats history of one endpoint', query: [{ name: 'range', description: '1h, 24h (default) or 7d.' }] }, wrap(async (req, res) => {
    const range = String(req.query.range ?? '24h');
    if (!RANGES.has(range)) {
      res.status(400).json({ error: 'range must be 1h, 24h or 7d' });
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
