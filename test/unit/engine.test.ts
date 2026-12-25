// Sync engine behaviour with fake instances: resources are in-memory maps,
// clients only answer what the engine asks outside the resource handlers.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncJob, SyncResource } from '../../src/shared/types.js';

interface FakeInstance {
  down: boolean;
  // resource → key → hash (the stored value is the hash itself)
  data: Map<SyncResource, Map<string, string>>;
  failApply: Set<SyncResource>;
  failHealthAfterApply: boolean;
  unhealthy: boolean;
  applied: string[];
  config: Record<string, unknown>;
  patched: Record<string, unknown>[];
  configDown: boolean;
  gravityFails: number;
  gravityRuns: number;
  imports: number;
}

const world = vi.hoisted(() => new Map<string, FakeInstance>());

vi.mock('../../src/server/sync/resources.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/server/sync/resources.js')>();
  const handler = (id: SyncResource, rolling: boolean) => ({
    id,
    rolling,
    async read(c: { name: string }) {
      const inst = world.get(c.name);
      if (!inst || inst.down) throw new Error(`${c.name} unreachable`);
      const m = inst.data.get(id) ?? new Map<string, string>();
      return new Map([...m].map(([k, h]) => [k, { value: { key: k, hash: h }, hash: h }]));
    },
    async apply(c: { name: string }, upserts: unknown[], deletes: unknown[]) {
      const inst = world.get(c.name);
      if (!inst) throw new Error('no such instance');
      inst.applied.push(id);
      if (inst.failApply.has(id)) throw new Error(`${id} write failed on ${c.name}`);
      const m = inst.data.get(id) ?? new Map<string, string>();
      inst.data.set(id, m);
      for (const u of upserts as { key: string; hash: string }[]) m.set(u.key, u.hash);
      for (const d of deletes as { key: string }[]) m.delete(d.key);
      if (rolling && inst.failHealthAfterApply) inst.unhealthy = true;
    },
  });
  return {
    ...real,
    handlerFor: (r: SyncResource) => handler(r, r === 'dnsHosts' || r === 'dnsCnames'),
  };
});

const { Fleet } = await import('../../src/server/fleet/fleet.js');
const { SyncEngine } = await import('../../src/server/sync/engine.js');
const { jobInputSchema } = await import('../../src/server/sync/jobs.js');
const { Sites } = await import('../../src/server/sites.js');
const { AuditLog } = await import('../../src/server/audit.js');
const { Store } = await import('../../src/server/store.js');

function instance(name: string, data: Partial<Record<SyncResource, Record<string, string>>> = {}): FakeInstance {
  const inst: FakeInstance = {
    down: false,
    data: new Map(Object.entries(data).map(([r, m]) => [r as SyncResource, new Map(Object.entries(m))])),
    failApply: new Set(),
    failHealthAfterApply: false,
    unhealthy: false,
    applied: [],
    config: { dns: { upstreams: ['9.9.9.9'] } },
    patched: [],
    configDown: false,
    gravityFails: 0,
    gravityRuns: 0,
    imports: 0,
  };
  world.set(name, inst);
  return inst;
}

function client(name: string) {
  const inst = () => {
    const i = world.get(name);
    if (!i) throw new Error('no such instance');
    return i;
  };
  return {
    name,
    url: `http://${name}`,
    dnsAddress: undefined,
    async getBlocking() {
      const i = inst();
      if (i.down || i.unhealthy) throw new Error(`${name} unreachable`);
      return { blocking: 'enabled' };
    },
    async getConfigDetailed() {
      const i = inst();
      if (i.down || i.configDown) throw new Error(`${name} config unreadable`);
      return { config: i.config };
    },
    async patchConfig(patch: Record<string, unknown>) {
      const i = inst();
      i.patched.push(patch);
      i.config = { ...i.config, ...patch };
    },
    async runGravity() {
      const i = inst();
      i.gravityRuns++;
      if (i.gravityFails > 0) {
        i.gravityFails--;
        throw new Error('gravity failed');
      }
      return new Response(null);
    },
    async exportTeleporter() {
      return new ArrayBuffer(8);
    },
    async importTeleporter() {
      inst().imports++;
    },
  };
}

const ALL: SyncResource[] = ['groups', 'domains', 'lists', 'clients', 'dnsHosts', 'dnsCnames'];

function makeJob(input: Record<string, unknown>, only: SyncResource[] = ALL): SyncJob {
  const resources = Object.fromEntries(ALL.map((r) => [r, only.includes(r)]));
  return { id: 'job-test', ...jobInputSchema.parse({ name: 'test', backup: { beforeRun: 'never' }, resources, ...input }) } as SyncJob;
}

function engine(names: string[], store: Awaited<ReturnType<typeof Store.open>> | null = null) {
  // Room for a busy machine; a failed probe waits a second in any case.
  const fleet = new Fleet(names.map((n) => client(n)) as never, { timeoutMs: 900, initialDelayMs: 0 });
  return new SyncEngine({
    cfg: { settingsDiff: { ignore: [] }, sites: Sites.resolve({ list: [], assigned: new Map() }, undefined, names).sites } as never,
    fleet,
    store,
    audit: new AuditLog(),
    backups: null,
  });
}

const run = (e: InstanceType<typeof SyncEngine>, job: SyncJob, dryRun = false) =>
  e.run(job, { dryRun, trigger: 'manual', user: 'test' });

beforeEach(() => {
  world.clear();
});

describe('sync engine', () => {
  it('applies the deletion count limit to the whole run', async () => {
    instance('a', { domains: { k: '1' }, groups: { gk: '1' } });
    instance('b', { domains: { k: '1', x: '1', y: '1' }, groups: { gk: '1', g1: '1', g2: '1' } });
    const job = makeJob({ mode: 'one-way', source: 'a', instances: ['b'], deletionLimit: { maxCount: 2 } }, ['domains', 'groups']);
    const r = await run(engine(['a', 'b']), job);
    expect(r.status).toBe('aborted');
    expect(r.message).toMatch(/4 entries in total \(limit 2\)/);
    expect(world.get('b')?.applied).toEqual([]);
  });

  it('stops later restart-capable writes after a failed health check', async () => {
    instance('a', { dnsHosts: { 'nas.lan': '10.0.0.5' }, dnsCnames: { 'web.lan': 'nas.lan' } });
    const b = instance('b', { dnsCnames: { 'web.lan': 'nas.lan' } });
    const c = instance('c', { dnsHosts: { 'nas.lan': '10.0.0.5' } });
    b.failHealthAfterApply = true;
    const job = makeJob(
      { mode: 'one-way', source: 'a', instances: ['b', 'c'], settings: { enabled: true, include: ['dns.*'] } },
      ['dnsHosts', 'dnsCnames']
    );
    world.get('a')!.config = { dns: { upstreams: ['1.1.1.1'] } };
    const r = await run(engine(['a', 'b', 'c']), job);
    // b's DNS hosts write left it unhealthy: c's CNAMEs and all settings wait.
    expect(c.applied).toEqual([]);
    expect(c.patched).toEqual([]);
    expect(r.errors.some((e) => e.instance === 'c' && e.resource === 'dnsCnames' && /Skipped/.test(e.error))).toBe(true);
    expect(r.status).not.toBe('ok');
  });

  it('holds back group deletions on an instance whose entry writes failed', async () => {
    instance('a', { domains: { x: '1' }, groups: {} });
    const b = instance('b', { domains: {}, groups: { old: '1' } });
    b.failApply.add('domains');
    const job = makeJob({ mode: 'one-way', source: 'a', instances: ['b'], deletionLimit: { allowWipe: true } }, ['domains', 'groups']);
    const r = await run(engine(['a', 'b']), job);
    expect(b.data.get('groups')?.has('old')).toBe(true);
    expect(r.errors.some((e) => e.resource === 'groups' && /held back/.test(e.error))).toBe(true);
  });

  it('reads a settings source that is not a target, and only writes the targets', async () => {
    const a = instance('a');
    const b = instance('b');
    const c = instance('c');
    c.config = { dns: { upstreams: ['1.1.1.1'] } };
    const job = makeJob({ mode: 'one-way', source: 'a', instances: ['b'], settings: { enabled: true, source: 'c', include: ['dns.upstreams'] } }, []);
    const r = await run(engine(['a', 'b', 'c']), job);
    expect(r.status).toBe('ok');
    expect(b.patched).toEqual([{ dns: { upstreams: ['1.1.1.1'] } }]);
    expect(a.patched).toEqual([]);
  });

  it('never writes settings to a list source that is not a target', async () => {
    const a = instance('a');
    const b = instance('b');
    const c = instance('c');
    b.config = { dns: { upstreams: ['1.1.1.1'] } };
    const job = makeJob(
      { mode: 'one-way', source: 'a', instances: ['b', 'c'], settings: { enabled: true, source: 'b', include: ['dns.upstreams'] } },
      ['domains']
    );
    await run(engine(['a', 'b', 'c']), job);
    expect(c.patched).toHaveLength(1);
    expect(a.patched).toEqual([]);
  });

  it('fails (not "no changes") when the settings source cannot be read', async () => {
    instance('a');
    const b = instance('b');
    instance('c').configDown = true;
    const job = makeJob(
      { mode: 'two-way', instances: ['a', 'b'], requireAllReachable: false, settings: { enabled: true, source: 'c', include: ['dns.*'] } },
      []
    );
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'engine-')));
    for (const dryRun of [true, false]) {
      const r = await run(engine(['a', 'b', 'c'], store), job, dryRun);
      expect(r.status).toBe('failed');
      expect(r.errors.map((e) => e.error).join(' ')).toMatch(/Settings source c could not be read/);
    }
    expect(b.patched).toEqual([]);
  });

  it('skips the run when a settings target cannot be read and all must be reachable', async () => {
    const a = instance('a');
    a.config = { dns: { upstreams: ['1.1.1.1'] } };
    const b = instance('b');
    instance('c').configDown = true;
    const job = makeJob({ mode: 'one-way', source: 'a', instances: ['b', 'c'], settings: { enabled: true, include: ['dns.*'] } }, []);
    const r = await run(engine(['a', 'b', 'c']), job);
    expect(r.status).toBe('skipped');
    expect(b.patched).toEqual([]);
  });

  it('checks every Teleporter target before the first import', async () => {
    instance('a');
    const b = instance('b');
    instance('c').down = true;
    const job = makeJob({ mode: 'teleporter', source: 'a', instances: ['b', 'c'] });
    const r = await run(engine(['a', 'b', 'c']), job);
    expect(r.status).toBe('skipped');
    expect(b.imports).toBe(0);
  });

  it('retries a failed gravity update on the next run', async () => {
    instance('a', { lists: { 'https://l': '1' } });
    const b = instance('b', { lists: {} });
    b.gravityFails = 1;
    const job = makeJob({ mode: 'one-way', source: 'a', instances: ['b'] }, ['lists']);
    const e = engine(['a', 'b']);
    const first = await run(e, job);
    expect(first.errors.some((x) => x.resource === 'gravity')).toBe(true);
    const dry = await run(e, job, true);
    expect(dry.message).toMatch(/Gravity is still due on b/);
    const second = await run(e, job);
    expect(second.gravity).toEqual(['b']);
    expect(second.status).toBe('ok');
    const third = await run(e, job);
    expect(third.status).toBe('no-changes');
    expect(b.gravityRuns).toBe(2);
  });

  // Such a job can't be saved any more, but may still be stored.
  it('remembers the list state when the settings part has nothing to copy, so deletions pass on', async () => {
    const a = instance('a', { domains: { keep: '1', drop: '1' } });
    const b = instance('b');
    const e = engine(['a', 'b'], await Store.open(mkdtempSync(join(tmpdir(), 'engine-'))));
    const job = makeJob({ mode: 'two-way', settings: { enabled: true, source: 'a' }, limits: { maxDeletePercent: 100 } }, ['domains']);
    const first = await run(e, job);
    expect(first.errors.some((x) => x.resource === 'settings')).toBe(true);
    expect(b.data.get('domains')?.size).toBe(2);
    a.data.get('domains')?.delete('drop');
    await run(e, job);
    expect(b.data.get('domains')).toEqual(new Map([['keep', '1']]));
  });

  it('keeps an offline instance\'s last synced state, so fleet edits survive its return', async () => {
    instance('a', { domains: { x: '1', y: '1', z: '1' } });
    instance('b', { domains: { x: '1', y: '1', z: '1' } });
    const c = instance('c', { domains: { x: '1', y: '1', z: '1' } });
    const store = await Store.open(mkdtempSync(join(tmpdir(), 'engine-')));
    const e = engine(['a', 'b', 'c'], store);
    const job = makeJob({ mode: 'two-way', requireAllReachable: false }, ['domains']);
    expect((await run(e, job)).status).toBe('no-changes');

    // c goes away; a edits x and deletes z.
    c.down = true;
    world.get('a')?.data.get('domains')?.set('x', '2');
    world.get('a')?.data.get('domains')?.delete('z');
    expect((await run(e, job)).status).toBe('ok');
    expect(world.get('b')?.data.get('domains')).toEqual(new Map([['x', '2'], ['y', '1']]));

    // c returns with its old x and z, and an edit of its own to y.
    c.down = false;
    c.data.get('domains')?.set('y', '3');
    const back = await run(e, job);
    expect(back.status).toBe('ok');
    for (const n of ['a', 'b', 'c']) expect(world.get(n)?.data.get('domains')).toEqual(new Map([['x', '2'], ['y', '3']]));
  });
});
