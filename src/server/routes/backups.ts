// Backups API: overview (destinations + stored backups), back up now,
// download, restore into an instance, delete.

import express, { type Router } from 'express';
import { z } from 'zod';
import { TELEPORTER_GRAVITY_TABLES } from '../../shared/types.js';
import type { BackupService } from '../backups/service.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { checkInstances, type Ctx, instancesSchema, parseBody, userOf, wrap } from './context.js';

const destinationsSchema = z.array(z.string().min(1)).min(1).optional();

export function backupsRouter(ctx: Ctx, backups: BackupService, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Backups');

  api.get('/backups', { scope: 'read', summary: 'Backup destinations and the backups stored there' }, wrap(async (_req, res) => {
    res.json(await backups.overview(ctx.cfg.backups.errors));
  }));

  const runSchema = z.object({ instances: instancesSchema, destinations: destinationsSchema });
  api.post('/backups/run', { scope: 'backups', summary: 'Back up now', body: runSchema }, wrap(async (req, res) => {
    const body = parseBody(runSchema, req, res);
    if (!body || !checkInstances(ctx, body.instances, res)) return;
    try {
      res.json(await backups.backup(body.instances ?? ctx.fleet.names(), 'manual', body.destinations, userOf(req)));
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
    if (!body || !checkInstances(ctx, [body.instance], res)) return;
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
    if (!body) return;
    try {
      await backups.remove(body.destination, body.name, userOf(req));
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }));

  return r;
}
