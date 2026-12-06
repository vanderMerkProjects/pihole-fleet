import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { InstanceResult, LogTail, PiLog } from '../../src/shared/types.js';
import { ApiRegistry } from '../../src/server/api/registry.js';
import { Fleet } from '../../src/server/fleet/fleet.js';
import { tailLog } from '../../src/server/fleet/logs.js';
import { PiholeClient } from '../../src/server/pihole/client.js';
import type { Ctx } from '../../src/server/routes/context.js';
import { logsRouter } from '../../src/server/routes/logs.js';
import { appendTail, EMPTY_TAIL, prioClass } from '../../src/web/taillog.js';

const line = (message: string, prio: string | null = null) => ({ timestamp: 1796585864.5, message, prio });
const log = (nextID: number, messages: string[], pid: number | null = 52): PiLog => ({
  lines: messages.map((m) => line(m)),
  nextID,
  pid,
  file: '/var/log/pihole/pihole.log',
});

describe('tailLog', () => {
  // Records which nextID each read asked for.
  const reader = (...answers: PiLog[]) => {
    const asked: (number | undefined)[] = [];
    const read = (n?: number) => {
      asked.push(n);
      const a = answers.shift();
      if (!a) throw new Error('read too often');
      return Promise.resolve(a);
    };
    return { read, asked };
  };

  it('reads the whole buffer without a cursor', async () => {
    const { read, asked } = reader(log(3, ['a', 'b', 'c']));
    await expect(tailLog(read, null)).resolves.toEqual({
      lines: [line('a'), line('b'), line('c')],
      cursor: { nextID: 3, pid: 52 },
      file: '/var/log/pihole/pihole.log',
      restarted: false,
      skipped: 0,
    });
    expect(asked).toEqual([undefined]);
  });

  it('asks for the lines after the cursor and moves it on', async () => {
    const { read, asked } = reader(log(5, ['d', 'e']));
    const t = await tailLog(read, { nextID: 3, pid: 52 });
    expect(t).toMatchObject({ lines: [line('d'), line('e')], cursor: { nextID: 5, pid: 52 }, restarted: false, skipped: 0 });
    expect(asked).toEqual([3]);
  });

  it('keeps the cursor when nothing new arrived', async () => {
    const { read } = reader(log(5, []));
    await expect(tailLog(read, { nextID: 5, pid: 52 })).resolves.toMatchObject({ lines: [], cursor: { nextID: 5, pid: 52 }, skipped: 0 });
  });

  it('counts lines that left the buffer before they were read', async () => {
    // Pi-hole holds only ids 6..9; the cursor was at 2.
    const { read } = reader(log(10, ['g', 'h', 'i', 'j']));
    await expect(tailLog(read, { nextID: 2, pid: 52 })).resolves.toMatchObject({ skipped: 4, restarted: false });
  });

  it('starts over when FTL has a new process id', async () => {
    // The new process numbered past the old cursor already: its first lines would be lost.
    const { read, asked } = reader(log(12, ['x'], 90), log(12, ['n1', 'n2'], 90));
    const t = await tailLog(read, { nextID: 11, pid: 52 });
    expect(asked).toEqual([11, undefined]);
    expect(t).toMatchObject({ lines: [line('n1'), line('n2')], cursor: { nextID: 12, pid: 90 }, restarted: true, skipped: 0 });
  });

  it('starts over when the numbering went back, even with the same process id', async () => {
    const { read, asked } = reader(log(2, [], 52), log(2, ['n1', 'n2'], 52));
    const t = await tailLog(read, { nextID: 40, pid: 52 });
    expect(asked).toEqual([40, undefined]);
    expect(t).toMatchObject({ restarted: true, cursor: { nextID: 2 } });
  });

  it('only compares process ids when both are known', async () => {
    const { read, asked } = reader(log(5, ['d'], null));
    await expect(tailLog(read, { nextID: 4, pid: 52 })).resolves.toMatchObject({ restarted: false, cursor: { nextID: 5, pid: 52 } });
    expect(asked).toEqual([4]);
  });

  it('notices a restart after an answer without a process id', async () => {
    const first = reader(log(5, ['d'], null));
    const t = await tailLog(first.read, { nextID: 4, pid: 52 });
    const { read, asked } = reader(log(9, ['x'], 90), log(9, ['n1'], 90));
    await expect(tailLog(read, t.cursor)).resolves.toMatchObject({ restarted: true, cursor: { nextID: 9, pid: 90 } });
    expect(asked).toEqual([5, undefined]);
  });
});

describe('appendTail', () => {
  const tail = (messages: string[], over: Partial<LogTail> = {}): LogTail => ({
    lines: messages.map((m) => line(m)),
    cursor: { nextID: 0, pid: 1 },
    file: null,
    restarted: false,
    skipped: 0,
    ...over,
  });

  it('appends lines with their own running keys', () => {
    const v1 = appendTail(EMPTY_TAIL, tail(['a', 'b']));
    const v2 = appendTail(v1, tail(['c']));
    expect(v2.lines.map((l) => [l.key, l.message])).toEqual([[0, 'a'], [1, 'b'], [2, 'c']]);
    expect(v2.nextKey).toBe(3);
  });

  it('keeps the view as it is when nothing arrived', () => {
    const v = appendTail(EMPTY_TAIL, tail(['a']));
    expect(appendTail(v, tail([]))).toBe(v);
  });

  it('notes a restart and missed lines before the new lines', () => {
    const v = appendTail(appendTail(EMPTY_TAIL, tail(['a'])), tail(['n'], { restarted: true }));
    expect(v.lines.map((l) => [l.message, l.note ?? false])).toEqual([
      ['a', false],
      ['FTL restarted; the log starts over.', true],
      ['n', false],
    ]);
    const s = appendTail(EMPTY_TAIL, tail(['z'], { skipped: 1 }));
    expect(s.lines[0]).toMatchObject({ note: true, message: '1 line left Pi-hole’s buffer before they could be read.' });
  });

  it('drops the oldest lines beyond the limit', () => {
    let v = EMPTY_TAIL;
    for (let i = 0; i < 4; i++) v = appendTail(v, tail([`l${String(i)}a`, `l${String(i)}b`]), 5);
    expect(v.lines.map((l) => l.message)).toEqual(['l1b', 'l2a', 'l2b', 'l3a', 'l3b']);
    expect(v.nextKey).toBe(8);
  });

  it('colours only known priorities', () => {
    expect(prioClass('ERR')).toBe('bad');
    expect(prioClass('warning')).toBe('warn');
    expect(prioClass('INFO')).toBe('');
    expect(prioClass('<b>')).toBe('');
    expect(prioClass(null)).toBe('');
  });
});

// A fake Pi-hole log: a ring of `size` lines, numbered from 0, like FTL's.
interface FakeLog {
  pid: number;
  written: string[];
  size: number;
  mode?: 'down' | 'no-list' | 'null-list' | 'bad-next' | 'odd-entries' | 'null-entry' | 'no-message' | 'no-time';
  seen: Record<string, unknown>[];
}
const fakes = new Map<string, FakeLog>();
let server: Server;
let api = '';

beforeAll(async () => {
  const pihole = express();
  pihole.get('/:inst/api/logs/:file', (req, res) => {
    const f = fakes.get(req.params.inst);
    if (!f || !['dnsmasq', 'ftl', 'webserver'].includes(req.params.file)) {
      res.status(404).json({ error: { key: 'not_found', message: 'Not found' } });
      return;
    }
    f.seen.push({ file: req.params.file, ...req.query });
    if (f.mode === 'down') {
      res.status(500).json({ error: { key: 'x', message: 'FTL is down' } });
      return;
    }
    if (f.mode === 'no-list') {
      res.json({ nextID: 3, pid: f.pid });
      return;
    }
    if (f.mode === 'null-list') {
      res.json({ log: null, nextID: 3, pid: f.pid });
      return;
    }
    if (f.mode === 'bad-next') {
      res.json({ log: [], nextID: -1, pid: f.pid });
      return;
    }
    if (f.mode === 'odd-entries') {
      res.json({ log: [{ message: '', prio: '', timestamp: 1 }, { message: 'ok', prio: 'INFO', timestamp: 2 }], nextID: 3, pid: 'x' });
      return;
    }
    if (f.mode === 'null-entry' || f.mode === 'no-message' || f.mode === 'no-time') {
      const bad = f.mode === 'null-entry' ? null : f.mode === 'no-message' ? { message: 7, timestamp: 1 } : { message: 'x', timestamp: 'x' };
      res.json({ log: [{ message: 'ok', timestamp: 1 }, bad], nextID: 3, pid: f.pid });
      return;
    }
    const next = f.written.length;
    let first = Math.max(0, next - f.size);
    const asked = req.query.nextID === undefined ? Number.NaN : Number(req.query.nextID);
    if (asked > first) first = asked;
    const log = f.written.slice(first, next).map((message) => ({ timestamp: 1796585864.5, message, prio: null }));
    res.json({ log, nextID: next, pid: f.pid, file: `/var/log/pihole/${req.params.file}.log`, took: 0 });
  });

  const app = express();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => { resolve(); });
  });
  const port = String((server.address() as AddressInfo).port);
  app.use(pihole);
  const fleet = new Fleet(
    ['a', 'b'].map((name) => new PiholeClient({ name, url: `http://127.0.0.1:${port}/${name}`, password: '', insecureTls: false }))
  );
  const ctx = { fleet, cfg: {}, audit: {} } as unknown as Ctx;
  app.use('/api', logsRouter(ctx, new ApiRegistry()));
  api = `http://127.0.0.1:${port}/api`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  fakes.set('a', { pid: 52, written: ['l0', 'l1', 'l2'], size: 4, seen: [] });
  fakes.set('b', { pid: 77, written: [], size: 4, seen: [] });
});

async function get(path: string): Promise<{ status: number; body: InstanceResult<LogTail> & { error?: string } }> {
  const r = await fetch(`${api}${path}`);
  return { status: r.status, body: (await r.json()) as InstanceResult<LogTail> & { error?: string } };
}

const fake = (name: string): FakeLog => {
  const f = fakes.get(name);
  if (!f) throw new Error(name);
  return f;
};

describe('GET /logs/:file', () => {
  it('follows a log with the cursor', async () => {
    const first = await get('/logs/dnsmasq?instance=a');
    expect(first.status).toBe(200);
    if (!first.body.ok) throw new Error(first.body.error);
    expect(first.body.data.lines.map((l) => l.message)).toEqual(['l0', 'l1', 'l2']);
    expect(first.body.data).toMatchObject({ cursor: { nextID: 3, pid: 52 }, file: '/var/log/pihole/dnsmasq.log' });

    fake('a').written.push('l3', 'l4');
    const next = await get('/logs/dnsmasq?instance=a&nextID=3&pid=52');
    if (!next.body.ok) throw new Error(next.body.error);
    expect(next.body.data.lines.map((l) => l.message)).toEqual(['l3', 'l4']);
    expect(next.body.data.cursor).toEqual({ nextID: 5, pid: 52 });
    expect(fake('a').seen).toEqual([{ file: 'dnsmasq' }, { file: 'dnsmasq', nextID: '3' }]);
  });

  it('starts over after FTL restarted', async () => {
    fake('a').pid = 90;
    fake('a').written = ['r0'];
    const r = await get('/logs/ftl?instance=a&nextID=3&pid=52');
    if (!r.body.ok) throw new Error(r.body.error);
    expect(r.body.data).toMatchObject({ restarted: true, cursor: { nextID: 1, pid: 90 } });
    expect(r.body.data.lines.map((l) => l.message)).toEqual(['r0']);
    expect(fake('a').seen).toEqual([{ file: 'ftl', nextID: '3' }, { file: 'ftl' }]);
  });

  it('reports a Pi-hole that cannot be read as its own error', async () => {
    fake('b').mode = 'down';
    const r = await get('/logs/webserver?instance=b');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ instance: 'b', ok: false, error: 'FTL is down' });
  });

  it('treats an answer without its list or cursor as an error, never as no lines', async () => {
    for (const mode of ['no-list', 'null-list', 'bad-next', 'null-entry', 'no-message', 'no-time'] as const) {
      fake('b').mode = mode;
      const r = await get('/logs/dnsmasq?instance=b');
      expect(r.body.ok).toBe(false);
      expect(r.body.error).toMatch(/^Unexpected response from b/);
    }
  });

  it('reads an empty priority and an odd process id as none', async () => {
    fake('b').mode = 'odd-entries';
    const r = await get('/logs/dnsmasq?instance=b');
    if (!r.body.ok) throw new Error(r.body.error);
    expect(r.body.data.lines).toEqual([
      { timestamp: 1, message: '', prio: null },
      { timestamp: 2, message: 'ok', prio: 'INFO' },
    ]);
    expect(r.body.data.cursor).toEqual({ nextID: 3, pid: null });
  });

  it('rejects unknown logs, instances and cursors', async () => {
    expect((await get('/logs/pihole?instance=a')).status).toBe(400);
    expect((await get('/logs/dnsmasq')).status).toBe(400);
    expect((await get('/logs/dnsmasq?instance=a&instance=b')).status).toBe(400);
    expect((await get('/logs/dnsmasq?instance=a&nextID=-1')).status).toBe(400);
    expect((await get('/logs/dnsmasq?instance=a&nextID=1.5')).status).toBe(400);
    expect((await get('/logs/dnsmasq?instance=a&pid=x&nextID=1')).status).toBe(400);
    const unknown = await get('/logs/dnsmasq?instance=zz');
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatch(/Unknown instance/);
    expect(fake('a').seen).toEqual([]);
  });
});
