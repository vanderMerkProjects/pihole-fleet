import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mergeSettings, type StoredSettings } from '../../src/server/admin/settings.js';
import { loadConfig } from '../../src/server/config.js';
import { Runtime } from '../../src/server/runtime.js';
import type { CompanionSettingsView, PrometheusStatusView, CompanionView, MeResponse } from '../../src/shared/types.js';

const CODE = 'ABCD-EFGH-JKMN';
const API_KEY = 'dnsdist-key-value';
const PROM_TOKEN = 'prom-token-value';

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer(handler).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${String(port)}` });
    });
  });
}

class Client {
  cookies = new Map<string, string>();
  csrf = '';
  constructor(readonly base: string) {}
  async req(path: string, init: RequestInit & { json?: unknown } = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    if (this.csrf) headers.set('x-csrf-token', this.csrf);
    let body = init.body;
    if (init.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(init.json);
    }
    const res = await fetch(this.base + path, { ...init, body, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair = ''] = c.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies.set(pair.slice(0, i), v);
      else this.cookies.delete(pair.slice(0, i));
    }
    return res;
  }
  async login() {
    await this.req('/auth/login', { method: 'POST', json: { username: 'admin', password: 'correct horse' } });
    this.csrf = ((await (await this.req('/auth/me')).json()) as MeResponse).csrfToken ?? '';
  }
}

async function start(env: Record<string, string>) {
  const runtime = await Runtime.start(loadConfig({ PORT: '0', ...env }), { setupCode: CODE, log: () => undefined });
  const { server, url } = await listen(runtime.handle);
  return { runtime, url, close: async () => { server.close(); await runtime.stop(); } };
}

// Made-up readings in the formats of unbound_exporter and dnsdist.
const UNBOUND = ['unbound_up 1', 'unbound_queries_total{thread="0"} 100', 'unbound_cache_hits_total 80', 'unbound_cache_misses_total 20'].join('\n');
const DNSDIST = ['dnsdist_queries 100', 'dnsdist_cache_hits 50', 'dnsdist_cache_misses 50'].join('\n');

describe('stored companions', () => {
  const base = loadConfig({ PORT: '0', PIHOLE_INSTANCES: 'pi-a|http://192.0.2.1|pw' });
  const scrape = { type: 'scrape' as const, url: 'http://192.0.2.10:9167/metrics', insecureTls: false };

  it('lets the environment win per endpoint name and for the Prometheus server', () => {
    const envCfg = {
      ...base,
      companions: {
        prometheus: { url: 'http://192.0.2.20:9090', headers: [], secrets: [], insecureTls: false },
        endpoints: [{ name: 'u1', kind: 'unbound' as const, instances: [], source: { ...scrape, headers: [], secrets: [] } }],
      },
    };
    const stored: StoredSettings = {
      version: 1,
      sessionSecret: 'x'.repeat(32),
      auth: {},
      instances: [],
      companions: {
        prometheus: { url: 'http://192.0.2.30:9090', insecureTls: false },
        endpoints: [
          { name: 'u1', kind: 'dnsdist', instances: [], source: scrape },
          { name: 'u2', kind: 'unbound', instances: ['pi-a', 'gone'], source: { type: 'prometheus', labels: [['job', 'unbound']] } },
        ],
      },
    };
    const m = mergeSettings(envCfg, stored);
    expect(m.cfg.companions.prometheus?.url).toBe('http://192.0.2.20:9090');
    expect(m.cfg.companions.endpoints.map((e) => [e.name, e.kind])).toEqual([
      ['u1', 'unbound'],
      ['u2', 'unbound'],
    ]);
    expect([...m.sources.companions.endpoints]).toEqual([
      ['u1', 'env'],
      ['u2', 'app'],
    ]);
    expect(m.sources.companions.prometheus).toBe('env');
    expect(m.companionWarnings).toEqual([
      'The Prometheus server is also set in the environment or config file, which wins.',
      'Companion "u1" is also set in the environment or config file, which wins.',
      'Companion "u2" names Pi-hole instance(s) that don\'t exist: gone.',
    ]);
  });

  it('keeps a Prometheus endpoint listed while no server is set, and lets a stored server serve one from the config file', () => {
    const labels: [string, string][] = [['job', 'unbound']];
    const stored: StoredSettings = {
      version: 1,
      sessionSecret: 'x'.repeat(32),
      auth: {},
      instances: [],
      companions: { endpoints: [{ name: 'p', kind: 'unbound', instances: [], source: { type: 'prometheus', labels } }] },
    };
    const m = mergeSettings(base, stored);
    expect(m.cfg.companions.endpoints.map((e) => e.name)).toEqual(['p']);
    expect(m.companionWarnings).toEqual(['Companion "p" reads from Prometheus, but no Prometheus server is set.']);

    // An endpoint from the config file, with the server set in the app.
    const fromFile = { ...base, companions: { prometheus: null, endpoints: [{ name: 'y', kind: 'unbound' as const, instances: [], source: { type: 'prometheus' as const, labels } }] } };
    const both = mergeSettings(fromFile, { ...stored, companions: { prometheus: { url: 'http://192.0.2.30:9090', insecureTls: false }, endpoints: [] } });
    expect(both.cfg.companions.prometheus?.url).toBe('http://192.0.2.30:9090');
    expect(both.cfg.companions.endpoints.map((e) => e.name)).toEqual(['y']);
    expect(both.companionWarnings).toEqual([]);
  });
});

describe('Unbound & dnsdist settings page', () => {
  let app: Awaited<ReturnType<typeof start>>;
  let c: Client;
  let dataDir = '';
  let exporter: { server: Server; url: string };
  let prometheus: { server: Server; url: string };
  let prometheus2: { server: Server; url: string };
  // Holds Prometheus answers to stats queries (not to the server check) until released.
  let hold: Promise<void> | null = null;
  // No series match an endpoint's own labels.
  let unmatched = false;
  // Requests the fake exporter and Prometheus got: path and credential headers.
  const seen: { at: 'exporter' | 'prometheus'; path: string; key: string | undefined; auth: string | undefined }[] = [];

  const view = async () => (await (await c.req('/api/admin/companions')).json()) as CompanionSettingsView;
  const features = async () => ((await (await c.req('/api/features')).json()) as { companions: boolean }).companions;
  const error = async (res: Response) => ((await res.json()) as { error: string }).error;
  const add = (json: unknown) => c.req('/api/admin/companions/endpoints', { method: 'POST', json });

  beforeAll(async () => {
    // /unbound/metrics is open; /dnsdist/metrics wants its API key.
    exporter = await listen((req, res) => {
      const key = req.headers['x-api-key'] as string | undefined;
      seen.push({ at: 'exporter', path: req.url ?? '', key, auth: req.headers.authorization });
      if (req.url === '/unbound/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(UNBOUND);
      } else if (req.url === '/dnsdist/metrics') {
        if (key === API_KEY) res.writeHead(200, { 'content-type': 'text/plain' }).end(DNSDIST);
        else res.writeHead(401).end();
      } else {
        res.writeHead(404).end('not here');
      }
    });
    // Answers every query with one series, for a bearer token.
    const promHandler = (req: IncomingMessage, res: ServerResponse) => {
      const held = hold && !(req.url ?? '').includes('vector') ? hold : null;
      if (held) {
        void held.then(() => { promHandler(Object.assign(req, { url: `${req.url ?? ''}&vector` }), res); });
        return;
      }
      seen.push({ at: 'prometheus', path: req.url ?? '', key: req.headers['x-api-key'] as string | undefined, auth: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${PROM_TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: unmatched && ['count+by', 'instance%3D'].every((part) => req.url?.includes(part)) ? [] : [{ metric: (req.url ?? '').includes('count+by') && (req.url ?? '').includes('unbound') ? { job: 'unbound', instance: 'host:9167' } : {}, value: [0, '1'] }] } }));
    };
    prometheus = await listen(promHandler);
    prometheus2 = await listen(promHandler);
    dataDir = mkdtempSync(join(tmpdir(), 'pf-comp-'));
    app = await start({ DATA_DIR: dataDir, PIHOLE_INSTANCES: 'pi-a|http://127.0.0.1:9|pw' });
    c = new Client(app.url);
    await c.req('/setup', { method: 'POST', json: { code: CODE, mode: 'password', username: 'admin', password: 'correct horse' } });
    await c.login();
  });
  afterAll(async () => {
    await app.close();
    exporter.server.close();
    prometheus.server.close();
    prometheus2.server.close();
  });

  it('adds a direct endpoint after reading it, and shows the stats page', async () => {
    expect(await features()).toBe(false);
    const unbound = { name: 'unbound-a', kind: 'unbound', instances: ['pi-a'], source: { type: 'scrape', url: `${exporter.url}/unbound/metrics`, auth: { type: 'none' }, insecureTls: false } };
    const wrong = await add({ ...unbound, source: { ...unbound.source, url: `${exporter.url}/nothing` } });
    expect(wrong.status).toBe(400);
    expect(await error(wrong)).toMatch(/HTTP 404/);
    expect((await add({ ...unbound, instances: ['nope'] })).status).toBe(400);
    expect((await add({ ...unbound, name: '..' })).status).toBe(400);
    expect((await add(unbound)).status).toBe(200);
    expect((await add(unbound)).status).toBe(409);
    expect(await features()).toBe(true);
    const list = (await (await c.req('/api/companions')).json()) as CompanionView[];
    expect(list.map((e) => [e.name, e.instances])).toEqual([['unbound-a', ['pi-a']]]);
    expect((await view()).endpoints).toEqual([
      {
        name: 'unbound-a',
        kind: 'unbound',
        instances: ['pi-a'],
        source: 'app',
        read: 'scrape',
        target: `${exporter.url}/unbound/metrics`,
        fields: { type: 'scrape', url: `${exporter.url}/unbound/metrics`, auth: { type: 'none' }, insecureTls: false },
      },
    ]);
    // Serving other Pi-holes keeps the readings, and shows the new ones.
    const before = list.at(0)?.checkedAt;
    expect((await c.req('/api/admin/companions/endpoints/unbound-a', { method: 'PUT', json: { ...unbound, instances: [] } })).status).toBe(200);
    const after = ((await (await c.req('/api/companions')).json()) as CompanionView[]).at(0);
    expect(after?.instances).toEqual([]);
    expect(before).not.toBeNull();
    expect((await c.req('/api/admin/companions/endpoints/unbound-a', { method: 'PUT', json: unbound })).status).toBe(200);
    // The name stays: the history goes with it.
    const renamed = await c.req('/api/admin/companions/endpoints/unbound-a', { method: 'PUT', json: { ...unbound, name: 'other' } });
    expect(renamed.status).toBe(400);
  });

  it('keeps a stored API key only for the same server and header, and never shows it', async () => {
    const dnsdist = {
      name: 'dnsdist-a',
      kind: 'dnsdist',
      instances: [],
      source: { type: 'scrape', url: `${exporter.url}/dnsdist/metrics`, auth: { type: 'header', header: 'X-API-Key' }, insecureTls: false },
    };
    const missing = await add(dnsdist);
    expect(missing.status).toBe(400);
    expect(await error(missing)).toMatch(/Enter the value for the X-API-Key header/);
    // A file path is not a way to give it.
    const file = await add({ ...dnsdist, source: { ...dnsdist.source, auth: { type: 'header', header: 'X-API-Key', valueFile: '/etc/hostname' } } });
    expect(file.status).toBe(400);
    const keyed = { ...dnsdist, source: { ...dnsdist.source, auth: { type: 'header', header: 'X-API-Key', value: API_KEY } } };
    expect((await add({ ...keyed, kind: 'unbound' })).status).toBe(400); // dnsdist's metrics, not Unbound's
    expect((await add(keyed)).status).toBe(200);
    const fields = (await view()).endpoints.find((e) => e.name === 'dnsdist-a')?.fields;
    expect(fields).toMatchObject({ auth: { type: 'header', header: 'X-API-Key', valueSet: true } });

    // Left out on an edit: the stored key is sent.
    const edit = (json: unknown) => c.req('/api/admin/companions/endpoints/dnsdist-a', { method: 'PUT', json });
    seen.length = 0;
    expect((await edit({ ...dnsdist, instances: ['pi-a'] })).status).toBe(200);
    expect(seen.some((s) => s.path === '/dnsdist/metrics' && s.key === API_KEY)).toBe(true);
    // Another server, or another header, gets no stored key.
    seen.length = 0;
    const moved = await edit({ ...dnsdist, source: { ...dnsdist.source, url: `${prometheus.url}/dnsdist/metrics` } });
    expect(moved.status).toBe(400);
    const renamedHeader = await edit({ ...dnsdist, source: { ...dnsdist.source, auth: { type: 'header', header: 'Authorization' } } });
    expect(renamedHeader.status).toBe(400);
    // (The monitor itself keeps reading the stored endpoint meanwhile.)
    expect(seen.some((s) => (s.at === 'prometheus' && s.key === API_KEY) || (s.auth ?? '').includes(API_KEY))).toBe(false);
    // Testing changed settings of the stored endpoint uses the stored key too.
    expect((await c.req('/api/admin/companions/endpoints/dnsdist-a/test', { method: 'POST', json: dnsdist })).status).toBe(200);
    expect((await c.req('/api/admin/companions/endpoints/test', { method: 'POST', json: dnsdist })).status).toBe(400);

    const bodies = [await (await c.req('/api/admin/companions')).text(), await (await c.req('/api/companions')).text(), await (await c.req('/api/audit')).text()];
    for (const b of bodies) expect(b).not.toContain(API_KEY);
    // Stored owner-only with the settings.
    expect(readFileSync(join(dataDir, 'app-settings.json'), 'utf8')).toContain(API_KEY);
  });

  it('sets up a Prometheus server and refuses to remove it while endpoints read from it', async () => {
    const promEndpoint = { name: 'unbound-p', kind: 'unbound', instances: [], source: { type: 'prometheus', labels: [['job', 'unbound'], ['instance', 'host:9167']] } };
    const early = await add(promEndpoint);
    expect(early.status).toBe(400);
    expect(await error(early)).toMatch(/Set the Prometheus server first/);

    const server = { url: prometheus.url, auth: { type: 'header', header: 'Authorization', value: `Bearer ${PROM_TOKEN}` }, insecureTls: false };
    const wrongToken = await c.req('/api/admin/companions/prometheus/test', { method: 'POST', json: { ...server, auth: { ...server.auth, value: 'Bearer nope' } } });
    expect(wrongToken.status).toBe(400);
    expect(await error(wrongToken)).not.toContain('nope');
    expect((await c.req('/api/admin/companions/prometheus', { method: 'PUT', json: server })).status).toBe(200);
    expect((await view()).prometheus).toEqual({
      source: 'app',
      url: prometheus.url,
      fields: { url: prometheus.url, auth: { type: 'header', header: 'Authorization', valueSet: true }, insecureTls: false },
    });
    expect((await add({ ...promEndpoint, source: { type: 'prometheus', labels: [['bad-name', 'x']] } })).status).toBe(400);
    // The settings page sees that it works before any endpoint reads from it.
    const status = async () => (await (await c.req('/api/admin/companions/prometheus/status')).json()) as PrometheusStatusView;
    const series = { kind: 'unbound', labels: [['job', 'unbound'], ['instance', 'host:9167']] };
    expect(await status()).toMatchObject({ ok: true, error: null, found: [{ ...series, usedBy: null }] });
    expect((await add(promEndpoint)).status).toBe(200);
    expect((await status()).found).toEqual([{ ...series, usedBy: 'unbound-p' }]);
    unmatched = true;
    expect((await status()).found).toEqual([{ ...series, usedBy: null }]);
    unmatched = false;
    // Saving again without the token keeps it.
    expect((await c.req('/api/admin/companions/prometheus', { method: 'PUT', json: { ...server, auth: { type: 'header', header: 'Authorization' } } })).status).toBe(200);

    const used = await c.req('/api/admin/companions/prometheus', { method: 'DELETE' });
    expect(used.status).toBe(409);
    expect(await error(used)).toMatch(/unbound-p/);
    expect((await c.req('/api/admin/companions/endpoints/unbound-p', { method: 'DELETE' })).status).toBe(200);
    expect((await c.req('/api/admin/companions/prometheus', { method: 'DELETE' })).status).toBe(200);
    expect((await view()).prometheus).toBeNull();
    expect(await status()).toBeNull();
    expect(await (await c.req('/api/audit')).text()).not.toContain(PROM_TOKEN);
  });

  it('refuses an endpoint tested through a Prometheus server that was changed meanwhile', async () => {
    const server = (url: string) => ({ url, auth: { type: 'header', header: 'Authorization', value: `Bearer ${PROM_TOKEN}` }, insecureTls: false });
    const setServer = async (url: string) => {
      expect((await c.req('/api/admin/companions/prometheus', { method: 'PUT', json: server(url) })).status).toBe(200);
    };
    // Changes the server to `next` while `save` is reading through the current one.
    const race = async (save: () => Promise<Response>, next: string) => {
      let release = () => undefined as void;
      hold = new Promise<void>((r) => { release = r; });
      const saving = save();
      // Let the save's read start before the server changes.
      await new Promise((r) => setTimeout(r, 100));
      await setServer(next);
      hold = null;
      release();
      const res = await saving;
      expect(res.status).toBe(409);
      expect(await error(res)).toMatch(/changed meanwhile/);
    };
    const raced = { name: 'raced', kind: 'unbound', instances: [], source: { type: 'prometheus', labels: [['job', 'unbound']] } };

    await setServer(prometheus.url);
    await race(() => add(raced), prometheus2.url);
    expect((await view()).endpoints.some((e) => e.name === 'raced')).toBe(false);

    expect((await add(raced)).status).toBe(200);
    const edited = { ...raced, source: { type: 'prometheus', labels: [['job', 'unbound-edited']] } };
    await race(() => c.req('/api/admin/companions/endpoints/raced', { method: 'PUT', json: edited }), prometheus.url);
    const kept = (await view()).endpoints.find((e) => e.name === 'raced');
    expect(kept?.fields).toEqual(raced.source);

    expect((await c.req('/api/admin/companions/endpoints/raced', { method: 'DELETE' })).status).toBe(200);
    expect((await c.req('/api/admin/companions/prometheus', { method: 'DELETE' })).status).toBe(200);
  });

  it('keeps stored endpoints over a restart, and hides the stats page with the last one', async () => {
    await app.close();
    app = await start({ DATA_DIR: dataDir, PIHOLE_INSTANCES: 'pi-a|http://127.0.0.1:9|pw' });
    c = new Client(app.url);
    await c.login();
    expect(await features()).toBe(true);
    const list = (await (await c.req('/api/companions')).json()) as CompanionView[];
    expect(list.map((e) => e.name)).toEqual(['unbound-a', 'dnsdist-a']);
    for (const name of ['unbound-a', 'dnsdist-a']) {
      expect((await c.req(`/api/admin/companions/endpoints/${name}`, { method: 'DELETE' })).status).toBe(200);
    }
    expect(await features()).toBe(false);
  });
});
