// Pi-hole's Settings → System screen (host, versions, metrics, flush
// actions) and its list of active DHCP leases.

import { isIP } from 'node:net';
import express, { type Router } from 'express';
import { z } from 'zod';
import { setOwn } from '../../shared/safe.js';
import type { DhcpLeases, FleetDhcpLease, InstanceSystem, SystemOverview } from '../../shared/system.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { checkInstances, type Ctx, parseBody, readable, resolveTargets, targetFields, userOf, wrap } from './context.js';

export function systemRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'System');

  api.get(
    '/system',
    { scope: 'read', summary: 'Host, versions, FTL, DNS cache, DNS reply and DHCP metrics of each instance', bySite: true },
    wrap(async (req, res) => {
      const names = readable(ctx, req, res);
      if (!names) return;
      const results = await ctx.fleet.runAll((c) => c.getSystemInfo(), names);
      const systems: Record<string, InstanceSystem> = {};
      const errors: Record<string, string> = {};
      for (const x of results) {
        if (x.ok) setOwn(systems, x.instance, x.data);
        else setOwn(errors, x.instance, x.error);
      }
      const body: SystemOverview = { instances: names, systems, errors };
      res.json(body);
    })
  );

  const targetSchema = z.object(targetFields);

  api.post(
    '/actions/flushlogs',
    { scope: 'maintenance', summary: 'Flush the DNS log (pihole.log) of the selected instances', body: targetSchema },
    wrap(async (req, res) => {
      const body = parseBody(targetSchema, req, res);
      if (!body) return;
      const targets = resolveTargets(ctx, req, body, res);
      if (!targets) return;
      const results = await ctx.fleet.runAll(async (c) => { await c.flushLogs(); return null; }, targets);
      ctx.audit.record(userOf(req), 'flush.logs', '', results);
      res.json({ results });
    })
  );

  api.post(
    '/actions/flushnetwork',
    { scope: 'maintenance', summary: 'Flush the network table of the selected instances', body: targetSchema },
    wrap(async (req, res) => {
      const body = parseBody(targetSchema, req, res);
      if (!body) return;
      const targets = resolveTargets(ctx, req, body, res);
      if (!targets) return;
      const results = await ctx.fleet.runAll(async (c) => { await c.flushNetwork(); return null; }, targets);
      ctx.audit.record(userOf(req), 'flush.network', '', results);
      res.json({ results });
    })
  );

  api.get(
    '/dhcp/leases',
    { scope: 'read', summary: 'Active DHCP leases of each instance, and whether its DHCP server is on', bySite: true },
    wrap(async (req, res) => {
      const names = readable(ctx, req, res);
      if (!names) return;
      const results = await ctx.fleet.runAll(async (c) => {
        const [leases, active] = await Promise.all([c.getDhcpLeases(), c.getDhcpActive()]);
        return { leases, active };
      }, names);
      const leases: FleetDhcpLease[] = [];
      const dhcpActive: Record<string, boolean> = {};
      const errors: Record<string, string> = {};
      for (const x of results) {
        if (x.ok) {
          setOwn(dhcpActive, x.instance, x.data.active);
          leases.push(...x.data.leases.map((l) => ({ ...l, instance: x.instance })));
        } else {
          setOwn(errors, x.instance, x.error);
        }
      }
      leases.sort((a, b) => a.instance.localeCompare(b.instance) || a.ip.localeCompare(b.ip, undefined, { numeric: true }));
      const body: DhcpLeases = { instances: names, leases, dhcpActive, errors };
      res.json(body);
    })
  );

  // Leases are per instance, so a deletion names exactly one instance.
  const deleteLeaseSchema = z.object({
    instance: z.string().min(1),
    ip: z.string().refine((s) => isIP(s) !== 0, 'Must be an IPv4 or IPv6 address'),
  });
  api.post(
    '/dhcp/leases/delete',
    {
      scope: 'maintenance',
      summary: 'Delete a DHCP lease on one instance',
      description: 'The client gets a new lease (maybe another address) when it next asks. Reports deleted: 0 when there was no such lease.',
      body: deleteLeaseSchema,
    },
    wrap(async (req, res) => {
      const body = parseBody(deleteLeaseSchema, req, res);
      if (!body || !checkInstances(ctx, req, [body.instance], res)) return;
      const results = await ctx.fleet.runAll(
        async (c) => ({ deleted: (await c.deleteDhcpLease(body.ip)) ? 1 : 0 }),
        [body.instance]
      );
      ctx.audit.record(userOf(req), 'dhcp.lease.delete', `${body.ip} on ${body.instance}`, results);
      res.json({ results });
    })
  );

  return r;
}
