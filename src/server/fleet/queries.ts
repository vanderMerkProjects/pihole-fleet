// Query log across instances: Pi-hole's filters, its rows, and merging the
// newest rows of several instances into one page.

import type { QueryFilters, QueryPosition, QueryRow, QuerySuggestions } from '../../shared/types.js';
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
  };
}

// One instance's answer to /api/queries. A missing list is an error, never
// "no queries".
export function parseQueries(instance: string, body: unknown): { rows: QueryRow[]; cursor: number | null } {
  const b = obj(body);
  if (!Array.isArray(b.queries)) throw badResponse(instance);
  return {
    rows: b.queries.map((q) => toRow(instance, q)),
    cursor: typeof b.cursor === 'number' ? b.cursor : null,
  };
}

export interface InstancePage {
  instance: string;
  rows: QueryRow[];
  // The newest id this read covered (the request's cursor, or Pi-hole's on
  // the first page); null when the instance has no queries at all.
  cursor: number | null;
  // How many rows were asked for.
  requested: number;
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
    // Ids start at 1, and Pi-hole reads cursor 0 as "no cursor".
    if (cursor >= 1) positions.push({ instance: page.instance, cursor });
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
