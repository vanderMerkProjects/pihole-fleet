// Query log across instances: Pi-hole's filters, its rows, and merging the
// newest rows of several instances into one page.

import type {
  DomainKind,
  DomainType,
  ListType,
  PiDomain,
  PiList,
  QueryFilters,
  QueryPosition,
  QueryRow,
  QueryRule,
  QuerySuggestions,
} from '../../shared/types.js';
import { PiholeApiError } from '../pihole/client.js';

// Statuses Pi-hole counts as blocked.
const BLOCKED = new Set([
  'GRAVITY',
  'REGEX',
  'DENYLIST',
  'EXTERNAL_BLOCKED_IP',
  'EXTERNAL_BLOCKED_NULL',
  'EXTERNAL_BLOCKED_NXRA',
  'EXTERNAL_BLOCKED_EDE15',
  'GRAVITY_CNAME',
  'REGEX_CNAME',
  'DENYLIST_CNAME',
  'SPECIAL_DOMAIN',
  'DBBUSY',
]);

// An IPv4 address (or part of one, with `*`), or anything with a colon (IPv6).
const IP_LIKE = /^[\d.*]+$|^[\da-f.*]*:[\da-f:.*]*$/i;

const clean = (v: string | undefined) => {
  const t = v?.trim();
  return t ? t : undefined;
};

// Pi-hole's query parameters for the filters. Pi-hole ignores parameters it
// doesn't know, so a wrong name would silently show everything.
export function filterParams(f: QueryFilters): Record<string, string | undefined> {
  const client = clean(f.client);
  const ip = client !== undefined && IP_LIKE.test(client);
  return {
    domain: clean(f.domain),
    status: clean(f.status),
    type: clean(f.type),
    upstream: clean(f.upstream),
    client_ip: ip ? client : undefined,
    client_name: ip ? undefined : client,
  };
}

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === 'object' ? (v as Raw) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function badResponse(instance: string): PiholeApiError {
  return new PiholeApiError(`Unexpected query log from ${instance}`, 502, 'bad_response');
}

// Pi-hole's `list_id`: 0 and up is an allow/deny entry (exact or regex), -1
// is none, and -2, -3, … are adlists 0, 1, …. Anything else is unknown.
export function decodeListId(v: unknown): QueryRule | null {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v === -1) return null;
  return v >= 0 ? { source: 'domain', id: v, entry: null } : { source: 'list', id: -v - 2, entry: null };
}

function toRow(instance: string, raw: unknown): QueryRow {
  const r = obj(raw);
  if (typeof r.id !== 'number' || typeof r.time !== 'number' || typeof r.domain !== 'string') throw badResponse(instance);
  const client = obj(r.client);
  const reply = obj(r.reply);
  const status = str(r.status);
  return {
    instance,
    id: r.id,
    time: r.time,
    type: str(r.type) ?? '',
    domain: r.domain,
    cname: str(r.cname),
    status,
    blocked: status !== null && BLOCKED.has(status),
    clientIp: str(client.ip) ?? '',
    clientName: str(client.name),
    reply: str(reply.type),
    replyMs: typeof reply.time === 'number' && reply.time > 0 ? reply.time * 1000 : null,
    upstream: str(r.upstream),
    dnssec: str(r.dnssec),
    rule: decodeListId(r.list_id),
  };
}

// One instance's answer to /api/queries. A missing list is an error, never
// "no queries". `earliest` is where the queries Pi-hole keeps in memory begin
// (Unix seconds); null when it doesn't say.
export function parseQueries(
  instance: string,
  body: unknown
): { rows: QueryRow[]; cursor: number | null; earliest: number | null } {
  const b = obj(body);
  if (!Array.isArray(b.queries)) throw badResponse(instance);
  return {
    rows: b.queries.map((q) => toRow(instance, q)),
    cursor: typeof b.cursor === 'number' ? b.cursor : null,
    earliest: typeof b.earliest_timestamp === 'number' && b.earliest_timestamp > 0 ? b.earliest_timestamp : null,
  };
}

// Whether a log starting at `from` reaches back past the queries an instance
// keeps in memory, into its long-term database. Without a start it never
// does; when the instance doesn't say where memory begins, assume it might.
export function reachesPastMemory(from: number | undefined, earliest: number | null): boolean {
  return from !== undefined && (earliest === null || from < earliest);
}

// ── Which rule decided a query ──────────────────────────────────────────────

type DomainRule = NonNullable<Extract<QueryRule, { source: 'domain' }>['entry']>;
type ListRule = NonNullable<Extract<QueryRule, { source: 'list' }>['entry']>;

export interface RuleLookup {
  // null when the instance's entries could not be read.
  domains: ReadonlyMap<number, DomainRule> | null;
  lists: ReadonlyMap<number, ListRule> | null;
}

// Fills in each row's rule from its instance's entries. An id the instance no
// longer has stays unresolved (entry null): that is "unknown", not an error.
export function resolveRules(rows: QueryRow[], lookups: ReadonlyMap<string, RuleLookup>): QueryRow[] {
  return rows.map((row) => {
    const rule = row.rule;
    const lookup = lookups.get(row.instance);
    if (!rule || !lookup) return row;
    if (rule.source === 'domain') return { ...row, rule: { ...rule, entry: lookup.domains?.get(rule.id) ?? null } };
    return { ...row, rule: { ...rule, entry: lookup.lists?.get(rule.id) ?? null } };
  });
}

export const domainsById = (ds: PiDomain[]): Map<number, DomainRule> =>
  new Map(ds.map((d) => [d.id, { domain: d.domain, type: d.type as DomainType, kind: d.kind as DomainKind }]));
export const listsById = (ls: PiList[]): Map<number, ListRule> =>
  new Map(ls.map((l) => [l.id, { address: l.address, type: l.type as ListType }]));

interface Cached<T> {
  at: number;
  byId: ReadonlyMap<number, T>;
}

interface RuleSource {
  name: string;
  getDomains(): Promise<PiDomain[]>;
  getLists(): Promise<PiList[]>;
}

// Each instance's allow/deny entries and adlists, kept for a short while: the
// live query log asks every two seconds, and these rarely change. An id that
// isn't known yet (an entry added since) reads them again, at most every few
// seconds.
export class RuleBook {
  private readonly domains = new Map<string, Cached<DomainRule>>();
  private readonly lists = new Map<string, Cached<ListRule>>();

  constructor(
    private readonly maxAgeMs = 60_000,
    private readonly retryMs = 5_000,
    private readonly now: () => number = Date.now
  ) {}

  private async read<T>(
    cache: Map<string, Cached<T>>,
    name: string,
    ids: number[],
    fetch: () => Promise<ReadonlyMap<number, T>>
  ): Promise<ReadonlyMap<number, T> | null> {
    if (!ids.length) return null;
    const hit = cache.get(name);
    const age = hit ? this.now() - hit.at : Infinity;
    const stale = age > this.maxAgeMs || (age > this.retryMs && ids.some((id) => !hit?.byId.has(id)));
    if (hit && !stale) return hit.byId;
    try {
      const byId = await fetch();
      cache.set(name, { at: this.now(), byId });
      return byId;
    } catch {
      // Not knowing the rule doesn't make the query log fail.
      return hit?.byId ?? null;
    }
  }

  async lookup(c: RuleSource, rows: QueryRow[]): Promise<RuleLookup> {
    const ids = (source: QueryRule['source']) =>
      rows.flatMap((r) => (r.instance === c.name && r.rule?.source === source ? [r.rule.id] : []));
    const [domains, lists] = await Promise.all([
      this.read(this.domains, c.name, ids('domain'), async () => domainsById(await c.getDomains())),
      this.read(this.lists, c.name, ids('list'), async () => listsById(await c.getLists())),
    ]);
    return { domains, lists };
  }
}

export interface InstancePage {
  instance: string;
  rows: QueryRow[];
  // The newest id this read covered (the request's cursor, or Pi-hole's on
  // the first page); null when the instance has no queries at all.
  cursor: number | null;
  // How many rows were asked for.
  requested: number;
  // Where in `rows` the reads from the long-term database begin; null when
  // this read stayed in memory.
  diskFrom?: number | null;
}

// Merges the newest rows of each instance into one page of `length` rows,
// newest first. Each instance's rows are taken in its own order, so what an
// instance has left is always older than the last row shown: the next page
// continues each instance where this one stopped.
export function mergePages(
  pages: InstancePage[],
  length: number
): { rows: QueryRow[]; positions: QueryPosition[] } {
  const state = pages.map((page) => ({ page, taken: 0 }));
  const rows: QueryRow[] = [];
  while (rows.length < length) {
    let best: (typeof state)[number] | null = null;
    let bestRow: QueryRow | undefined;
    for (const s of state) {
      const row = s.page.rows.at(s.taken);
      // Ties go to the instance listed first, so the order is stable.
      if (row && (!bestRow || row.time > bestRow.time)) {
        best = s;
        bestRow = row;
      }
    }
    if (!best || !bestRow) break;
    rows.push(bestRow);
    best.taken++;
  }
  const positions: QueryPosition[] = [];
  for (const { page, taken } of state) {
    if (page.cursor === null) continue;
    // Fewer rows than asked for, and all of them shown: nothing older is left.
    if (page.rows.length < page.requested && taken === page.rows.length) continue;
    // Continue below the oldest row shown, or where this read started.
    const cursor = taken > 0 ? (page.rows.at(taken - 1)?.id ?? 1) - 1 : page.cursor;
    // Once a page has used up the in-memory queries, the next one goes on in
    // the long-term database. Ids are the same in both.
    const diskFrom = page.diskFrom ?? null;
    const disk = diskFrom !== null && taken >= diskFrom;
    // Ids start at 1, and Pi-hole reads cursor 0 as "no cursor".
    if (cursor >= 1) positions.push(disk ? { instance: page.instance, cursor, disk } : { instance: page.instance, cursor });
  }
  return { rows, positions };
}

// Filter values every instance offers, in the order the first one lists them.
export function mergeSuggestions(answers: unknown[]): QuerySuggestions {
  const pick = (key: 'status' | 'type' | 'upstream') => {
    const seen = new Set<string>();
    for (const a of answers) {
      const list = Reflect.get(obj(obj(a).suggestions), key) as unknown;
      if (!Array.isArray(list)) continue;
      for (const v of list) if (typeof v === 'string' && v) seen.add(v);
    }
    return [...seen];
  };
  return { status: pick('status'), type: pick('type'), upstream: pick('upstream') };
}
