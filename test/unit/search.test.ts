import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { loadConfig } from '../../src/server/config.js';
import { instanceSearch } from '../../src/server/fleet/search.js';
import { parseSearch, PiholeClient } from '../../src/server/pihole/client.js';
import type { ListSearchResult, PiGroup, PiSearch } from '../../src/shared/types.js';

const LIST = 'https://example.com/hosts';

// Rows as Pi-hole v6 returns them (GET /api/search/{domain}).
const exactDeny = {
  domain: 'ad.example.com',
  type: 'deny',
  kind: 'exact',
  comment: 'test',
  enabled: true,
  id: 3,
  date_added: 1,
  date_modified: 1,
  groups: [0, 2],
};
const regexDeny = { domain: '(^|[.])example[.]com$', type: 'deny', kind: 'regex', comment: null, enabled: false, id: 5, groups: [0] };
const gravityRow = (domain: string, address = LIST, type = 'block', id = 1) => ({
  domain,
  type,
  address,
  comment: 'Migrated',
  enabled: true,
  id,
  date_added: 1,
  date_modified: 1,
  date_updated: 1,
  number: 80000,
  invalid_domains: 0,
  abp_entries: 0,
  status: 1,
  groups: [0],
});
const answer = (domains: unknown[], gravity: unknown[], total?: number) => ({
  search: {
    domains,
    gravity,
    results: { total: total ?? domains.length + gravity.length },
    parameters: { N: 20, partial: false, domain: 'ad.example.com', debug: false },
  },
  took: 0.001,
});

describe('parseSearch', () => {
  it('reads entries and adlist matches', () => {
    const r = parseSearch('pi1', answer([exactDeny, regexDeny], [gravityRow('ad.example.com')]));
    expect(r.domains).toEqual([
      { id: 3, domain: 'ad.example.com', type: 'deny', kind: 'exact', comment: 'test', enabled: true, groups: [0, 2] },
      { id: 5, domain: '(^|[.])example[.]com$', type: 'deny', kind: 'regex', comment: null, enabled: false, groups: [0] },
    ]);
    expect(r.gravity).toEqual([
      { id: 1, domain: 'ad.example.com', address: LIST, type: 'block', comment: 'Migrated', enabled: true, groups: [0] },
    ]);
    expect(r).toMatchObject({ total: 3, returned: 3 });
  });

  it('reads an answer without matches as no matches', () => {
    expect(parseSearch('pi1', answer([], []))).toEqual({ domains: [], gravity: [], total: 0, returned: 0 });
  });

  it('keeps the count of matches Pi-hole left out', () => {
    expect(parseSearch('pi1', answer([exactDeny], [], 40))).toMatchObject({ total: 40, returned: 1 });
  });

  it('never counts fewer matches than it returned', () => {
    const r = parseSearch('pi1', { search: { domains: [exactDeny], gravity: [gravityRow('a.example.com')] } });
    expect(r).toMatchObject({ total: 2, returned: 2 });
  });

  it.each([
    ['no answer', null],
    ['no search object', { took: 0.001 }],
    ['a search that is not an object', { search: [] }],
    ['no domains list', { search: { gravity: [] } }],
    ['no gravity list', { search: { domains: [] } }],
    ['a domains list that is not a list', { search: { domains: {}, gravity: [] } }],
  ])('treats %s as an error, never as no matches', (_what, raw) => {
    expect(() => parseSearch('pi1', raw)).toThrow(expect.objectContaining({ status: 502, key: 'bad_response' }));
  });

  it.each([
    ['without an id', { ...exactDeny, id: undefined }],
    ['without a domain', { ...exactDeny, domain: '' }],
    ['with an unknown type', { ...exactDeny, type: 'block' }],
    ['without a kind', { ...exactDeny, kind: undefined }],
    ['that is not an object', 'ad.example.com'],
  ])('rejects a domain match %s', (_what, row) => {
    expect(() => parseSearch('pi1', answer([row], []))).toThrow(/a domain match without/);
  });

  it.each([
    ['without an address', { ...gravityRow('a.example.com'), address: undefined }],
    ['with an unknown type', { ...gravityRow('a.example.com'), type: 'deny' }],
    ['without the matching entry', { ...gravityRow('a.example.com'), domain: undefined }],
  ])('rejects an adlist match %s', (_what, row) => {
    expect(() => parseSearch('pi1', answer([], [row]))).toThrow(/an adlist match without/);
  });
});

describe('instanceSearch', () => {
  const groups: PiGroup[] = [
    { id: 0, name: 'Default', comment: null, enabled: true },
    { id: 2, name: 'kids', comment: null, enabled: true },
  ];
  const search = (domains: unknown[], gravity: unknown[], total?: number): PiSearch =>
    parseSearch('pi1', answer(domains, gravity, total));

  it('names the groups', () => {
    const r = instanceSearch('pi1', search([exactDeny, { ...exactDeny, id: 7, groups: [9] }], []), groups);
    expect(r.entries.map((e) => e.groups)).toEqual([['Default', 'kids'], ['#9']]);
  });

  it('shows a regex Pi-hole returned twice once, and counts it once', () => {
    // A partial search finds a regex by its text and again by what it matches.
    const r = instanceSearch('pi1', search([regexDeny, regexDeny], []), groups);
    expect(r.entries).toHaveLength(1);
    expect(r).toMatchObject({ total: 1, truncated: false });
  });

  it('groups adlist matches by list and type', () => {
    const r = instanceSearch(
      'pi1',
      search(
        [],
        [
          gravityRow('a.example.com'),
          gravityRow('b.example.com'),
          gravityRow('a.example.com', LIST, 'allow', 2),
          gravityRow('c.example.com', 'https://other.example/list'),
        ]
      ),
      groups
    );
    expect(r.lists.map((l) => [l.type, l.address, l.domains])).toEqual([
      ['block', LIST, ['a.example.com', 'b.example.com']],
      ['allow', LIST, ['a.example.com']],
      ['block', 'https://other.example/list', ['c.example.com']],
    ]);
    expect(r.lists[0]?.groups).toEqual(['Default']);
    expect(r).toMatchObject({ total: 4, truncated: false });
  });

  it('reports matches beyond the limit', () => {
    const r = instanceSearch('pi1', search([exactDeny], [gravityRow('a.example.com')], 135), groups);
    expect(r).toMatchObject({ instance: 'pi1', total: 135, truncated: true });
  });
});

describe('PiholeClient.searchLists', () => {
  let server: Server;
  let url = '';
  const seen: { path: string; query: unknown }[] = [];

  beforeAll(async () => {
    const app = express();
    app.get('/api/search/{*rest}', (req, res) => {
      seen.push({ path: req.originalUrl.split('?')[0] ?? '', query: req.query });
      res.json(answer([exactDeny], []));
    });
    app.get('/broken/api/search/{*rest}', (_req, res) => {
      res.json({ took: 0.001 });
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => { resolve(); });
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  it('sends the domain as one path segment with partial and N', async () => {
    const c = new PiholeClient({ name: 'pi1', url, password: '', insecureTls: false });
    const r = await c.searchLists('bücher.example', { partial: true, limit: 100 });
    expect(r.domains).toHaveLength(1);
    expect(seen.at(-1)).toEqual({ path: '/api/search/b%C3%BCcher.example', query: { partial: 'true', N: '100' } });
  });

  it('fails on an answer without the lists', async () => {
    // The client adds /api to the instance URL.
    const c = new PiholeClient({ name: 'pi1', url: `${url}/broken`, password: '', insecureTls: false });
    await expect(c.searchLists('ad.example.com', { partial: false, limit: 20 })).rejects.toThrow(
      'Unexpected response from pi1: no search result'
    );
  });
});

describe('GET /api/search', () => {
  let pihole: Server;
  let app: Server;
  let base = '';

  beforeAll(async () => {
    const fake = express();
    fake.get('/api/search/{*rest}', (_req, res) => {
      res.json(answer([exactDeny], [gravityRow('ad.example.com')]));
    });
    fake.get('/api/groups', (_req, res) => {
      res.json({ groups: [{ id: 0, name: 'Default', comment: null, enabled: true }] });
    });
    const listen = (a: express.Express) =>
      new Promise<Server>((resolve) => {
        const s = a.listen(0, '127.0.0.1', () => { resolve(s); });
      });
    pihole = await listen(fake);
    const piUrl = `http://127.0.0.1:${(pihole.address() as AddressInfo).port}`;
    // "down" points at a port nothing listens on.
    const cfg = loadConfig({ AUTH_DISABLED: 'true', PIHOLE_INSTANCES: `one|${piUrl}|,down|http://127.0.0.1:9|` });
    app = await listen(createApp(cfg).app);
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    app.close();
    pihole.close();
  });

  it('answers per instance, with a failed instance in errors', async () => {
    const res = await fetch(`${base}/api/search?domain=ad.example.com&partial=1&limit=100`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListSearchResult;
    expect(body).toMatchObject({ domain: 'ad.example.com', partial: true, limit: 100 });
    expect(body.instances.map((i) => i.instance)).toEqual(['one']);
    expect(body.instances[0]?.entries).toEqual([
      { domain: 'ad.example.com', type: 'deny', kind: 'exact', comment: 'test', enabled: true, groups: ['#2', 'Default'] },
    ]);
    expect(body.instances[0]?.lists.map((l) => l.address)).toEqual([LIST]);
    expect(Object.keys(body.errors)).toEqual(['down']);
  });

  it.each([
    ['no domain', '', /domain: Enter a domain/],
    ['a domain with a slash', 'domain=a%2Fb', /domain: Enter a domain without/],
    ['a limit above Pi-hole’s', 'domain=x&limit=20000', /limit:/],
    ['an unknown partial value', 'domain=x&partial=maybe', /partial:/],
  ])('rejects %s', async (_what, qs, issue) => {
    const res = await fetch(`${base}/api/search?${qs}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: string[] };
    expect(body.issues).toHaveLength(1);
    expect(body.issues[0]).toMatch(issue);
  });
});
