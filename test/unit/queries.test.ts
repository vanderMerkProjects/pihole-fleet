import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryLogPage, QueryPosition, QueryRow } from '../../src/shared/types.js';
import { Fleet } from '../../src/server/fleet/fleet.js';
import {
  decodeListId,
  filterParams,
  mergePages,
  mergeSuggestions,
  parseQueries,
  reachesPastMemory,
  resolveRules,
  RuleBook,
  type RuleLookup,
} from '../../src/server/fleet/queries.js';
import { PiholeClient } from '../../src/server/pihole/client.js';
import type { Ctx } from '../../src/server/routes/context.js';
import { queriesRouter } from '../../src/server/routes/queries.js';
import { ApiRegistry } from '../../src/server/api/registry.js';

const row = (instance: string, id: number, time: number): QueryRow => ({
  instance,
  id,
  time,
  type: 'A',
  domain: `d${id}.example`,
  cname: null,
  status: 'FORWARDED',
  blocked: false,
  clientIp: '192.0.2.10',
  clientName: null,
  reply: 'IP',
  replyMs: 12,
  upstream: '192.0.2.53#53',
  dnssec: null,
  rule: null,
});

describe('filterParams', () => {
  it("uses Pi-hole's parameter names and tells IPs from names", () => {
    expect(filterParams({ domain: ' example.com ', client: '192.0.2.*' })).toMatchObject({
      domain: 'example.com',
      client_ip: '192.0.2.*',
      client_name: undefined,
    });
    expect(filterParams({ client: 'fd00::1' })).toMatchObject({ client_ip: 'fd00::1' });
    expect(filterParams({ client: 'laptop.lan' })).toMatchObject({ client_ip: undefined, client_name: 'laptop.lan' });
    expect(filterParams({ status: '', upstream: 'blocklist' })).toMatchObject({ status: undefined, upstream: 'blocklist' });
  });
});

describe('parseQueries', () => {
  it('maps a Pi-hole row and marks blocked statuses', () => {
    const { rows, cursor } = parseQueries('a', {
      cursor: 9,
      queries: [
        {
          id: 9,
          time: 100.5,
          type: 'AAAA',
          domain: 'ads.example',
          cname: null,
          status: 'GRAVITY',
          client: { ip: '192.0.2.7', name: 'phone.lan' },
          reply: { type: 'BLOB', time: 0.0004 },
          upstream: null,
          dnssec: 'UNKNOWN',
        },
      ],
    });
    expect(cursor).toBe(9);
    expect(rows).toEqual([
      expect.objectContaining({ instance: 'a', id: 9, blocked: true, clientName: 'phone.lan', reply: 'BLOB', replyMs: 0.4 }),
    ]);
  });

  it("reads Pi-hole's list_id as an allow/deny entry, an adlist or nothing", () => {
    expect(decodeListId(0)).toEqual({ source: 'domain', id: 0, entry: null });
    expect(decodeListId(9)).toEqual({ source: 'domain', id: 9, entry: null });
    expect(decodeListId(-2)).toEqual({ source: 'list', id: 0, entry: null });
    expect(decodeListId(-4)).toEqual({ source: 'list', id: 2, entry: null });
    for (const v of [-1, null, undefined, '7', 1.5, Number.NaN]) expect(decodeListId(v)).toBeNull();

    const base = { time: 1, domain: 'x.example', client: { ip: '192.0.2.1' }, reply: {} };
    const { rows, earliest } = parseQueries('a', {
      earliest_timestamp: 1_700_000_000.5,
      queries: [
        { ...base, id: 3, list_id: -3 },
        { ...base, id: 2, list_id: null },
        { ...base, id: 1 },
      ],
    });
    expect(rows.map((r) => r.rule)).toEqual([{ source: 'list', id: 1, entry: null }, null, null]);
    expect(earliest).toBe(1_700_000_000.5);
    expect(parseQueries('a', { queries: [], earliest_timestamp: 0 }).earliest).toBeNull();
  });

  it('refuses an answer without a query list', () => {
    expect(() => parseQueries('a', { error: 'x' })).toThrow(/Unexpected query log from a/);
    expect(() => parseQueries('a', { queries: [{ id: 'x' }] })).toThrow(/Unexpected/);
  });
});

describe('mergePages', () => {
  it('merges newest first and continues each instance where it stopped', () => {
    const a = { instance: 'a', rows: [row('a', 5, 50), row('a', 4, 40), row('a', 3, 30)], cursor: 5, requested: 3 };
    const b = { instance: 'b', rows: [row('b', 9, 45), row('b', 8, 40)], cursor: 9, requested: 3 };
    const c = { instance: 'c', rows: [row('c', 20, 1)], cursor: 20, requested: 1 };
    const m = mergePages([a, b, c], 3);
    expect(m.rows.map((r) => `${r.instance}${String(r.id)}`)).toEqual(['a5', 'b9', 'a4']);
    // Each continues below its oldest shown row; b returned fewer rows than
    // asked for, but one is still unshown; c showed nothing and starts over.
    expect(m.positions).toEqual([
      { instance: 'a', cursor: 3 },
      { instance: 'b', cursor: 8 },
      { instance: 'c', cursor: 20 },
    ]);
  });

  it('breaks ties by instance order and drops instances with nothing left', () => {
    const a = { instance: 'a', rows: [row('a', 1, 10)], cursor: 1, requested: 2 };
    const b = { instance: 'b', rows: [row('b', 1, 10)], cursor: 1, requested: 2 };
    const c = { instance: 'c', rows: [], cursor: null, requested: 2 };
    const m = mergePages([a, b, c], 5);
    expect(m.rows.map((r) => r.instance)).toEqual(['a', 'b']);
    expect(m.positions).toEqual([]);
    // Id 1 shown: nothing can be older, even after a full page.
    const d = { instance: 'd', rows: [row('d', 2, 20), row('d', 1, 10)], cursor: 2, requested: 2 };
    expect(mergePages([d], 2).positions).toEqual([]);
  });
});

describe('mergePages with the long-term database', () => {
  it('continues in the long-term database once a page has used up memory', () => {
    // a: two rows from memory, then two from disk; the page ends in the disk part.
    const a = {
      instance: 'a',
      rows: [row('a', 9, 90), row('a', 8, 80), row('a', 5, 50), row('a', 4, 40)],
      cursor: 9,
      requested: 4,
      diskFrom: 2,
    };
    // b: memory only, and full.
    const b = { instance: 'b', rows: [row('b', 7, 85), row('b', 6, 45)], cursor: 7, requested: 2, diskFrom: null };
    const m = mergePages([a, b], 4);
    expect(m.rows.map((r) => `${r.instance}${String(r.id)}`)).toEqual(['a9', 'b7', 'a8', 'a5']);
    expect(m.positions).toEqual([
      { instance: 'a', cursor: 4, disk: true },
      { instance: 'b', cursor: 6 },
    ]);
    // Only memory rows shown: the next page reads memory again.
    expect(mergePages([a], 1).positions).toEqual([{ instance: 'a', cursor: 8 }]);
    // Every memory row shown, none from disk yet: carry on in the database.
    expect(mergePages([a], 2).positions).toEqual([{ instance: 'a', cursor: 7, disk: true }]);
  });

  it('knows when a range reaches past memory', () => {
    expect(reachesPastMemory(undefined, 100)).toBe(false);
    expect(reachesPastMemory(100, 100)).toBe(false);
    expect(reachesPastMemory(99, 100)).toBe(true);
    expect(reachesPastMemory(99, null)).toBe(true);
  });
});

describe('rules', () => {
  const domains = [
    { id: 7, domain: 'bad.example', type: 'deny' as const, kind: 'exact' as const, comment: null, groups: [0], enabled: true },
    { id: 9, domain: '^ads[.]', type: 'deny' as const, kind: 'regex' as const, comment: null, groups: [0], enabled: true },
  ];
  const lists = [{ id: 1, address: 'https://lists.example/hosts', type: 'block' as const, comment: null, groups: [0], enabled: true }];

  it('resolves ids against the right instance and leaves unknown ones unresolved', () => {
    const withRule = (instance: string, id: number, listId: number) => ({ ...row(instance, id, id), rule: decodeListId(listId) });
    const lookups = new Map<string, RuleLookup>([
      ['a', { domains: new Map([[7, { domain: 'bad.example', type: 'deny', kind: 'exact' }]]), lists: new Map([[1, { address: 'https://l', type: 'block' }]]) }],
      ['b', { domains: null, lists: null }],
    ]);
    const out = resolveRules([withRule('a', 1, 7), withRule('a', 2, -3), withRule('a', 3, 42), withRule('b', 4, 7), row('a', 5, 5)], lookups);
    expect(out.map((r) => r.rule)).toEqual([
      { source: 'domain', id: 7, entry: { domain: 'bad.example', type: 'deny', kind: 'exact' } },
      { source: 'list', id: 1, entry: { address: 'https://l', type: 'block' } },
      { source: 'domain', id: 42, entry: null },
      { source: 'domain', id: 7, entry: null },
      null,
    ]);
  });

  it('reads the entries only when needed, keeps them a while, and rereads for a new id', async () => {
    let now = 0;
    const calls = { domains: 0, lists: 0 };
    let fail = false;
    const source = {
      name: 'a',
      getDomains: () => {
        calls.domains++;
        return fail ? Promise.reject(new Error('down')) : Promise.resolve(domains);
      },
      getLists: () => {
        calls.lists++;
        return Promise.resolve(lists);
      },
    };
    const book = new RuleBook(60_000, 5_000, () => now);
    const rows = (...ids: number[]) => ids.map((id, i) => ({ ...row('a', i + 1, 1), rule: decodeListId(id) }));

    expect((await book.lookup(source, rows(7))).lists).toBeNull();
    expect(calls).toEqual({ domains: 1, lists: 0 });
    // Known id, within the cache time: no new read.
    now = 10_000;
    expect((await book.lookup(source, rows(9, -3))).domains?.get(9)?.kind).toBe('regex');
    expect(calls).toEqual({ domains: 1, lists: 1 });
    // An id it doesn't know: read again, but not more than every few seconds.
    await book.lookup(source, rows(8));
    expect(calls.domains).toBe(2);
    now = 12_000;
    await book.lookup(source, rows(8));
    expect(calls.domains).toBe(2);
    // A failed read keeps what was known.
    now = 100_000;
    fail = true;
    expect((await book.lookup(source, rows(7))).domains?.get(7)?.domain).toBe('bad.example');
    expect(calls.domains).toBe(3);
  });
});

describe('mergeSuggestions', () => {
  it('keeps the first order and adds values only others have', () => {
    expect(
      mergeSuggestions([
        { suggestions: { status: ['GRAVITY', 'CACHE'], type: ['A'], upstream: ['cache'] } },
        { suggestions: { status: ['CACHE', 'REGEX'], upstream: ['192.0.2.53#53'] } },
        { nothing: true },
      ])
    ).toEqual({ status: ['GRAVITY', 'CACHE', 'REGEX'], type: ['A'], upstream: ['cache', '192.0.2.53#53'] });
  });
});

// Fake Pi-holes: each answers /api/queries from its own list (newest id
// first), with Pi-hole's cursor (newest id to show) and a domain filter.
// With `disk`, also a long-term database: `rows` is then what the instance
// keeps in memory, from `earliest` on.
interface Fake {
  rows: { id: number; time: number; domain: string; list_id?: number | null }[];
  disk?: { id: number; time: number; domain: string }[];
  earliest?: number;
  down?: boolean;
  diskDown?: boolean;
  broken?: boolean;
  seen: Record<string, unknown>[];
  domains?: { id: number; domain: string; type: string; kind: string }[];
  lists?: { id: number; address: string; type: string }[];
  reads?: string[];
}
const fakes = new Map<string, Fake>();
let server: Server;
let api = '';
const BASE = 1_700_000_000;

function fakeRows(ids: number[], times: number[]) {
  return ids.map((id, i) => ({ id, time: times.at(i) ?? 0, domain: id % 2 ? 'odd.example' : 'even.example' }));
}

beforeAll(async () => {
  fakes.set('a', { rows: fakeRows([6, 5, 4, 3, 2, 1], [60, 50, 40, 30, 20, 10]), seen: [] });
  fakes.set('b', { rows: fakeRows([13, 12, 11, 10], [55, 45, 35, 5]), seen: [] });
  fakes.set('c', { rows: [], seen: [] });

  const pihole = express();
  pihole.get('/:inst/api/queries', (req, res) => {
    const f = fakes.get(req.params.inst);
    if (!f) {
      res.status(404).end();
      return;
    }
    f.seen.push({ ...req.query });
    if (f.down) {
      res.status(500).json({ error: { key: 'x', message: 'FTL is down' } });
      return;
    }
    if (f.broken) {
      res.json({ took: 0 });
      return;
    }
    const disk = req.query.disk === 'true';
    if (disk && f.diskDown) {
      res.status(500).json({ error: { key: 'x', message: 'database is locked' } });
      return;
    }
    const source = disk ? (f.disk ?? []) : f.rows;
    const length = Number(req.query.length ?? 100);
    // Pi-hole's cursor is the newest id it knows, in memory.
    const cursor = req.query.cursor === undefined ? f.rows.at(0)?.id ?? null : Number(req.query.cursor);
    const domain = typeof req.query.domain === 'string' ? req.query.domain : undefined;
    const from = req.query.from === undefined ? -Infinity : Number(req.query.from);
    const until = req.query.until === undefined ? Infinity : Number(req.query.until);
    const list = source.filter(
      (r) => cursor !== null && r.id <= cursor && (!domain || r.domain === domain) && r.time >= from && r.time < until
    );
    res.json({
      cursor,
      earliest_timestamp: f.earliest ?? 0,
      queries: list.slice(0, length).map((r) => ({
        ...r,
        type: 'A',
        status: 'FORWARDED',
        client: { ip: '192.0.2.10', name: null },
        reply: { type: 'IP', time: 0.01 },
        upstream: '192.0.2.53#53',
      })),
    });
  });

  pihole.get('/:inst/api/domains', (req, res) => {
    const f = fakes.get(req.params.inst);
    f?.reads?.push('domains');
    res.json({ domains: (f?.domains ?? []).map((d) => ({ ...d, comment: null, groups: [0], enabled: true })) });
  });
  pihole.get('/:inst/api/lists', (req, res) => {
    const f = fakes.get(req.params.inst);
    f?.reads?.push('lists');
    res.json({ lists: (f?.lists ?? []).map((l) => ({ ...l, comment: null, groups: [0], enabled: true })) });
  });

  // m and n keep queries from `earliest` in memory; their long-term
  // databases have everything up to a minute or so ago.
  const t = (id: number, offset: number) => BASE + id * 10 + offset;
  const span = (top: number, bottom: number, offset: number) =>
    Array.from({ length: top - bottom + 1 }, (_, i) => top - i).map((id) => ({ id, time: t(id, offset), domain: 'x.example' }));
  fakes.set('m', { rows: span(20, 15, 0), disk: span(18, 1, 0), earliest: t(15, 0), seen: [] });
  fakes.set('n', { rows: span(12, 10, 5), disk: span(12, 1, 5), earliest: t(10, 0), seen: [] });
  fakes.set('r', {
    rows: [
      { id: 6, time: 60, domain: 'bad.example', list_id: 7 },
      { id: 5, time: 50, domain: 'ads.example', list_id: 9 },
      { id: 4, time: 40, domain: 'tracker.example', list_id: -3 },
      { id: 3, time: 30, domain: 'gone.example', list_id: 42 },
      { id: 2, time: 20, domain: 'plain.example', list_id: -1 },
      { id: 1, time: 10, domain: 'old.example', list_id: null },
    ],
    domains: [
      { id: 7, domain: 'bad.example', type: 'deny', kind: 'exact' },
      { id: 9, domain: '^ads[.]', type: 'deny', kind: 'regex' },
    ],
    lists: [{ id: 1, address: 'https://lists.example/hosts', type: 'block' }],
    reads: [],
    seen: [],
  });

  const clients = ['a', 'b', 'c', 'm', 'n', 'r'].map(
    (name) => new PiholeClient({ name, url: `http://127.0.0.1:PORT/${name}`, password: '', insecureTls: false })
  );
  const app = express();
  app.use(express.json());
  // The fleet's clients need the port, known only once listening.
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => { resolve(); });
  });
  const port = String((server.address() as AddressInfo).port);
  app.use(pihole);
  const fleet = new Fleet(
    clients.map((c) => new PiholeClient({ name: c.name, url: c.url.replace('PORT', port), password: '', insecureTls: false }))
  );
  const ctx = { fleet, cfg: {}, audit: {} } as unknown as Ctx;
  app.use('/api', queriesRouter(ctx, new ApiRegistry()));
  api = `http://127.0.0.1:${port}/api`;
});

afterAll(() => {
  server.close();
});

async function post(body: unknown): Promise<{ status: number; page: QueryLogPage }> {
  const r = await fetch(`${api}/queries`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, page: (await r.json()) as QueryLogPage };
}

describe('POST /queries', () => {
  it('pages through the combined log without gaps or repeats', async () => {
    const seen: string[] = [];
    let page: QueryPosition[] | undefined;
    for (let i = 0; i < 10; i++) {
      const { status, page: p } = await post({ instances: ['a', 'b', 'c'], limit: 3, page });
      expect(status).toBe(200);
      seen.push(...p.rows.map((r) => `${r.instance}${String(r.id)}`));
      if (!p.next) break;
      page = p.next;
    }
    expect(seen).toEqual(['a6', 'b13', 'a5', 'b12', 'a4', 'b11', 'a3', 'a2', 'a1', 'b10']);
  });

  it('shows one instance on its own and passes filters to Pi-hole', async () => {
    const a = fakes.get('a') as Fake;
    a.seen.length = 0;
    const { page } = await post({ instances: ['a'], limit: 10, filters: { domain: 'odd.example', client: 'laptop.lan' } });
    expect(page.rows.map((r) => r.id)).toEqual([5, 3, 1]);
    expect(page.next).toBeNull();
    expect(a.seen.at(0)).toMatchObject({ domain: 'odd.example', client_name: 'laptop.lan', length: '10' });
    expect(fakes.get('b')?.seen.some((q) => q.domain === 'odd.example')).toBe(false);
  });

  it('does not skip queries whose status changes between pages', async () => {
    const a = fakes.get('a') as Fake;
    const first = await post({ instances: ['a'], limit: 1, filters: { domain: 'odd.example' } });
    expect(first.page.rows.map((r) => r.id)).toEqual([5]);
    // Query 5 no longer matches the filter by the time the next page loads.
    const five = a.rows.find((r) => r.id === 5);
    if (!five) throw new Error('fixture');
    five.domain = 'even.example';
    try {
      const second = await post({ instances: ['a'], limit: 1, filters: { domain: 'odd.example' }, page: first.page.next });
      expect(second.page.rows.map((r) => r.id)).toEqual([3]);
    } finally {
      five.domain = 'odd.example';
    }
  });

  it('holds older queries back until every instance answers', async () => {
    const b = fakes.get('b') as Fake;
    const first = await post({ instances: ['a', 'b'], limit: 2 });
    b.down = true;
    try {
      const second = await post({ instances: ['a', 'b'], limit: 2, page: first.page.next });
      expect(second.page.errors).toEqual({ b: 'FTL is down' });
      expect(second.page.rows).toEqual([]);
      expect(second.page.next).toEqual(first.page.next);
    } finally {
      b.down = false;
    }
    // The newest page leaves a failed instance out and shows the others.
    b.down = true;
    try {
      const newest = await post({ instances: ['a', 'b'], limit: 2 });
      expect(newest.page.errors).toEqual({ b: 'FTL is down' });
      expect(newest.page.rows.map((r) => r.instance)).toEqual(['a', 'a']);
    } finally {
      b.down = false;
    }
  });

  it('treats a missing query list as an error, not an empty log', async () => {
    const c = fakes.get('c') as Fake;
    c.broken = true;
    try {
      const { page } = await post({ instances: ['c'] });
      expect(page.errors).toEqual({ c: 'Unexpected query log from c' });
    } finally {
      c.broken = false;
    }
  });

  it('refuses unknown instances and bad paging input', async () => {
    expect((await post({ instances: ['nope'] })).status).toBe(400);
    expect((await post({ page: [{ instance: 'nope', cursor: 1 }] })).status).toBe(400);
    expect((await post({ page: [{ instance: 'a', cursor: 0 }] })).status).toBe(400);
    expect((await post({ limit: 5000 })).status).toBe(400);
    expect((await post({ from: 1_800_000_000, until: 1_700_000_000 })).status).toBe(400);
    expect((await post({ from: 12 })).status).toBe(400);
  });

  it('reads on into the long-term database across pages, without gaps or repeats', async () => {
    const m = fakes.get('m') as Fake;
    const n = fakes.get('n') as Fake;
    m.seen.length = 0;
    n.seen.length = 0;
    const seen: string[] = [];
    let page: QueryPosition[] | undefined;
    for (let i = 0; i < 20; i++) {
      const { status, page: p } = await post({ instances: ['m', 'n'], limit: 4, from: BASE, page });
      expect(status).toBe(200);
      seen.push(...p.rows.map((r) => `${r.instance}${String(r.id)}`));
      if (!p.next) break;
      page = p.next;
    }
    const all = [
      ...Array.from({ length: 20 }, (_, i) => ({ k: `m${String(20 - i)}`, t: (20 - i) * 10 })),
      ...Array.from({ length: 12 }, (_, i) => ({ k: `n${String(12 - i)}`, t: (12 - i) * 10 + 5 })),
    ].sort((x, y) => y.t - x.t);
    expect(seen).toEqual(all.map((x) => x.k));
    // Memory first, the database only for what memory doesn't have, and
    // once there, only the database.
    expect(m.seen.at(0)).toMatchObject({ from: String(BASE), length: '4' });
    expect(m.seen.at(0)?.disk).toBeUndefined();
    const firstDisk = m.seen.findIndex((q) => q.disk === 'true');
    expect(firstDisk).toBeGreaterThan(0);
    expect(m.seen.slice(firstDisk + 1).every((q) => q.disk === 'true')).toBe(true);
  });

  it('reads a range older than memory from the long-term database', async () => {
    const { page } = await post({ instances: ['m'], limit: 10, from: BASE + 20, until: BASE + 60 });
    expect(page.rows.map((r) => r.id)).toEqual([5, 4, 3, 2]);
    expect(page.next).toBeNull();
  });

  it('stays in memory for a range memory covers', async () => {
    const m = fakes.get('m') as Fake;
    m.seen.length = 0;
    const { page } = await post({ instances: ['m'], limit: 10, from: BASE + 160 });
    expect(page.rows.map((r) => r.id)).toEqual([20, 19, 18, 17, 16]);
    expect(m.seen.some((q) => q.disk === 'true')).toBe(false);
  });

  it('holds an older page back when the long-term database fails', async () => {
    const m = fakes.get('m') as Fake;
    const first = await post({ instances: ['m'], limit: 4, from: BASE });
    expect(first.page.rows.map((r) => r.id)).toEqual([20, 19, 18, 17]);
    m.diskDown = true;
    try {
      const second = await post({ instances: ['m'], limit: 4, from: BASE, page: first.page.next });
      expect(second.page.errors).toEqual({ m: 'database is locked' });
      expect(second.page.rows).toEqual([]);
      expect(second.page.next).toEqual(first.page.next);
    } finally {
      m.diskDown = false;
    }
  });

  it("shows which entry or adlist decided each query, read once in a while", async () => {
    const r = fakes.get('r') as Fake;
    const { page } = await post({ instances: ['r'] });
    expect(page.rows.map((q) => q.rule)).toEqual([
      { source: 'domain', id: 7, entry: { domain: 'bad.example', type: 'deny', kind: 'exact' } },
      { source: 'domain', id: 9, entry: { domain: '^ads[.]', type: 'deny', kind: 'regex' } },
      { source: 'list', id: 1, entry: { address: 'https://lists.example/hosts', type: 'block' } },
      { source: 'domain', id: 42, entry: null },
      null,
      null,
    ]);
    expect(r.reads).toEqual(['domains', 'lists']);
    // Live refreshes don't read them again (the unknown id waits a few seconds).
    await post({ instances: ['r'] });
    expect(r.reads).toEqual(['domains', 'lists']);
  });
});
