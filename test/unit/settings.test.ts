import { describe, expect, it } from 'vitest';
import type { FlatConfigItem } from '../../src/server/fleet/diff.js';
import type { Fleet } from '../../src/server/fleet/fleet.js';
import {
  applySettingsPlanLocked,
  type FlatConfigRead,
  planSettings,
  type SettingsPlan,
  valueProblem,
} from '../../src/server/fleet/settings.js';
import type { InstanceResult } from '../../src/shared/types.js';

const item = (value: unknown, over: Partial<FlatConfigItem> = {}): FlatConfigItem => ({
  value,
  restartsDns: false,
  envLocked: false,
  ...over,
});

const config = (items: Record<string, FlatConfigItem>) => new Map(Object.entries(items));

// planSettings is given the configuration it would otherwise read, so it
// never touches the fleet.
const noFleet = {} as Fleet;

describe('valueProblem', () => {
  it('accepts a value of the same kind', () => {
    expect(valueProblem(item(true, { type: 'boolean' }), false)).toBeNull();
    expect(valueProblem(item('a', { type: 'string' }), '')).toBeNull();
    expect(valueProblem(item(['x'], { type: 'string array' }), [])).toBeNull();
    expect(valueProblem(item(60, { type: 'double' }), 61.5)).toBeNull();
  });

  it('refuses another kind of value', () => {
    expect(valueProblem(item(true, { type: 'boolean' }), 'true')).toBe('must be true or false, not text');
    expect(valueProblem(item(10, { type: 'integer' }), '10')).toBe('must be a number, not text');
    expect(valueProblem(item(['x'], { type: 'string array' }), 'x')).toBe('must be a list of text, not text');
    expect(valueProblem(item(['x'], { type: 'string array' }), ['x', 1])).toBe('must be a list of text');
    expect(valueProblem(item('a'), null)).toBe('must be text, not null');
  });

  it('lets a nullable setting move between null and a value of its kind', () => {
    // Empty now, a number by default: a number or null fits, text doesn't.
    const empty = item(null, { type: 'integer', default: 5 });
    expect(valueProblem(empty, 5)).toBeNull();
    expect(valueProblem(empty, null)).toBeNull();
    expect(valueProblem(empty, 'x')).toBe('must be a number, not text');
    // Set now, empty by default: back to null is fine.
    const set = item('abc', { type: 'string', default: null });
    expect(valueProblem(set, null)).toBeNull();
    expect(valueProblem(set, 'def')).toBeNull();
    // Null with no default to compare against: Pi-hole decides.
    expect(valueProblem(item(null), 'anything')).toBeNull();
  });

  it('checks integer, unsigned and 16-bit numbers', () => {
    expect(valueProblem(item(10, { type: 'integer' }), 1.5)).toBe('must be a whole number');
    expect(valueProblem(item(10, { type: 'integer' }), -3)).toBeNull();
    expect(valueProblem(item(10, { type: 'unsigned integer' }), -3)).toBe('must not be negative');
    expect(valueProblem(item(53, { type: 'unsigned integer (16 bit)' }), 70000)).toBe('must be at most 65535');
    expect(valueProblem(item(60, { type: 'double' }), Number.NaN)).toBe('must be a finite number');
  });

  it('only allows the listed values of an enum', () => {
    const mode = item('NULL', { type: 'enum (string)', options: [{ value: 'NULL' }, { value: 'NX' }] });
    expect(valueProblem(mode, 'NX')).toBeNull();
    expect(valueProblem(mode, 'nx')).toBe('must be one of "NULL", "NX"');
    const level = item(0, { type: 'enum (unsigned integer)', options: [{ value: 0 }, { value: 1 }] });
    expect(valueProblem(level, 1)).toBeNull();
    expect(valueProblem(level, '1')).toBe('must be one of 0, 1');
  });
});

describe('planSettings', () => {
  const read: FlatConfigRead = {
    flat: {
      a: config({
        'dns.cache.size': item(10000, { type: 'unsigned integer', restartsDns: true }),
        'dns.upstreams': item(['9.9.9.9'], { type: 'string array', envLocked: true }),
        'dns.blocking.mode': item('NULL', { type: 'enum (string)', options: [{ value: 'NULL' }, { value: 'NX' }] }),
        'misc.new': item(true, { type: 'boolean' }),
        'webserver.api.app_key': item('********', { type: 'password (write-only string)' }),
      }),
      b: config({
        'dns.cache.size': item(5000, { type: 'unsigned integer', restartsDns: true }),
        'dns.upstreams': item(['1.1.1.1'], { type: 'string array' }),
        'dns.blocking.mode': item('NX', { type: 'enum (string)', options: [{ value: 'NULL' }, { value: 'NX' }] }),
        'webserver.api.app_key': item('********', { type: 'password (write-only string)' }),
      }),
    },
    errors: { c: 'connection refused' },
  };

  it('plans only the instances where the value changes', async () => {
    const plan = await planSettings(noFleet, [{ path: 'dns.cache.size', value: 10000 }], ['a', 'b'], read);
    expect(plan.problems).toEqual([]);
    expect(plan.perInstance).toEqual({
      a: [],
      b: [{ path: 'dns.cache.size', from: 5000, to: 10000, restartsDns: true }],
    });
  });

  it('copies from another instance and skips that instance itself', async () => {
    const plan = await planSettings(noFleet, [{ path: 'dns.blocking.mode', fromInstance: 'b' }], ['a', 'b'], read);
    expect(plan.problems).toEqual([]);
    expect(plan.perInstance).toEqual({ a: [{ path: 'dns.blocking.mode', from: 'NULL', to: 'NX', restartsDns: false }], b: [] });
  });

  it('does not check the kind of a value copied from another instance', async () => {
    const mixed: FlatConfigRead = {
      flat: { a: config({ 'misc.x': item('10', { type: 'string' }) }), b: config({ 'misc.x': item(5, { type: 'integer' }) }) },
      errors: {},
    };
    const plan = await planSettings(noFleet, [{ path: 'misc.x', fromInstance: 'a' }], ['a', 'b'], mixed);
    expect(plan.problems).toEqual([]);
    expect(plan.perInstance.b).toEqual([{ path: 'misc.x', from: 5, to: '10', restartsDns: false }]);
  });

  it('refuses to copy a secret by its type from the source', async () => {
    const plan = await planSettings(noFleet, [{ path: 'webserver.api.app_key', fromInstance: 'a' }], ['b'], read);
    expect(plan.problems).toEqual(["webserver.api.app_key holds a secret and can't be copied or set from here."]);
  });

  it('refuses secrets by name and by type', async () => {
    const plan = await planSettings(
      noFleet,
      [
        { path: 'webserver.api.pwhash', value: 'x' },
        { path: 'webserver.api.app_key', value: 'x' },
      ],
      ['a', 'b'],
      read
    );
    expect(plan.problems).toEqual([
      "webserver.api.pwhash holds a secret and can't be copied or set from here.",
      "webserver.api.app_key holds a secret and can't be copied or set from here.",
    ]);
    expect(plan.perInstance).toEqual({ a: [], b: [] });
  });

  it('reports env-locked settings, but not when they already match', async () => {
    const locked = await planSettings(noFleet, [{ path: 'dns.upstreams', value: ['1.1.1.1'] }], ['a', 'b'], read);
    expect(locked.problems).toEqual([
      "dns.upstreams on a is set by an environment variable (FTLCONF_…) and can't be changed via the API.",
    ]);
    const same = await planSettings(noFleet, [{ path: 'dns.upstreams', value: ['9.9.9.9'] }], ['a', 'b'], read);
    expect(same.problems).toEqual([]);
    expect(same.perInstance.b).toEqual([{ path: 'dns.upstreams', from: ['1.1.1.1'], to: ['9.9.9.9'], restartsDns: false }]);
  });

  it('refuses a typed-in value that does not fit the setting', async () => {
    const plan = await planSettings(
      noFleet,
      [
        { path: 'dns.cache.size', value: '10000' },
        { path: 'dns.blocking.mode', value: 'IP' },
      ],
      ['a', 'b'],
      read
    );
    expect(plan.problems).toEqual([
      'dns.cache.size on a must be a number, not text.',
      'dns.cache.size on b must be a number, not text.',
      'dns.blocking.mode on a must be one of "NULL", "NX".',
      'dns.blocking.mode on b must be one of "NULL", "NX".',
    ]);
    expect(plan.perInstance).toEqual({ a: [], b: [] });
  });

  it('reports settings missing on a target and leaves unreadable targets to errors', async () => {
    const plan = await planSettings(noFleet, [{ path: 'misc.new', value: false }], ['a', 'b', 'c'], read);
    expect(plan.problems).toEqual(['misc.new does not exist on b (different Pi-hole version?).']);
    expect(plan.perInstance).toEqual({ a: [{ path: 'misc.new', from: true, to: false, restartsDns: false }], b: [], c: [] });
    expect(plan.errors).toEqual({ c: 'connection refused' });
  });

  it('reports a source instance that does not have the setting', async () => {
    const plan = await planSettings(noFleet, [{ path: 'misc.new', fromInstance: 'b' }], ['a'], read);
    expect(plan.problems).toEqual(['misc.new not found on b.']);
    const unreadable = await planSettings(noFleet, [{ path: 'misc.new', fromInstance: 'c' }], ['a'], read);
    expect(unreadable.problems).toEqual(['misc.new not found on c (connection refused).']);
  });
});

describe('applySettingsPlanLocked', () => {
  // Runs the work on each named instance in order, like the real fleet, and
  // records the config patches it was asked to write.
  function fakeFleet(failOn?: string) {
    const patches: Record<string, unknown>[] = [];
    const fleet = {
      async runSequentialLocked<T>(fn: (c: unknown) => Promise<T>, names: string[]): Promise<InstanceResult<T>[]> {
        const results: InstanceResult<T>[] = [];
        for (const name of names) {
          const client = {
            name,
            async patchConfig(patch: Record<string, unknown>) {
              if (name === failOn) throw new Error('400 bad value');
              patches.push({ [name]: patch });
            },
          };
          try {
            results.push({ instance: name, ok: true, data: await fn(client) });
          } catch (err) {
            results.push({ instance: name, ok: false, error: (err as Error).message });
          }
        }
        return results;
      },
    } as unknown as Fleet;
    return { fleet, patches };
  }

  const plan: SettingsPlan = {
    perInstance: {
      a: [
        { path: 'dns.cache.size', from: 5000, to: 10000, restartsDns: true },
        { path: 'dns.cache.optimizer', from: 3600, to: 0, restartsDns: true },
        { path: 'misc.privacylevel', from: 1, to: 0, restartsDns: false },
      ],
      b: [],
    },
    errors: { c: 'connection refused' },
    problems: [],
  };

  it('writes one merged patch per instance and reports the others', async () => {
    const { fleet, patches } = fakeFleet();
    const results = await applySettingsPlanLocked(fleet, plan, ['a', 'b', 'c']);
    expect(patches).toEqual([{ a: { dns: { cache: { size: 10000, optimizer: 0 } }, misc: { privacylevel: 0 } } }]);
    expect(results).toEqual([
      { instance: 'a', ok: true, data: { changed: ['dns.cache.size', 'dns.cache.optimizer', 'misc.privacylevel'] } },
      { instance: 'b', ok: true, data: { changed: [] } },
      { instance: 'c', ok: false, error: 'connection refused' },
    ]);
  });

  it('reports a failed write', async () => {
    const { fleet } = fakeFleet('a');
    const results = await applySettingsPlanLocked(fleet, plan, ['a']);
    expect(results).toEqual([{ instance: 'a', ok: false, error: '400 bad value' }]);
  });
});
