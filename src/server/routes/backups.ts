// Backups API: overview (destinations + stored backups), back up now,
// download, restore into an instance, delete.

import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { TELEPORTER_GRAVITY_TABLES } from '../../shared/types.js';
import type { BackupService } from '../backups/service.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { checkInstances, type Ctx, isLimited, parseBody, resolveTargets, targetFields, userOf, visible, wrap } from './context.js';

const destinationsSchema = z.array(z.string().min(1)).min(1).optional();

export function backupsRouter(ctx: Ctx, backups: BackupService, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Backups');

  // A limited token reaches only the backups of its own instances.
  const mayUse = (req: Request, res: Response, name: string): boolean => {
    if (!isLimited(ctx, req)) return true;
    const instance = backups.instanceOf(name);
    if (instance !== null && visible(ctx, req).includes(instance)) return true;
    res.status(400).json({ error: "Unknown backup, or outside this API token's sites" });
    return false;
  };

  api.get('/backups', { scope: 'read', summary: 'Backup destinations and the backups stored there' }, wrap(async (req, res) => {
    const all = await backups.overview(ctx.cfg.backups.errors);
    if (!isLimited(ctx, req)) {
      res.json(all);
      return;
    }
    const names = new Set(visible(ctx, req));
    res.json({
      ...all,
      backups: all.backups.filter((b) => b.instance !== null && names.has(b.instance)),
      lastRun: all.lastRun && { ...all.lastRun, results: all.lastRun.results.filter((x) => names.has(x.instance)) },
    });
  }));

  const runSchema = z.object({ ...targetFields, destinations: destinationsSchema });
  api.post('/backups/run', { scope: 'backups', summary: 'Back up now', body: runSchema }, wrap(async (req, res) => {
    const body = parseBody(runSchema, req, res);
    if (!body) return;
    // A backup changes nothing on the instances, so it may span sites.
    const targets = resolveTargets(ctx, req, body, res, { spanning: true });
    if (!targets) return;
    try {
      res.json(await backups.backup(targets, 'manual', body.destinations, userOf(req)));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }));

  api.get(
    '/backups/download',
    {
      scope: 'backups',
      summary: 'Download a backup (a Teleporter archive, which holds Pi-hole secrets)',
      query: [
        { name: 'destination', description: 'Destination id.', required: true },
        { name: 'name', description: 'Backup name, as listed.', required: true },
      ],
      response: 'zip',
    },
    wrap(async (req, res) => {
    const destination = typeof req.query.destination === 'string' ? req.query.destination : '';
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    if (!mayUse(req, res, name)) return;
    try {
      const archive = await backups.fetchArchive(destination, name);
      const file = archive.name.replace('/', '-').replace(/\.enc$/, '');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="pihole-${file}"`);
      res.send(archive.zip);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }));

  const restoreSchema = z.object({
    destination: z.string().min(1),
    name: z.string().min(1).max(300),
    instance: z.string().min(1),
    crossSite: targetFields.crossSite,
    parts: z.object({
      config: z.boolean().default(false),
      dhcp_leases: z.boolean().default(false),
      gravity: z
        .record(z.enum(TELEPORTER_GRAVITY_TABLES), z.boolean())
        .default(Object.fromEntries(TELEPORTER_GRAVITY_TABLES.map((t) => [t, true])) as never),
    }),
  });
  api.post('/backups/restore', { scope: 'backups', summary: 'Restore a backup into an instance', body: restoreSchema }, wrap(async (req, res) => {
    const body = parseBody(restoreSchema, req, res);
    if (!body || !checkInstances(ctx, req, [body.instance], res) || !mayUse(req, res, body.name)) return;
    // Restoring another site's backup copies that site's configuration here.
    const from = backups.instanceOf(body.name);
    if (ctx.cfg.sites.several && !body.crossSite && (from === null || ctx.cfg.sites.spans([from, body.instance]))) {
      res.status(400).json({
        error: from === null
          ? 'This backup is from an instance that is no longer here, so its site is unknown. Set crossSite to true to restore it anyway.'
          : `This involves more than one site: ${ctx.cfg.sites.describe([from, body.instance])}. Set crossSite to true if that is intended.`,
      });
      return;
    }
    try {
      const results = await backups.restore(body.destination, body.name, body.instance, body.parts, userOf(req));
      res.json({ results });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }));

  const deleteSchema = z.object({ destination: z.string().min(1), name: z.string().min(1).max(300) });
  api.post('/backups/delete', { scope: 'backups', summary: 'Delete a stored backup', body: deleteSchema }, wrap(async (req, res) => {
    const body = parseBody(deleteSchema, req, res);
    if (!body || !mayUse(req, res, body.name)) return;
    try {
      await backups.remove(body.destination, body.name, userOf(req));
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }));

  return r;
}
