// Pi-hole's log files (its Tools → Tail log files page), one instance at a
// time. Logs hold client addresses and domains: they are passed through to
// the signed-in user only and never written to the app's own output.

import express, { type Router } from 'express';
import { z } from 'zod';
import { LOG_FILES, type InstanceResult, type LogTail } from '../../shared/types.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { tailLog } from '../fleet/logs.js';
import { checkInstances, type Ctx, wrap } from './context.js';

const id = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const querySchema = z.object({
  instance: z.string().min(1),
  nextID: id.optional(),
  pid: id.optional(),
});

const fileSchema = z.enum(LOG_FILES);

export function logsRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Logs');

  api.get(
    '/logs/:file',
    {
      scope: 'read',
      summary: "The newest lines of one instance's log file (dnsmasq, ftl or webserver)",
      description:
        'Without `nextID`, returns the lines Pi-hole still holds. To follow the log, send the `cursor` of the previous answer ' +
        'as `nextID` and `pid`: the answer then holds only newer lines. `restarted` means FTL restarted since the cursor, so ' +
        'the lines start over; `skipped` counts lines that left Pi-hole’s buffer before they were read. A Pi-hole that ' +
        'cannot be read is reported as `ok: false` with its error.',
      query: [
        { name: 'instance', description: 'The instance to read.', required: true },
        { name: 'nextID', description: '`cursor.nextID` of the previous answer.' },
        { name: 'pid', description: '`cursor.pid` of the previous answer.' },
      ],
    },
    wrap(async (req, res) => {
      const file = fileSchema.safeParse(req.params.file);
      const query = querySchema.safeParse(req.query);
      if (!file.success || !query.success) {
        const issues = [
          ...(file.success ? [] : ['file: must be dnsmasq, ftl or webserver']),
          ...(query.success ? [] : query.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)),
        ];
        res.status(400).json({ error: 'Invalid request', issues });
        return;
      }
      const { instance, nextID, pid } = query.data;
      if (!checkInstances(ctx, req, [instance], res)) return;
      const cursor = nextID === undefined ? null : { nextID, pid: pid ?? null };
      // Failures come back per instance, so none reaches the app's error log.
      const results = await ctx.fleet.runAll((c) => tailLog((n) => c.getLog(file.data, n), cursor), [instance]);
      const body: InstanceResult<LogTail> = results[0] ?? { instance, ok: false, error: 'Not read' };
      res.json(body);
    })
  );

  return r;
}
