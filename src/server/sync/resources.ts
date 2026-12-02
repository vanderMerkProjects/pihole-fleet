// How sync reads and writes each resource type. List resources reuse the
// adapters behind the list pages; DNS records reuse the record helpers.

import { field } from '../../shared/safe.js';
import type { DnsRecordEntry, SyncResource } from '../../shared/types.js';
import { globMatch, parseCnameRecord, parseHostRecord } from '../fleet/diff.js';
import { PiholeApiError, type PiholeClient } from '../pihole/client.js';
import { groupRecords, type Kind, kindDef, mergeRecords, readRecords, writeRecords } from '../routes/dns.js';
import { type Adapter, adapters, applyOnInstance } from '../routes/entries.js';

export interface SyncItem {
  value: unknown;
  hash: string;
  modified?: number;
}

export interface ResourceHandler {
  id: SyncResource;
  // DNS record changes can restart the resolver: apply one instance at a time.
  rolling: boolean;
  read(c: PiholeClient): Promise<Map<string, SyncItem>>;
  // `upserts` are values read from the source instance; `deletes` are values
  // read from this instance.
  apply(c: PiholeClient, upserts: unknown[], deletes: unknown[]): Promise<void>;
}

function adapterHandler(id: SyncResource, path: string): ResourceHandler {
  const a = adapters.find((x) => x.path === path) as Adapter<object> | undefined;
  if (!a) throw new Error(`No adapter for ${path}`);
  return {
    id,
    rolling: false,
    async read(c) {
      const entries = await a.read(c, await c.getGroups());
      return new Map(
        entries.map((e) => [
          a.keyOf(e),
          {
            value: e,
            hash: JSON.stringify(a.compareFields.map((f) => field(e, f))),
            modified: (e as { modified?: number }).modified,
          },
        ])
      );
    },
    async apply(c, upserts, deletes) {
      if (upserts.length) await applyOnInstance(a, c, upserts as object[], true);
      if (deletes.length) await removeVerified(a, c, deletes as object[], id === 'groups');
    },
  };
}

// Pi-hole's batch delete reports no per-item outcome (204 when anything was
// deleted, 404 when nothing was), so read back and fail on whatever is still
// there: a deletion that didn't happen must not count as synced.
async function removeVerified(a: Adapter<object>, c: PiholeClient, deletes: object[], groups: boolean): Promise<void> {
  try {
    await a.remove(c, deletes);
  } catch (err) {
    if (!(err instanceof PiholeApiError && err.status === 404)) throw err;
  }
  const left = new Set((await a.read(c, await c.getGroups())).map((e) => a.keyOf(e)));
  // Pi-hole's Default group can't be deleted and is never attempted.
  const stuck = deletes.map((e) => a.keyOf(e)).filter((k) => left.has(k) && !(groups && k === 'Default'));
  if (stuck.length) {
    const more = stuck.length > 5 ? ` (+${stuck.length - 5} more)` : '';
    throw new Error(`${stuck.length} ${a.label}(s) could not be deleted: ${stuck.slice(0, 5).join(', ')}${more}`);
  }
}

function dnsHandler(id: SyncResource, kind: Kind): ResourceHandler {
  const def = kindDef(kind);
  const parse = kind === 'hosts' ? parseHostRecord : parseCnameRecord;
  return {
    id,
    rolling: true,
    async read(c) {
      const grouped = groupRecords(await readRecords(c, kind));
      return new Map(grouped.map((r) => [r.key, { value: r, hash: r.value }]));
    },
    async apply(c, upserts, deletes) {
      const current = await readRecords(c, kind);
      const wanted = (upserts as DnsRecordEntry[]).flatMap((r) => r.raw.split('\n').map(parse));
      const { next } = mergeRecords(current, wanted, def.normalize);
      const gone = new Set((deletes as DnsRecordEntry[]).map((r) => r.key));
      const kept = next.filter((line) => !gone.has(parse(line).key));
      await writeRecords(c, kind, kept, current.map((r) => r.raw));
    },
  };
}

export const HANDLERS: Record<SyncResource, ResourceHandler> = {
  groups: adapterHandler('groups', 'groups'),
  domains: adapterHandler('domains', 'domains'),
  lists: adapterHandler('lists', 'lists'),
  clients: adapterHandler('clients', 'clients'),
  dnsHosts: dnsHandler('dnsHosts', 'hosts'),
  dnsCnames: dnsHandler('dnsCnames', 'cname'),
};

export function handlerFor(resource: SyncResource): ResourceHandler {
  return field(HANDLERS, resource);
}

// Include/exclude filter on entry keys: no include patterns means "all".
export function keyFilter(include: string[], exclude: string[]): (key: string) => boolean {
  return (key) =>
    (include.length === 0 || include.some((p) => globMatch(p, key))) && !exclude.some((p) => globMatch(p, key));
}
