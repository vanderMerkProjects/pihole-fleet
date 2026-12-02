// Local DNS records (dns.hosts) and CNAME records (dns.cnameRecords). These are
// config arrays in Pi-hole v6, edited item by item.

import { isIP } from 'node:net';
import express, { type Router } from 'express';
import { z } from 'zod';
import { own } from '../../shared/safe.js';
import type { DnsRecordEntry } from '../../shared/types.js';
import { buildMatrix, parseCnameRecord, parseHostRecord } from '../fleet/diff.js';
import type { PiholeClient } from '../pihole/client.js';
import { checkInstances, type Ctx, instancesSchema, parseBody, userOf, wrap } from './context.js';

const LABEL = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/;

// Hostname check without nested regex quantifiers: split into labels and
// test each one (1–63 chars, letters/digits/_/-, no leading hyphen).
export function validHostname(name: string): boolean {
  const n = name.endsWith('.') ? name.slice(0, -1) : name;
  if (n.length === 0 || n.length > 253) return false;
  return n.split('.').every((label) => LABEL.test(label));
}

function validHost(raw: string): boolean {
  const parts = raw.trim().split(/\s+/);
  const ip = parts.at(0) ?? '';
  const names = parts.slice(1);
  return isIP(ip) !== 0 && names.length > 0 && names.every(validHostname);
}

function validCname(raw: string): boolean {
  const parts = raw.split(',');
  if (parts.length < 2 || parts.length > 3) return false;
  const ttl = parts.at(2);
  return (
    validHostname(parts.at(0) ?? '') && validHostname(parts.at(1) ?? '') && (ttl === undefined || /^\d+$/.test(ttl))
  );
}

const KINDS = {
  hosts: {
    path: 'dns.hosts',
    parse: parseHostRecord,
    valid: validHost,
    normalize: (raw: string) => raw.trim().replace(/\s+/g, ' '),
  },
  cname: {
    path: 'dns.cnameRecords',
    parse: parseCnameRecord,
    valid: validCname,
    normalize: (raw: string) => raw.replace(/\s+/g, ''),
  },
} as const;
type Kind = keyof typeof KINDS;

function kindDef(kind: Kind) {
  return kind === 'hosts' ? KINDS.hosts : KINDS.cname;
}

async function readRecords(c: PiholeClient, kind: Kind): Promise<DnsRecordEntry[]> {
  const k = kindDef(kind);
  const r = await c.getConfigElement<Record<string, unknown>>(k.path);
  // GET /config/dns/hosts returns { config: { dns: { hosts: [...] } } }
  let node: unknown = r.config;
  for (const part of k.path.split('.')) node = own(node as Record<string, unknown> | undefined, part);
  return (Array.isArray(node) ? node : []).map((s) => k.parse(String(s)));
}

// One matrix row per name: a dual-stack host has several lines (A and AAAA),
// shown together as "ip1 / ip2".
export function groupRecords(records: DnsRecordEntry[]): DnsRecordEntry[] {
  const byKey = new Map<string, DnsRecordEntry[]>();
  for (const r of records) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
  return [...byKey.entries()].map(([key, rs]) => {
    const sorted = [...rs].sort((a, b) => a.value.localeCompare(b.value));
    return { key, value: sorted.map((r) => r.value).join(' / '), raw: sorted.map((r) => r.raw).join('\n') };
  });
}

// For every name in `records`, makes the instance hold exactly those lines:
// missing lines are added first, then lines for that name that aren't wanted
// are removed — so a failed add never leaves a name without its old record.
async function applyRecords(c: PiholeClient, kind: Kind, records: DnsRecordEntry[]) {
  const k = kindDef(kind);
  const current = await readRecords(c, kind);
  const wanted = new Map<string, Set<string>>();
  for (const r of records) wanted.set(r.key, (wanted.get(r.key) ?? new Set()).add(k.normalize(r.raw)));
  let added = 0;
  let replaced = 0;
  for (const [key, lines] of wanted) {
    const have = current.filter((cur) => cur.key === key);
    const haveNorm = new Set(have.map((h) => k.normalize(h.raw)));
    for (const line of lines) {
      if (haveNorm.has(line)) continue;
      await c.addConfigArrayItem(k.path, line);
      added++;
    }
    for (const old of have) {
      if (lines.has(k.normalize(old.raw))) continue;
      await c.deleteConfigArrayItem(k.path, old.raw);
      replaced++;
    }
  }
  return { added, replaced };
}

async function deleteKeys(c: PiholeClient, kind: Kind, keys: Set<string>) {
  const k = kindDef(kind);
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
    const k = kindDef(kind);

    r.get(`/dns/${kind}`, wrap(async (_req, res) => {
      const data: Record<string, DnsRecordEntry[]> = {};
      const errors: Record<string, string> = {};
      for (const result of await ctx.fleet.runAll((c) => readRecords(c, kind))) {
        if (result.ok) data[result.instance] = result.data;
        else errors[result.instance] = result.error;
      }
      const grouped = Object.fromEntries(Object.entries(data).map(([i, recs]) => [i, groupRecords(recs)]));
      res.json(buildMatrix(ctx.fleet.names(), grouped, errors, (e) => e.key, ['value']));
    }));

    const applySchema = z.object({
      records: z
        .array(
          z
            .string()
            .trim()
            .max(1000)
            .refine(k.valid, { message: kind === 'hosts' ? 'Invalid record: expected "IP hostname [hostname…]"' : 'Invalid record: expected "alias,target[,ttl]"' })
        )
        .min(1)
        .max(2000),
      instances: instancesSchema,
    });
    r.post(`/dns/${kind}/apply`, wrap(async (req, res) => {
      const body = parseBody(applySchema, req, res);
      if (!body || !checkInstances(ctx, body.instances, res)) return;
      const records = body.records.map((raw) => k.parse(k.normalize(raw)));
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
      let source: DnsRecordEntry[];
      try {
        source = (await readRecords(ctx.fleet.get(body.source), kind)).filter((e) => keys.has(e.key));
      } catch (err) {
        res.status(502).json({ error: `Cannot read source ${body.source}: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
      const sourceKeys = new Set(source.map((e) => e.key));
      const missingKeys = new Set([...keys].filter((key) => !sourceKeys.has(key)));
      const targets = (body.instances ?? ctx.fleet.names()).filter((n) => n !== body.source);
      if (targets.length === 0) {
        res.status(400).json({ error: 'No target instances besides the source' });
        return;
      }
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
