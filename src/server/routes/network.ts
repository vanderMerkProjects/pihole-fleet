// Pi-hole's Network (devices it has seen) and Interfaces pages, per instance.

import express, { type Router } from 'express';
import { z } from 'zod';
import { setOwn } from '../../shared/safe.js';
import type { NetworkDevice, NetworkDevices, NetworkInterfaces } from '../../shared/types.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { checkInstances, type Ctx, parseBody, readable, userOf, wrap } from './context.js';

export function networkRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Network');

  api.get(
    '/network/devices',
    { scope: 'read', summary: "Devices in each instance's network table, most recently active first", bySite: true },
    wrap(async (req, res) => {
      const names = readable(ctx, req, res);
      if (!names) return;
      const results = await ctx.fleet.runAll((c) => c.getNetworkDevices(), names);
      const devices: NetworkDevice[] = [];
      const truncated: string[] = [];
      const errors: Record<string, string> = {};
      for (const x of results) {
        if (!x.ok) {
          setOwn(errors, x.instance, x.error);
          continue;
        }
        devices.push(...x.data.devices.map((d) => ({ ...d, instance: x.instance })));
        if (x.data.more) truncated.push(x.instance);
      }
      devices.sort(
        (a, b) => b.lastQuery - a.lastQuery || b.firstSeen - a.firstSeen || a.instance.localeCompare(b.instance) || a.id - b.id
      );
      const body: NetworkDevices = { instances: names, devices, truncated, errors };
      res.json(body);
    })
  );

  // Device ids are per instance, so a delete names exactly one instance.
  const deleteSchema = z.object({
    instance: z.string().min(1),
    id: z.number().int().positive(),
  });
  api.post(
    '/network/devices/delete',
    {
      scope: 'maintenance',
      summary: "Delete a device from one instance's network table",
      description: 'Pi-hole adds the device again when it shows up in queries or the ARP cache.',
      body: deleteSchema,
    },
    wrap(async (req, res) => {
      const body = parseBody(deleteSchema, req, res);
      if (!body || !checkInstances(ctx, req, [body.instance], res)) return;
      const results = await ctx.fleet.runAll(
        async (c) => ({ deleted: (await c.deleteNetworkDevice(body.id)) ? 1 : 0 }),
        [body.instance]
      );
      ctx.audit.record(userOf(req), 'network.device.delete', `device ${body.id} on ${body.instance}`, results);
      res.json({ results });
    })
  );

  api.get(
    '/network/interfaces',
    { scope: 'read', summary: 'Network interfaces and default gateway of each instance', bySite: true },
    wrap(async (req, res) => {
      const names = readable(ctx, req, res);
      if (!names) return;
      const results = await ctx.fleet.runAll((c) => c.getNetworkInfo(), names);
      const body: NetworkInterfaces = { instances: names, hosts: [], errors: {} };
      for (const x of results) {
        if (x.ok) body.hosts.push({ instance: x.instance, ...x.data });
        else setOwn(body.errors, x.instance, x.error);
      }
      res.json(body);
    })
  );

  return r;
}
