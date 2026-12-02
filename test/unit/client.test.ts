import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Fleet } from '../../src/server/fleet/fleet.js';
import { PiholeClient } from '../../src/server/pihole/client.js';

let server: Server;
let url = '';
let logins = 0;
let validSid = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post('/api/auth', (_req, res) => {
    logins++;
    validSid = `sid-${logins}`;
    // Slow login so concurrent 401s overlap with the re-login.
    setTimeout(() => res.json({ session: { valid: true, sid: validSid, validity: 300 } }), 30);
  });
  app.delete('/api/auth', (_req, res) => {
    res.status(204).end();
  });
  // Rejects stale sids; staggered so 401s arrive at different times.
  app.get('/api/dns/blocking', (req, res) => {
    const delay = Number(req.query.delay ?? 0);
    setTimeout(() => {
      if (req.get('x-ftl-sid') !== validSid) {
        res.status(401).json({ error: { key: 'unauthorized', message: 'Unauthorized' } });
        return;
      }
      res.json({ blocking: 'enabled', timer: null });
    }, delay);
  });
  // Sends headers at once, then stalls the body.
  app.get('/api/slow-body', (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"a":');
    setTimeout(() => res.end('1}'), 500);
  });
  app.get('/api/html-error', (_req, res) => {
    res.status(502).type('text/html').send('<html>Bad gateway</html>');
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
});

const make = (over: Partial<{ insecureTls: boolean; timeoutMs: number }> = {}) =>
  new PiholeClient({ name: 't', url, password: 'pw', insecureTls: over.insecureTls ?? false }, { timeoutMs: over.timeoutMs ?? 5000 });

describe('PiholeClient', () => {
  it('works with a custom dispatcher (insecureTls)', async () => {
    const c = make({ insecureTls: true });
    await expect(c.getBlocking()).resolves.toEqual({ blocking: 'enabled', timer: null });
    await c.logout();
  });

  it('re-logs in once when several requests hit an expired session', async () => {
    const c = make();
    await c.getBlocking();
    const before = logins;
    validSid = 'expired-elsewhere'; // invalidate the client's sid server-side
    await Promise.all(
      [0, 40, 80, 120].map((delay) => c.request('GET', '/dns/blocking', { query: { delay } }))
    );
    expect(logins - before).toBe(1);
    await c.logout();
  });

  it('applies the timeout to a stalled response body', async () => {
    const c = make({ timeoutMs: 100 });
    await expect(c.request('GET', '/slow-body')).rejects.toThrow(/Timed out/);
    await c.logout();
  });

  it('reports non-JSON error bodies', async () => {
    const c = make();
    await expect(c.request('GET', '/html-error')).rejects.toMatchObject({ status: 502 });
    await c.logout();
  });
});

describe('Fleet.targets', () => {
  it('treats undefined as all and [] as none', () => {
    const fleet = new Fleet([make(), new PiholeClient({ name: 'u', url, password: '', insecureTls: false })]);
    expect(fleet.targets().map((c) => c.name)).toEqual(['t', 'u']);
    expect(fleet.targets([])).toEqual([]);
    expect(fleet.targets(['u']).map((c) => c.name)).toEqual(['u']);
  });
});

describe('Fleet.runSequential', () => {
  it('never runs two rolling operations at the same time', async () => {
    const fleet = new Fleet([make(), new PiholeClient({ name: 'u', url, password: '', insecureTls: false })]);
    let active = 0;
    let maxActive = 0;
    const step = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return null;
    };
    const [a, b] = await Promise.all([fleet.runSequential(step), fleet.runSequential(step)]);
    expect(maxActive).toBe(1);
    expect([...(a ?? []), ...(b ?? [])].every((r) => r.ok)).toBe(true);
  });
});
