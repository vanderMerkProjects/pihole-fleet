// Local DNS records (dns.hosts) and CNAME records (dns.cnameRecords). These are
// config arrays in Pi-hole v6, edited item by item.

import { isIP } from 'node:net';
import express, { type Router } from 'express';
import { z } from 'zod';
import { own } from '../../shared/safe.js';
import type { DnsRecordEntry } from '../../shared/types.js';
import { buildMatrix, nestPath, parseCnameRecord, parseHostRecord } from '../fleet/diff.js';
import type { PiholeClient } from '../pihole/client.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { type Ctx, parseBody, readable, resolveTargets, targetFields, userOf, wrap } from './context.js';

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
export type Kind = keyof typeof KINDS;

export function kindDef(kind: Kind) {
  return kind === 'hosts' ? KINDS.hosts : KINDS.cname;
}

export async function readRecords(c: PiholeClient, kind: Kind): Promise<DnsRecordEntry[]> {
  const k = kindDef(kind);
  const r = await c.getConfigElement<Record<string, unknown>>(k.path);
  // GET /config/dns/hosts returns { config: { dns: { hosts: [...] } } }
  let node: unknown = r.config;
  for (const part of k.path.split('.')) node = own(node as Record<string, unknown> | undefined, part);
  // A missing or malformed array is an error, never "no records": treating it
  // as empty would make sync delete every record elsewhere.
  if (!Array.isArray(node)) throw new Error(`${c.name} returned no ${k.path} list`);
  return node.map((s) => k.parse(String(s)));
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

// Writes the instance's whole record list in one PATCH: a single resolver
// restart per instance (CNAME changes restart FTL), and a replacement never
// passes through a state with duplicate names, which Pi-hole rejects.
export async function writeRecords(c: PiholeClient, kind: Kind, next: string[], current: string[]): Promise<boolean> {
  if (next.length === current.length && next.every((line, i) => line === current.at(i))) return false;
  await c.patchConfig(nestPath(kindDef(kind).path, next));
  return true;
}

// For every name in `records`, makes the instance hold exactly those lines.
// Other names keep their lines and their order.
export function mergeRecords(
  current: DnsRecordEntry[],
  records: DnsRecordEntry[],
  normalize: (raw: string) => string
): { next: string[]; added: number; replaced: number } {
  const wanted = new Map<string, string[]>();
  for (const r of records) {
    const lines = wanted.get(r.key) ?? [];
    const line = normalize(r.raw);
    if (!lines.includes(line)) lines.push(line);
    wanted.set(r.key, lines);
  }
  const next: string[] = [];
  const placed = new Set<string>();
  let added = 0;
  let replaced = 0;
  for (const cur of current) {
    const lines = wanted.get(cur.key);
    if (!lines) {
      next.push(cur.raw);
      continue;
    }
    if (placed.has(cur.key)) continue;
    // First line of a wanted name: put its desired lines here.
    placed.add(cur.key);
    const have = current.filter((c) => c.key === cur.key).map((c) => normalize(c.raw));
    for (const line of lines) {
      next.push(line);
      if (!have.includes(line)) added++;
    }
    replaced += have.filter((h) => !lines.includes(h)).length;
  }
  for (const [key, lines] of wanted) {
    if (placed.has(key)) continue;
    next.push(...lines);
    added += lines.length;
  }
  return { next, added, replaced };
}

// Sets `records` and removes every line of the names in `remove`, in one
// read and one PATCH: a second read right after the first write could hit the
// resolver while it restarts.
async function applyRecords(c: PiholeClient, kind: Kind, records: DnsRecordEntry[], remove: Set<string> = new Set()) {
  const current = await readRecords(c, kind);
  const kept = current.filter((r) => !remove.has(r.key));
  const { next, added, replaced } = mergeRecords(kept, records, kindDef(kind).normalize);
  await writeRecords(c, kind, next, current.map((r) => r.raw));
  return { added, replaced, deleted: current.length - kept.length };
}

async function deleteKeys(c: PiholeClient, kind: Kind, keys: Set<string>) {
  const current = await readRecords(c, kind);
  const keep = current.filter((r) => !keys.has(r.key));
  await writeRecords(c, kind, keep.map((r) => r.raw), current.map((r) => r.raw));
  return { deleted: current.length - keep.length };
}

// Record changes can restart the resolver (CNAMEs always do), so instances
// are changed one at a time and each must answer again before the next.
const ROLLING = { healthCheck: true };

const kindLabel = (kind: Kind) => (kind === 'hosts' ? 'host records' : 'CNAME records');

export function dnsRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Local DNS');

  for (const kind of Object.keys(KINDS) as Kind[]) {
    const k = kindDef(kind);

    api.get(`/dns/${kind}`, { scope: 'read', summary: `Local DNS ${kindLabel(kind)}: every record, compared within each site`, bySite: true }, wrap(async (req, res) => {
      const names = readable(ctx, req, res);
      if (!names) return;
      const data: Record<string, DnsRecordEntry[]> = {};
      const errors: Record<string, string> = {};
      for (const result of await ctx.fleet.runAll((c) => readRecords(c, kind), names)) {
        if (result.ok) data[result.instance] = result.data;
        else errors[result.instance] = result.error;
      }
      const grouped = Object.fromEntries(Object.entries(data).map(([i, recs]) => [i, groupRecords(recs)]));
      res.json(buildMatrix(names, grouped, errors, (e) => e.key, ['value'], ctx.cfg.sites.compareGroups(names)));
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
      ...targetFields,
    });
    api.post(`/dns/${kind}/apply`, { scope: 'entries', summary: `Local DNS ${kindLabel(kind)}: add or change records`, body: applySchema }, wrap(async (req, res) => {
      const body = parseBody(applySchema, req, res);
      if (!body) return;
      const targets = resolveTargets(ctx, req, body, res);
      if (!targets) return;
      const records = body.records.map((raw) => k.parse(k.normalize(raw)));
      const results = await ctx.fleet.runSequential((c) => applyRecords(c, kind, records), targets, ROLLING);
      ctx.audit.record(userOf(req), `dns.${kind}.apply`, body.records.slice(0, 3).join('; '), results);
      res.json({ results });
    }));

    const deleteSchema = z.object({ keys: z.array(z.string().min(1)).min(1), ...targetFields });
    api.post(`/dns/${kind}/delete`, { scope: 'entries', summary: `Local DNS ${kindLabel(kind)}: delete records by key`, body: deleteSchema }, wrap(async (req, res) => {
      const body = parseBody(deleteSchema, req, res);
      if (!body) return;
      const targets = resolveTargets(ctx, req, body, res);
      if (!targets) return;
      const keys = new Set(body.keys);
      const results = await ctx.fleet.runSequential((c) => deleteKeys(c, kind, keys), targets, ROLLING);
      ctx.audit.record(userOf(req), `dns.${kind}.delete`, body.keys.slice(0, 3).join(', '), results);
      res.json({ results });
    }));

    const syncSchema = z.object({
      keys: z.array(z.string().min(1)).min(1),
      source: z.string().min(1),
      ...targetFields,
    });
    api.post(`/dns/${kind}/sync`, { scope: 'entries', summary: `Local DNS ${kindLabel(kind)}: copy records from one instance to others`, body: syncSchema }, wrap(async (req, res) => {
      const body = parseBody(syncSchema, req, res);
      if (!body) return;
      const all = resolveTargets(ctx, req, body, res, { sources: [body.source] });
      if (!all) return;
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
      const targets = all.filter((n) => n !== body.source);
      if (targets.length === 0) {
        res.status(400).json({ error: 'No target instances besides the source' });
        return;
      }
      const results = await ctx.fleet.runSequential((c) => applyRecords(c, kind, source, missingKeys), targets, ROLLING);
      ctx.audit.record(userOf(req), `dns.${kind}.sync`, `from ${body.source}: ${body.keys.slice(0, 3).join(', ')}`, results, [body.source]);
      res.json({ results });
    }));
  }
  return r;
}
