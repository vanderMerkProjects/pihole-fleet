// Domains, adlists, groups and clients: presence matrix, apply-to-instances,
// delete-on-instances, and sync-from-source. All four share one adapter shape.

import { domainToASCII } from 'node:url';
import express, { type Router } from 'express';
import { z } from 'zod';
import type {
  ClientEntry,
  DomainEntry,
  GroupEntry,
  InstanceResult,
  ListEntry,
  PiGroup,
} from '../../shared/types.js';
import {
  buildMatrix,
  domainKey,
  groupNames,
  listKey,
  namesToIds,
  normalizeClient,
  normalizeDomain,
  normalizeGroup,
  normalizeList,
} from '../fleet/diff.js';
import { errorResult } from '../fleet/fleet.js';
import { field } from '../../shared/safe.js';
import { PiholeApiError, type PiholeClient } from '../pihole/client.js';
import { type ApiRegistry, documented } from '../api/registry.js';
import { type Ctx, mapLimit, parseBody, readable, resolveTargets, targetFields, userOf, wrap } from './context.js';

export interface Adapter<E extends object> {
  path: string;
  label: string;
  schema: z.ZodType<E>;
  keyOf: (e: E) => string;
  compareFields: (keyof E)[];
  usesGroups: boolean;
  // Whether an entry's key can change: done as add-new-then-delete-old, which
  // would strip a group from every entry that uses it.
  renamable: boolean;
  groupsOf: (e: E) => string[];
  read: (c: PiholeClient, groups: PiGroup[]) => Promise<E[]>;
  upsert: (c: PiholeClient, e: E, groupIds: number[]) => Promise<unknown>;
  remove: (c: PiholeClient, entries: E[]) => Promise<void>;
}

const groupNamesSchema = z.array(z.string().min(1).max(200)).default([]);
const comment = z.string().max(2000).nullable().default(null);

// The form Pi-hole stores an exact domain in: punycode when it has non-ASCII
// characters, then lowercase. Keys compared before writing must use it too,
// or `EXAMPLE.COM` looks like a different entry from the `example.com` it
// overwrites. Regex patterns are stored as given.
export function canonicalDomain(domain: string): string {
  const isAscii = [...domain].every((ch) => ch.charCodeAt(0) < 0x80);
  // An invalid name is passed on as typed, for Pi-hole to refuse.
  const ascii = isAscii ? domain : domainToASCII(domain) || domain;
  return ascii.toLowerCase();
}

const domainAdapter: Adapter<DomainEntry> = {
  path: 'domains',
  label: 'domain',
  schema: z
    .object({
      domain: z.string().trim().min(1).max(1000),
      type: z.enum(['allow', 'deny']),
      kind: z.enum(['exact', 'regex']),
      comment,
      groups: groupNamesSchema,
      enabled: z.boolean().default(true),
    })
    .transform((d) => (d.kind === 'exact' ? { ...d, domain: canonicalDomain(d.domain) } : d)) as unknown as z.ZodType<DomainEntry>,
  keyOf: domainKey,
  compareFields: ['enabled', 'comment', 'groups'],
  usesGroups: true,
  renamable: true,
  groupsOf: (e) => e.groups,
  read: async (c, groups) => {
    const names = groupNames(groups);
    return (await c.getDomains()).map((d) => normalizeDomain(d, names));
  },
  upsert: (c, e, ids) => c.upsertDomain({ ...e, groups: ids }),
  remove: (c, es) => c.deleteDomains(es),
};

const listAdapter: Adapter<ListEntry> = {
  path: 'lists',
  label: 'list',
  schema: z.object({
    address: z.string().trim().min(1).max(2000),
    type: z.enum(['block', 'allow']),
    comment,
    groups: groupNamesSchema,
    enabled: z.boolean().default(true),
  }) as z.ZodType<ListEntry>,
  keyOf: listKey,
  compareFields: ['enabled', 'comment', 'groups'],
  usesGroups: true,
  renamable: true,
  groupsOf: (e) => e.groups,
  read: async (c, groups) => {
    const names = groupNames(groups);
    return (await c.getLists()).map((l) => normalizeList(l, names));
  },
  upsert: (c, e, ids) =>
    c.upsertList({ address: e.address, type: e.type, comment: e.comment, groups: ids, enabled: e.enabled }),
  remove: (c, es) => c.deleteLists(es),
};

const groupAdapter: Adapter<GroupEntry> = {
  path: 'groups',
  label: 'group',
  schema: z.object({
    name: z.string().trim().min(1).max(200),
    comment,
    enabled: z.boolean().default(true),
  }) as z.ZodType<GroupEntry>,
  keyOf: (g) => g.name,
  compareFields: ['enabled', 'comment'],
  usesGroups: false,
  renamable: false,
  groupsOf: () => [],
  read: async (_c, groups) => groups.map(normalizeGroup),
  upsert: (c, e) => c.upsertGroup(e),
  remove: (c, es) => c.deleteGroups(es.map((g) => g.name).filter((n) => n !== 'Default')),
};

const clientAdapter: Adapter<ClientEntry> = {
  path: 'clients',
  label: 'client',
  schema: z.object({
    client: z.string().trim().min(1).max(500),
    comment,
    groups: groupNamesSchema,
  }) as z.ZodType<ClientEntry>,
  keyOf: (c) => c.client.toLowerCase(),
  compareFields: ['comment', 'groups'],
  usesGroups: true,
  renamable: true,
  groupsOf: (e) => e.groups,
  read: async (c, groups) => {
    const names = groupNames(groups);
    return (await c.getClients()).map((cl) => normalizeClient(cl, names));
  },
  upsert: (c, e, ids) => c.upsertClient({ client: e.client, comment: e.comment, groups: ids }),
  remove: (c, es) => c.deleteClients(es.map((e) => e.client)),
};

export const adapters = [domainAdapter, listAdapter, groupAdapter, clientAdapter] as Adapter<object>[];

export interface ApplyStats {
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  createdGroups: string[];
}

// Upserts `entries` on one instance, mapping group names to that instance's ids.
export async function applyOnInstance<E extends object>(
  a: Adapter<E>,
  c: PiholeClient,
  entries: E[],
  createMissingGroups: boolean,
  current?: Map<string, E>
): Promise<ApplyStats> {
  const stats: ApplyStats = { created: 0, updated: 0, unchanged: 0, deleted: 0, createdGroups: [] };
  let groups = a.usesGroups ? await c.getGroups() : [];

  if (a.usesGroups) {
    const wanted = [...new Set(entries.flatMap((e) => a.groupsOf(e)))];
    const { missing } = namesToIds(wanted, groups);
    if (missing.length) {
      if (!createMissingGroups) {
        throw new Error(`Group(s) missing on ${c.name}: ${missing.join(', ')} — create them first or allow creating missing groups.`);
      }
      for (const name of missing) {
        await c.upsertGroup({ name, comment: null, enabled: true });
        stats.createdGroups.push(name);
      }
      groups = await c.getGroups();
    }
  }

  const failures: string[] = [];
  await mapLimit(entries, 4, async (e) => {
    const existing = current?.get(a.keyOf(e));
    if (existing && sameFields(a, existing, e)) {
      stats.unchanged++;
      return;
    }
    try {
      const ids = a.usesGroups ? namesToIds(a.groupsOf(e), groups).ids : [];
      const r = await a.upsert(c, e, ids);
      if (r === 'created') stats.created++;
      else stats.updated++;
    } catch (err) {
      failures.push(`${a.keyOf(e)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  if (failures.length) {
    const more = failures.length > 5 ? ` (+${failures.length - 5} more)` : '';
    throw new Error(`${failures.length} ${a.label}(s) failed: ${failures.slice(0, 5).join('; ')}${more}`);
  }
  return stats;
}

// Pi-hole's batch delete reports no per-item outcome (204 when anything was
// deleted, 404 when nothing was), so read back and fail on whatever is still
// there: a deletion that didn't happen must not count as done.
export async function removeVerified<E extends object>(a: Adapter<E>, c: PiholeClient, deletes: E[]): Promise<void> {
  if (!deletes.length) return;
  try {
    await a.remove(c, deletes);
  } catch (err) {
    if (!(err instanceof PiholeApiError && err.status === 404)) throw err;
  }
  const left = new Set((await a.read(c, await c.getGroups())).map((e) => a.keyOf(e)));
  // Pi-hole's Default group can't be deleted and is never attempted.
  const stuck = deletes.map((e) => a.keyOf(e)).filter((k) => left.has(k) && !(a.path === 'groups' && k === 'Default'));
  if (stuck.length) {
    const more = stuck.length > 5 ? ` (+${stuck.length - 5} more)` : '';
    throw new Error(`${stuck.length} ${a.label}(s) could not be deleted: ${stuck.slice(0, 5).join(', ')}${more}`);
  }
}

// Whether two entries under the same key hold the same settings, as Pi-hole
// stores them: group names are a set (read back sorted, a request has any
// order), and an empty comment is read back as none.
function sameFields<E extends object>(a: Adapter<E>, x: E, y: E): boolean {
  const norm = (v: unknown) =>
    JSON.stringify(Array.isArray(v) ? [...new Set(v.map(String))].sort() : v === '' || v === undefined ? null : v);
  return a.compareFields.every((f) => norm(field(x, f)) === norm(field(y, f)));
}

// Replaces the entry stored under `from` with `entry` on one instance. The new
// entry goes in first, so a failure leaves both rather than neither. An
// instance without the old entry simply gets the new one. An instance that
// already has a different entry under the new key is refused: replacing would
// overwrite that entry's own comment, groups and state. Afterwards the new
// entry is checked again: a concurrent delete or a rename the other way (B to
// A while this one moves A to B) can have removed it, and writing it back
// keeps the rename from ending with neither. One that is there but was edited
// meanwhile is left as it is.
export async function renameOnInstance<E extends object>(
  a: Adapter<E>,
  c: PiholeClient,
  from: string,
  entry: E,
  createMissingGroups: boolean
): Promise<ApplyStats> {
  const to = a.keyOf(entry);
  if (to === from) return applyOnInstance(a, c, [entry], createMissingGroups);
  const current = await a.read(c, await c.getGroups());
  // An identical entry under the new key is what an earlier attempt left when
  // its delete failed, so a retry finishes it. A different one is someone
  // else's entry, which the rename must not overwrite.
  const taken = current.find((e) => a.keyOf(e) === to);
  if (taken && !sameFields(a, taken, entry)) {
    throw new Error(`${to} already exists on ${c.name}: edit or delete that ${a.label} instead`);
  }
  const old = current.filter((e) => a.keyOf(e) === from);
  const stats = await applyOnInstance(a, c, [entry], createMissingGroups, new Map(current.map((e) => [a.keyOf(e), e])));
  await removeVerified(a, c, old);
  stats.deleted = old.length;
  if (!(await a.read(c, await c.getGroups())).some((e) => a.keyOf(e) === to)) {
    const again = await applyOnInstance(a, c, [entry], createMissingGroups);
    stats.created += again.created;
    stats.updated += again.updated;
  }
  return stats;
}

export function entriesRouter(ctx: Ctx, registry: ApiRegistry): Router {
  const r = express.Router();
  const api = documented(r, registry, 'Lists');

  for (const a of adapters) {
    const readAll = async (names: string[]) => {
      const data: Record<string, object[]> = {};
      const errors: Record<string, string> = {};
      const results = await ctx.fleet.runAll(async (c) => a.read(c, await c.getGroups()), names);
      for (const res of results) {
        if (res.ok) data[res.instance] = res.data;
        else errors[res.instance] = res.error;
      }
      return buildMatrix(names, data, errors, a.keyOf, a.compareFields, ctx.cfg.sites.compareGroups(names));
    };

    api.get(`/${a.path}`, { scope: 'read', summary: `${a.path}: every entry, compared within each site`, bySite: true }, wrap(async (req, res) => {
      const names = readable(ctx, req, res);
      if (names) res.json(await readAll(names));
    }));

    const applySchema = z.object({
      entries: z.array(a.schema).min(1).max(5000),
      ...targetFields,
      createMissingGroups: z.boolean().default(false),
    });
    api.post(`/${a.path}/apply`, { scope: 'entries', summary: `${a.path}: add or change entries`, body: applySchema }, wrap(async (req, res) => {
      const body = parseBody(applySchema, req, res);
      if (!body) return;
      const targets = resolveTargets(ctx, req, body, res);
      if (!targets) return;
      const results = await ctx.fleet.runAll(
        (c) => applyOnInstance(a, c, body.entries as object[], body.createMissingGroups),
        targets
      );
      ctx.audit.record(userOf(req), `${a.path}.apply`, summarize(body.entries.map(a.keyOf)), results);
      res.json({ results });
    }));

    if (a.renamable) {
      const renameSchema = z.object({
        from: z.string().min(1).max(3000),
        entry: a.schema,
        ...targetFields,
        createMissingGroups: z.boolean().default(false),
      });
      api.post(
        `/${a.path}/rename`,
        {
          scope: 'entries',
          summary: `${a.path}: replace an entry with one under a new key`,
          description: 'Adds `entry`, then deletes the entry whose key is `from`, on each instance.',
          body: renameSchema,
        },
        wrap(async (req, res) => {
          const body = parseBody(renameSchema, req, res);
          if (!body) return;
          const targets = resolveTargets(ctx, req, body, res);
          if (!targets) return;
          const entry = body.entry as object;
          const results = await ctx.fleet.runAll(
            (c) => renameOnInstance(a, c, body.from, entry, body.createMissingGroups),
            targets
          );
          ctx.audit.record(userOf(req), `${a.path}.rename`, `${body.from} → ${a.keyOf(entry)}`, results);
          res.json({ results });
        })
      );
    }

    const deleteSchema = z.object({
      keys: z.array(z.string().min(1)).min(1).max(5000),
      ...targetFields,
    });
    api.post(`/${a.path}/delete`, { scope: 'entries', summary: `${a.path}: delete entries by key`, body: deleteSchema }, wrap(async (req, res) => {
      const body = parseBody(deleteSchema, req, res);
      if (!body) return;
      const targets = resolveTargets(ctx, req, body, res);
      if (!targets) return;
      const keys = new Set(body.keys);
      const results = await ctx.fleet.runAll(async (c) => {
        const present = (await a.read(c, await c.getGroups())).filter((e) => keys.has(a.keyOf(e)));
        await a.remove(c, present);
        return { deleted: present.length };
      }, targets);
      ctx.audit.record(userOf(req), `${a.path}.delete`, summarize(body.keys), results);
      res.json({ results });
    }));

    // Flip only `enabled` on the entries each instance already has, keeping
    // that instance's own comment and groups. Instances without the entry are
    // left alone.
    const enabledSchema = z.object({
      keys: z.array(z.string().min(1)).min(1).max(5000),
      enabled: z.boolean(),
      ...targetFields,
    });
    api.post(`/${a.path}/set-enabled`, { scope: 'entries', summary: `${a.path}: enable or disable entries`, body: enabledSchema }, wrap(async (req, res) => {
      const body = parseBody(enabledSchema, req, res);
      if (!body) return;
      const targets = resolveTargets(ctx, req, body, res);
      if (!targets) return;
      if (!a.compareFields.includes('enabled' as keyof object)) {
        res.status(400).json({ error: `${a.label}s have no enabled state` });
        return;
      }
      const keys = new Set(body.keys);
      const results = await ctx.fleet.runAll(async (c) => {
        const current = (await a.read(c, await c.getGroups())).filter((e) => keys.has(a.keyOf(e)));
        const changed = current
          .filter((e) => (e as { enabled?: boolean }).enabled !== body.enabled)
          .map((e) => ({ ...e, enabled: body.enabled }));
        return applyOnInstance(a, c, changed, false);
      }, targets);
      ctx.audit.record(userOf(req), `${a.path}.${body.enabled ? 'enable' : 'disable'}`, summarize(body.keys), results);
      res.json({ results });
    }));

    // Make the targets match `source` for the given keys: copy entries the
    // source has, delete those it doesn't.
    const syncSchema = z.object({
      keys: z.array(z.string().min(1)).min(1).max(5000),
      source: z.string().min(1),
      ...targetFields,
      createMissingGroups: z.boolean().default(true),
    });
    api.post(`/${a.path}/sync`, { scope: 'entries', summary: `${a.path}: copy entries from one instance to others`, body: syncSchema }, wrap(async (req, res) => {
      const body = parseBody(syncSchema, req, res);
      if (!body) return;
      const all = resolveTargets(ctx, req, body, res, { sources: [body.source] });
      if (!all) return;
      const keys = new Set(body.keys);
      let sourceEntries: object[];
      try {
        const src = ctx.fleet.get(body.source);
        sourceEntries = (await a.read(src, await src.getGroups())).filter((e) => keys.has(a.keyOf(e)));
      } catch (err) {
        const e = errorResult(body.source, err);
        res.status(502).json({ error: `Cannot read source ${body.source}: ${e.ok ? '' : e.error}` });
        return;
      }
      const sourceKeys = new Set(sourceEntries.map(a.keyOf));
      const targets = all.filter((n) => n !== body.source);
      if (targets.length === 0) {
        res.status(400).json({ error: 'No target instances besides the source' });
        return;
      }
      const results: InstanceResult[] = await ctx.fleet.runAll(async (c) => {
        const current = await a.read(c, await c.getGroups());
        const currentByKey = new Map(current.map((e) => [a.keyOf(e), e]));
        const toDelete = current.filter((e) => keys.has(a.keyOf(e)) && !sourceKeys.has(a.keyOf(e)));
        const stats = sourceEntries.length
          ? await applyOnInstance(a, c, sourceEntries, body.createMissingGroups, currentByKey)
          : { created: 0, updated: 0, unchanged: 0, deleted: 0, createdGroups: [] };
        await a.remove(c, toDelete);
        stats.deleted = toDelete.length;
        return stats;
      }, targets);
      ctx.audit.record(userOf(req), `${a.path}.sync`, `from ${body.source}: ${summarize(body.keys)}`, results, [body.source]);
      res.json({ results });
    }));
  }

  return r;
}

function summarize(keys: string[]): string {
  return keys.length <= 3 ? keys.join(', ') : `${keys.slice(0, 3).join(', ')} (+${keys.length - 3} more)`;
}
