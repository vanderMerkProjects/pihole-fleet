// Managing sites: the Pi-hole instances page and API tokens with the `sites`
// scope. Listing them (GET /sites) is part of the overview routes.

import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { AdminError, type AdminApi, type ChangedBy } from '../admin/api.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { siteIdSchema, siteNameSchema } from '../sites.js';
import { type Ctx, parseBody, userOf, wrap } from './context.js';

const nameSchema = z.object({ name: siteNameSchema });
const settingsSchema = z.object({
  default: siteIdSchema.optional().describe('Id of the site the app opens on.'),
  compareAcross: z.boolean().optional().describe('Also compare sites with each other.'),
});
const moveSchema = z.object({ site: siteIdSchema.describe('Id of the site the instance goes to.') });

export function sitesRouter(ctx: Ctx, admin: AdminApi, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Sites');

  const handle = (fn: (req: Request, res: Response, by: ChangedBy) => Promise<void>) =>
    wrap(async (req, res) => {
      // Moving a Pi-hole into its own site would let a limited token reach it.
      // So a token has to be for all sites by name, also while there is one.
      if (req.apiToken && req.apiToken.sites !== 'all') {
        res.status(403).json({ error: 'Changing sites needs an API token for all sites (sites: all).' });
        return;
      }
      try {
        await fn(req, res, { u: userOf(req), token: req.apiToken });
      } catch (err) {
        if (!(err instanceof AdminError)) throw err;
        res.status(err.status).json({ error: err.message });
      }
    });

  api.get('/site-settings', { scope: 'sites', summary: 'Every site with where it is set, the default site, and comparison' }, handle(async (_req, res) => {
    res.json(admin.siteSettings());
  }));
  api.put('/site-settings', { scope: 'sites', summary: 'Choose the default site, or whether sites are compared with each other', body: settingsSchema }, handle(async (req, res, by) => {
    const body = parseBody(settingsSchema, req, res);
    if (!body) return;
    await admin.saveSiteSettings(body, by);
    res.json(admin.siteSettings());
  }));
  api.post('/sites', { scope: 'sites', summary: 'Add a site', body: nameSchema, status: 201 }, handle(async (req, res, by) => {
    const body = parseBody(nameSchema, req, res);
    if (!body) return;
    const id = await admin.addSite(body.name, by);
    res.status(201).json({ id, name: body.name });
  }));
  api.put('/sites/:id', { scope: 'sites', summary: 'Rename a site', body: nameSchema }, handle(async (req, res, by) => {
    const body = parseBody(nameSchema, req, res);
    if (!body) return;
    await admin.renameSite(String(req.params.id), body.name, by);
    res.json({ id: String(req.params.id), name: body.name });
  }));
  api.delete('/sites/:id', { scope: 'sites', summary: 'Remove a site that has no instances and that nothing refers to' }, handle(async (req, res, by) => {
    await admin.removeSite(String(req.params.id), by);
    res.json({ ok: true });
  }));
  api.put('/instances/:name/site', { scope: 'sites', summary: 'Move an instance to another site', body: moveSchema }, handle(async (req, res, by) => {
    const body = parseBody(moveSchema, req, res);
    if (!body) return;
    await admin.setInstanceSite(String(req.params.name), body.site, by);
    res.json({ name: String(req.params.name), site: body.site });
  }));

  return r;
}
