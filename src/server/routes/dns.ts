// Local DNS records (dns.hosts) and CNAME records (dns.cnameRecords). These are
// config arrays in Pi-hole v6, edited item by item.

import express, { type Router } from 'express';
import { z } from 'zod';
import type { DnsRecordEntry } from '../../shared/types.js';
import { buildMatrix, parseCnameRecord, parseHostRecord } from '../fleet/diff.js';
import type { PiholeClient } from '../pihole/client.js';
import { checkInstances, type Ctx, instancesSchema, parseBody, userOf, wrap } from './context.js';

const KINDS = {
  hosts: { path: 'dns.hosts', parse: parseHostRecord, validate: /^\S+\s+\S+(\s+\S+)*$/ },
  cname: { path: 'dns.cnameRecords', parse: parseCnameRecord, validate: /^[^,\s]+,[^,\s]+(,\d+)?$/ },
} as const;
type Kind = keyof typeof KINDS;

async function readRecords(c: PiholeClient, kind: Kind): Promise<DnsRecordEntry[]> {
  const k = KINDS[kind];
  const r = await c.getConfigElement<Record<string, unknown>>(k.path);
  // GET /config/dns/hosts returns { config: { dns: { hosts: [...] } } }
  let node: unknown = r.config;
  for (const part of k.path.split('.')) node = (node as Record<string, unknown> | undefined)?.[part];
  return (Array.isArray(node) ? node : []).map((s) => k.parse(String(s)));
}

// Makes `records` present on the instance, replacing items with the same key
// but a different value.
async function applyRecords(c: PiholeClient, kind: Kind, records: DnsRecordEntry[]) {
  const k = KINDS[kind];
  const current = await readRecords(c, kind);
  let added = 0;
  let replaced = 0;
  for (const rec of records) {
    const sameKey = current.filter((cur) => cur.key === rec.key);
    if (sameKey.some((cur) => cur.raw === rec.raw)) continue;
    for (const old of sameKey) {
      await c.deleteConfigArrayItem(k.path, old.raw);
      replaced++;
    }
    await c.addConfigArrayItem(k.path, rec.raw);
    added++;
  }
  return { added, replaced };
}

async function deleteKeys(c: PiholeClient, kind: Kind, keys: Set<string>) {
  const k = KINDS[kind];
  const current = await readRecords(c, kind);
  let deleted = 0;
  for (const cur of current.filter((r) => keys.has(r.key))) {
    await c.deleteConfigArrayItem(k.path, cur.raw);
    deleted++;
  }
  return { deleted };
}

export function dnsRouter(ctx: Ctx): Router {
  const r = express.Router();

  for (const kind of Object.keys(KINDS) as Kind[]) {
    const k = KINDS[kind];

    r.get(`/dns/${kind}`, wrap(async (_req, res) => {
      const data: Record<string, DnsRecordEntry[]> = {};
      const errors: Record<string, string> = {};
      for (const result of await ctx.fleet.runAll((c) => readRecords(c, kind))) {
        if (result.ok) data[result.instance] = result.data;
        else errors[result.instance] = result.error;
      }
      res.json(buildMatrix(ctx.fleet.names(), data, errors, (e) => e.key, ['value']));
    }));

    const applySchema = z.object({
      records: z.array(z.string().trim().regex(k.validate, 'Invalid record format').max(1000)).min(1).max(2000),
      instances: instancesSchema,
    });
    r.post(`/dns/${kind}/apply`, wrap(async (req, res) => {
      const body = parseBody(applySchema, req, res);
      if (!body || !checkInstances(ctx, body.instances, res)) return;
      const records = body.records.map((raw) => k.parse(raw.replace(/\s+/g, kind === 'hosts' ? ' ' : '')));
      const results = await ctx.fleet.runAll((c) => applyRecords(c, kind, records), body.instances);
      ctx.audit.record(userOf(req), `dns.${kind}.apply`, body.records.slice(0, 3).join('; '), results);
      res.json({ results });
    }));

    const deleteSchema = z.object({ keys: z.array(z.string().min(1)).min(1), instances: instancesSchema });
    r.post(`/dns/${kind}/delete`, wrap(async (req, res) => {
      const body = parseBody(deleteSchema, req, res);
      if (!body || !checkInstances(ctx, body.instances, res)) return;
      const keys = new Set(body.keys);
      const results = await ctx.fleet.runAll((c) => deleteKeys(c, kind, keys), body.instances);
      ctx.audit.record(userOf(req), `dns.${kind}.delete`, body.keys.slice(0, 3).join(', '), results);
      res.json({ results });
    }));

    const syncSchema = z.object({
      keys: z.array(z.string().min(1)).min(1),
      source: z.string().min(1),
      instances: instancesSchema,
    });
    r.post(`/dns/${kind}/sync`, wrap(async (req, res) => {
      const body = parseBody(syncSchema, req, res);
      if (!body || !checkInstances(ctx, [body.source, ...(body.instances ?? [])], res)) return;
      const keys = new Set(body.keys);
      const source = (await readRecords(ctx.fleet.get(body.source), kind)).filter((e) => keys.has(e.key));
      const sourceKeys = new Set(source.map((e) => e.key));
      const missingKeys = new Set([...keys].filter((key) => !sourceKeys.has(key)));
      const targets = (body.instances?.length ? body.instances : ctx.fleet.names()).filter((n) => n !== body.source);
      const results = await ctx.fleet.runAll(async (c) => {
        const applied = await applyRecords(c, kind, source);
        const removed = missingKeys.size ? await deleteKeys(c, kind, missingKeys) : { deleted: 0 };
        return { ...applied, ...removed };
      }, targets);
      ctx.audit.record(userOf(req), `dns.${kind}.sync`, `from ${body.source}: ${body.keys.slice(0, 3).join(', ')}`, results);
      res.json({ results });
    }));
  }
  return r;
}
