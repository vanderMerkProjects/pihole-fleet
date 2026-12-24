import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newToken } from '../../src/server/api/tokens.js';
import { loadConfig } from '../../src/server/config.js';
import { Runtime } from '../../src/server/runtime.js';

// A token limited to site B, against backups and companion endpoints.
describe('a token limited to one site', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-limits-'));
  const backups = join(dir, 'backups');
  const { token, sha256 } = newToken();
  const backup = (instance: string) => `${instance}/20260102T030405Z__manual.zip`;
  let runtime: Runtime;
  let server: Server;
  const req = async (path: string, json?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/v1${path}`, {
      method: json === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    return { status: res.status, text: await res.text() };
  };

  beforeAll(async () => {
    for (const name of ['a1', 'b1', 'gone']) {
      mkdirSync(join(backups, name), { recursive: true });
      writeFileSync(join(backups, backup(name)), `zip of ${name}`);
    }
    const scrape = 'scrape: { url: "http://127.0.0.1:1/metrics" }';
    const file = join(dir, 'config.yml');
    writeFileSync(
      file,
      `sites: { list: [{ id: site-a }, { id: site-b }] }
instances:
  - { name: a1, url: "http://127.0.0.1:1", password: x, site: site-a }
  - { name: b1, url: "http://127.0.0.1:1", password: x, site: site-b }
backups: { destinations: [{ id: disk, type: local, path: ${JSON.stringify(backups)} }] }
companions:
  endpoints:
    - { name: of-a, kind: unbound, instances: [a1], ${scrape} }
    - { name: of-b, kind: unbound, instances: [b1], ${scrape} }
    - { name: of-both, kind: unbound, instances: [a1, b1], ${scrape} }
    - { name: of-all, kind: unbound, instances: [], ${scrape} }
api: { tokens: [{ name: t, scopes: [read, backups], sites: [site-b], sha256: "${sha256}" }] }
`
    );
    runtime = await Runtime.start(loadConfig({ CONFIG_FILE: file, AUTH_DISABLED: 'true', DATA_DIR: dir }), { log: () => undefined });
    server = createServer(runtime.handle);
    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', () => { done(); });
    });
  });
  afterAll(async () => {
    server.close();
    await runtime.stop();
  });

  it('lists, downloads and deletes only backups of its own instances', async () => {
    const list = JSON.parse((await req('/backups')).text) as { backups: { name: string }[] };
    expect(list.backups.map((b) => b.name)).toEqual([backup('b1')]);
    const download = (name: string) => req(`/backups/download?destination=disk&name=${encodeURIComponent(name)}`);
    expect(await download(backup('b1'))).toEqual({ status: 200, text: 'zip of b1' });
    for (const name of [backup('a1'), backup('gone')]) {
      const got = await download(name);
      expect([got.status, got.text]).toEqual([400, expect.stringMatching(/outside this API token's sites/)]);
      expect((await req('/backups/delete', { destination: 'disk', name })).status).toBe(400);
      expect(existsSync(join(backups, name))).toBe(true);
    }
    expect((await req('/backups/delete', { destination: 'disk', name: backup('b1') })).status).toBe(200);
    expect(existsSync(join(backups, backup('b1')))).toBe(false);
  });

  it('restores neither from nor into another site, also when it says so', async () => {
    const restore = (name: string, instance: string) =>
      req('/backups/restore', { destination: 'disk', name, instance, crossSite: true, parts: {} });
    expect((await restore(backup('a1'), 'b1')).text).toMatch(/outside this API token's sites/);
    expect((await restore(backup('gone'), 'b1')).text).toMatch(/outside this API token's sites/);
    expect((await restore(backup('b1'), 'a1')).status).toBe(400);
  });

  it('reads only companion endpoints that serve its own instances alone', async () => {
    const list = JSON.parse((await req('/companions')).text) as { name: string }[];
    expect(list.map((c) => c.name)).toEqual(['of-b']);
    expect((await req('/companions/of-b/history')).status).toBe(200);
    for (const name of ['of-a', 'of-both', 'of-all', 'nope']) expect((await req(`/companions/${name}/history`)).status).toBe(404);
  });
});
