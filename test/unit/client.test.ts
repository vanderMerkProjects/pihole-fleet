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
// What GET /api/info/messages answers, and the message ids DELETE finds.
let messagesBody: unknown = {};
const messageIds = new Set<number>();
// What the network endpoints answer, the device ids DELETE finds, and the
// query strings they were asked with.
let devicesBody: unknown = {};
let gatewayBody: unknown = {};
const deviceIds = new Set<number>();
const networkQueries: Record<string, unknown>[] = [];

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
  app.get('/api/info/messages', (_req, res) => {
    res.json(messagesBody);
  });
  app.delete('/api/info/messages/:id', (req, res) => {
    if (messageIds.delete(Number(req.params.id))) res.status(204).end();
    else res.status(404).json({ took: 0.001 });
  });
  app.get('/api/network/devices', (req, res) => {
    networkQueries.push({ ...req.query });
    res.json(devicesBody);
  });
  app.delete('/api/network/devices/:id', (req, res) => {
    if (deviceIds.delete(Number(req.params.id))) res.status(204).end();
    else res.status(404).json({ took: 0.001 });
  });
  app.get('/api/network/gateway', (req, res) => {
    networkQueries.push({ ...req.query });
    res.json(gatewayBody);
  });
  app.get('/api/html-error', (_req, res) => {
    res.status(502).type('text/html').send('<html>Bad gateway</html>');
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => { resolve(); });
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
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
    expect([...a, ...b].every((r) => r.ok)).toBe(true);
  });
});

describe('PiholeClient diagnosis messages', () => {
  const html = 'Client <code>192.168.2.42</code> has been rate-limited';

  it('parses the message list', async () => {
    messagesBody = {
      messages: [
        { id: 3, timestamp: 1796584656.5, type: 'RATE_LIMIT', plain: 'Rate-limiting 192.168.2.42', html },
        { id: 4, type: 'LIST' },
      ],
      took: 0.001,
    };
    const c = make();
    await expect(c.getMessages()).resolves.toEqual([
      { id: 3, timestamp: 1796584656.5, type: 'RATE_LIMIT', plain: 'Rate-limiting 192.168.2.42', html },
      { id: 4, timestamp: 0, type: 'LIST', plain: '', html: '' },
    ]);
    await c.logout();
  });

  it('reads an empty list as no messages', async () => {
    messagesBody = { messages: [], took: 0.001 };
    const c = make();
    await expect(c.getMessages()).resolves.toEqual([]);
    await c.logout();
  });

  it('treats a missing list as an error, never as no messages', async () => {
    const c = make();
    for (const body of [{ took: 0.001 }, { messages: null }, { messages: { id: 1 } }]) {
      messagesBody = body;
      await expect(c.getMessages()).rejects.toMatchObject({ key: 'bad_response' });
    }
    await c.logout();
  });

  it('rejects a message without a positive integer id', async () => {
    const c = make();
    for (const entry of [{ type: 'LIST', plain: 'x' }, { id: '3' }, { id: 1.5 }, { id: 0 }, { id: -2 }, null]) {
      messagesBody = { messages: [entry] };
      await expect(c.getMessages()).rejects.toMatchObject({ key: 'bad_response' });
    }
    await c.logout();
  });

  it('dismisses a message, and reports one that is already gone', async () => {
    messageIds.add(7);
    const c = make();
    await expect(c.deleteMessage(7)).resolves.toBe(true);
    await expect(c.deleteMessage(7)).resolves.toBe(false);
    await c.logout();
  });
});

describe('PiholeClient network', () => {
  it('asks for more devices and addresses than FTL returns by default, plus one to see a cut-off', async () => {
    const c = make();
    devicesBody = { devices: [{ id: 3, hwaddr: 'aa:bb:cc:dd:ee:ff', ips: [] }] };
    networkQueries.length = 0;
    await expect(c.getNetworkDevices()).resolves.toMatchObject({ devices: [{ id: 3, hwaddr: 'aa:bb:cc:dd:ee:ff' }], more: false });
    expect(networkQueries).toEqual([{ max_devices: '1000', max_addresses: '26' }]);
    await c.logout();
  });

  it('reports more devices only when Pi-hole has more than are kept', async () => {
    const c = make();
    devicesBody = { devices: [1, 2, 3].map((id) => ({ id, ips: [] })) };
    await expect(c.getNetworkDevices(3)).resolves.toMatchObject({ more: false });
    const two = await c.getNetworkDevices(2);
    expect(two.more).toBe(true);
    expect(two.devices.map((d) => d.id)).toEqual([1, 2]);
    await c.logout();
  });

  it('reports a missing devices list as a bad response', async () => {
    const c = make();
    devicesBody = { took: 0.001 };
    await expect(c.getNetworkDevices()).rejects.toMatchObject({ key: 'bad_response', status: 502 });
    await c.logout();
  });

  it('reads the gateway and interfaces from the detailed gateway answer', async () => {
    const c = make();
    gatewayBody = { gateway: [], interfaces: [{ name: 'eth0' }] };
    networkQueries.length = 0;
    await expect(c.getNetworkInfo()).resolves.toMatchObject({ gateway: [], interfaces: [{ name: 'eth0' }] });
    expect(networkQueries).toEqual([{ detailed: 'true' }]);
    gatewayBody = { gateway: [] };
    await expect(c.getNetworkInfo()).rejects.toMatchObject({ key: 'bad_response' });
    await c.logout();
  });

  it('deletes a device and reports an unknown one as not deleted', async () => {
    const c = make();
    deviceIds.add(5);
    await expect(c.deleteNetworkDevice(5)).resolves.toBe(true);
    await expect(c.deleteNetworkDevice(5)).resolves.toBe(false);
    await c.logout();
  });
});
