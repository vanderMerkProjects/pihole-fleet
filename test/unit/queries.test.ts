import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryLogPage, QueryPosition, QueryRow } from '../../src/shared/types.js';
import { Fleet } from '../../src/server/fleet/fleet.js';
import { filterParams, mergePages, mergeSuggestions, parseQueries } from '../../src/server/fleet/queries.js';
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
interface Fake {
  rows: { id: number; time: number; domain: string }[];
  down?: boolean;
  broken?: boolean;
  seen: Record<string, unknown>[];
}
const fakes = new Map<string, Fake>();
let server: Server;
let api = '';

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
    const length = Number(req.query.length ?? 100);
    const cursor = req.query.cursor === undefined ? f.rows.at(0)?.id ?? null : Number(req.query.cursor);
    const domain = typeof req.query.domain === 'string' ? req.query.domain : undefined;
    const list = f.rows.filter((r) => cursor !== null && r.id <= cursor && (!domain || r.domain === domain));
    res.json({
      cursor,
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

  const clients = ['a', 'b', 'c'].map(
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
      const { status, page: p } = await post({ limit: 3, page });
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
  });
});
