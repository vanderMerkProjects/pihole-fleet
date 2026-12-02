import { describe, expect, it } from 'vitest';
import {
  type Baseline,
  exceedsDeletionLimit,
  type InstanceView,
  planOneWay,
  planTwoWay,
  type TwoWayOptions,
} from '../../src/server/sync/planner.js';

// Instance helper: view('a', { x: 'h1', y: ['h2', 100] }) — hash, optional modified.
function view(name: string, entries: Record<string, string | [string, number]>): InstanceView {
  return {
    name,
    entries: new Map(
      Object.entries(entries).map(([key, v]) => {
        const [hash, modified] = Array.isArray(v) ? v : [v, undefined];
        return [key, { key, hash, modified }];
      })
    ),
  };
}

const base = (participants: string[], hashes: Record<string, string>): Baseline => ({ participants, hashes });
const prefer = (...order: string[]): TwoWayOptions => ({ deletions: 'propagate', conflict: 'prefer', preference: order });
const newest = (...order: string[]): TwoWayOptions => ({ deletions: 'propagate', conflict: 'newest', preference: order });

describe('planTwoWay', () => {
  it('first run (no baseline) is a union without deletions', () => {
    const p = planTwoWay([view('a', { x: '1' }), view('b', { y: '2' })], null, prefer('a', 'b'));
    expect(p.ops).toEqual([
      { op: 'upsert', instance: 'b', key: 'x', from: 'a' },
      { op: 'upsert', instance: 'a', key: 'y', from: 'b' },
    ]);
    expect(p.deletions).toBe(0);
    expect(p.result).toEqual({ x: '1', y: '2' });
  });

  it('a one-sided edit wins even against the preferred instance', () => {
    // b (not preferred) edited x; a still has the baseline version.
    const p = planTwoWay(
      [view('a', { x: 'old' }), view('b', { x: 'new' })],
      base(['a', 'b'], { x: 'old' }),
      prefer('a', 'b')
    );
    expect(p.ops).toEqual([{ op: 'upsert', instance: 'a', key: 'x', from: 'b' }]);
    expect(p.conflicts).toEqual([]);
  });

  it('applies the same rule to DNS-style entries without timestamps', () => {
    const p = planTwoWay(
      [view('a', { 'nas.lan': '10.0.0.5' }), view('b', { 'nas.lan': '10.0.0.6' })],
      base(['a', 'b'], { 'nas.lan': '10.0.0.5' }),
      newest('a', 'b')
    );
    expect(p.ops).toEqual([{ op: 'upsert', instance: 'a', key: 'nas.lan', from: 'b' }]);
  });

  it('resolves competing edits by newest date_modified', () => {
    const p = planTwoWay(
      [view('a', { x: ['va', 200] }), view('b', { x: ['vb', 300] })],
      base(['a', 'b'], { x: 'old' }),
      newest('a', 'b')
    );
    expect(p.ops).toEqual([{ op: 'upsert', instance: 'a', key: 'x', from: 'b' }]);
    expect(p.conflicts).toEqual([{ key: 'x', winner: 'b', versions: ['a', 'b'], rule: 'newest' }]);
  });

  it('falls back to preference when a competing version has no timestamp', () => {
    const p = planTwoWay(
      [view('a', { x: 'va' }), view('b', { x: ['vb', 300] })],
      base(['a', 'b'], { x: 'old' }),
      newest('a', 'b')
    );
    expect(p.conflicts.at(0)).toMatchObject({ winner: 'a', rule: 'prefer' });
  });

  it('propagates a deletion when nobody else changed the entry', () => {
    const p = planTwoWay([view('a', {}), view('b', { x: '1' })], base(['a', 'b'], { x: '1' }), prefer('a', 'b'));
    expect(p.ops).toEqual([{ op: 'delete', instance: 'b', key: 'x' }]);
    expect(p.deletions).toBe(1);
    expect(p.result).toEqual({});
  });

  it('a modification beats a deletion (re-creates the entry)', () => {
    const p = planTwoWay([view('a', {}), view('b', { x: '2' })], base(['a', 'b'], { x: '1' }), prefer('a', 'b'));
    expect(p.ops).toEqual([{ op: 'upsert', instance: 'a', key: 'x', from: 'b' }]);
    expect(p.deletions).toBe(0);
  });

  it('never deletes in deletions=never mode (re-creates instead)', () => {
    const p = planTwoWay([view('a', {}), view('b', { x: '1' })], base(['a', 'b'], { x: '1' }), {
      ...prefer('a', 'b'),
      deletions: 'never',
    });
    expect(p.ops).toEqual([{ op: 'upsert', instance: 'a', key: 'x', from: 'b' }]);
  });

  it('an instance outside the baseline (new or restored) never implies deletions', () => {
    // c joined empty: its missing entries are additions for c, not deletions.
    const p = planTwoWay(
      [view('a', { x: '1', y: '2' }), view('b', { x: '1', y: '2' }), view('c', {})],
      base(['a', 'b'], { x: '1', y: '2' }),
      prefer('a', 'b', 'c')
    );
    expect(p.deletions).toBe(0);
    expect(p.ops).toEqual([
      { op: 'upsert', instance: 'c', key: 'x', from: 'a' },
      { op: 'upsert', instance: 'c', key: 'y', from: 'a' },
    ]);
  });

  it('an instance that lost (almost) everything is treated as reset, not as deletions', () => {
    // b was reflashed: only Pi-hole's default entry d survived of five.
    const all = { d: '0', x: '1', y: '2', z: '3', w: '4' };
    const views = [view('a', all), view('b', { d: '0' })];
    const p = planTwoWay(views, base(['a', 'b'], all), prefer('a', 'b'));
    expect(p.deletions).toBe(0);
    expect(p.resets).toEqual(['b']);
    expect(p.ops.filter((o) => o.instance === 'b')).toHaveLength(4);
    // Reset detection can be turned off.
    const off = planTwoWay(views, base(['a', 'b'], all), { ...prefer('a', 'b'), resetBelow: 0 });
    expect(off.deletions).toBe(4);
  });

  it('deletion limits: count, fraction above the floor, and wiping an instance', () => {
    // a deleted x and y since the baseline (keeps 3 of 5, so it isn't a reset).
    const all = { k: '0', l: '1', m: '2', x: '3', y: '4' };
    const views = [view('a', { k: '0', l: '1', m: '2' }), view('b', all)];
    const p = planTwoWay(views, base(['a', 'b'], all), prefer('a', 'b'));
    expect(p.deletions).toBe(2);
    expect(exceedsDeletionLimit(p, views, { maxFraction: 0.3, fractionFloor: 1 })).toMatch(/would delete 2 of 5 entries on b/);
    expect(exceedsDeletionLimit(p, views, { maxCount: 1 })).toMatch(/would delete 2 entries/);
    // Below the floor (default 3), the fraction doesn't apply.
    expect(exceedsDeletionLimit(p, views, { maxFraction: 0.3 })).toBeNull();
    expect(exceedsDeletionLimit(p, views, { maxCount: 5, maxFraction: 1 })).toBeNull();
  });

  it('does not treat an instance with no entries (and no deletions) as a wipe', () => {
    const views = [view('a', { k: '0' }), view('b', {})];
    const p = planTwoWay(views, base(['a', 'b'], {}), prefer('a', 'b'));
    expect(p.deletions).toBe(0);
    expect(exceedsDeletionLimit(p, views, { fractionFloor: 0 })).toBeNull();
    expect(exceedsDeletionLimit({ ...p, ops: [] }, views, { fractionFloor: 0, maxFraction: 0 })).toBeNull();
  });

  it('refuses to empty an instance completely unless allowed', () => {
    const src = view('a', {});
    const t = view('b', { x: '1', y: '2', z: '3' });
    const p = planOneWay(src, [t], 'propagate');
    expect(exceedsDeletionLimit(p, [src, t], {})).toMatch(/would delete all 3 entries on b/);
    expect(exceedsDeletionLimit(p, [src, t], { allowWipe: true })).toBeNull();
    // Removing the last entry or two of a tiny list is allowed.
    const small = planOneWay(src, [view('b', { x: '1' })], 'propagate');
    expect(exceedsDeletionLimit(small, [src, view('b', { x: '1' })], {})).toBeNull();
  });

  it('identical additions on several instances are not a conflict', () => {
    const p = planTwoWay(
      [view('a', { x: '1' }), view('b', { x: '1' }), view('c', {})],
      base(['a', 'b', 'c'], {}),
      prefer('a', 'b', 'c')
    );
    expect(p.conflicts).toEqual([]);
    expect(p.ops).toEqual([{ op: 'upsert', instance: 'c', key: 'x', from: 'a' }]);
  });

  it('does nothing when everything matches the baseline', () => {
    const p = planTwoWay([view('a', { x: '1' }), view('b', { x: '1' })], base(['a', 'b'], { x: '1' }), prefer('a', 'b'));
    expect(p.ops).toEqual([]);
  });
});

describe('planTwoWay with an instance that missed runs', () => {
  // c was unreachable while a and b synced x 'old' → 'new' and deleted z.
  const missed = (): Baseline => ({
    participants: ['a', 'b'],
    hashes: { x: 'new', y: '1' },
    snapshots: { c: { x: 'old', y: '1', z: '1' } },
  });

  it("its stale values lose to the fleet's edits and deletions", () => {
    const p = planTwoWay(
      [view('a', { x: 'new', y: '1' }), view('b', { x: 'new', y: '1' }), view('c', { x: 'old', y: '1', z: '1' })],
      missed(),
      prefer('c', 'a', 'b')
    );
    expect(p.ops).toEqual([
      { op: 'upsert', instance: 'c', key: 'x', from: 'a' },
      { op: 'delete', instance: 'c', key: 'z' },
    ]);
    expect(p.deletions).toBe(1);
    expect(p.conflicts).toEqual([]);
    expect(p.states?.c).toEqual({ x: 'new', y: '1' });
  });

  it('its own edits and deletions still spread', () => {
    const p = planTwoWay(
      [view('a', { x: 'new', y: '1' }), view('b', { x: 'new', y: '1' }), view('c', { x: 'old', z: '1' })],
      { ...missed(), snapshots: { c: { x: 'old', y: '1', z: '1' } } },
      prefer('a', 'b', 'c')
    );
    // c deleted y (unchanged elsewhere): gone everywhere.
    expect(p.ops).toContainEqual({ op: 'delete', instance: 'a', key: 'y' });
    expect(p.ops).toContainEqual({ op: 'delete', instance: 'b', key: 'y' });
    const edited = planTwoWay(
      [view('a', { x: 'new', y: '1' }), view('b', { x: 'new', y: '1' }), view('c', { x: 'old', y: '2' })],
      missed(),
      prefer('a', 'b', 'c')
    );
    expect(edited.ops).toContainEqual({ op: 'upsert', instance: 'a', key: 'y', from: 'c' });
  });

  it("its edit of an entry the fleet changed meanwhile is a conflict, and its deletion of one doesn't propagate", () => {
    const p = planTwoWay(
      [view('a', { x: 'new', y: '1' }), view('b', { x: 'new', y: '1' }), view('c', { x: 'mine', y: '1' })],
      missed(),
      prefer('a', 'b', 'c')
    );
    expect(p.conflicts).toEqual([{ key: 'x', winner: 'a', versions: ['c', 'a', 'b'], rule: 'prefer' }]);
    const del = planTwoWay(
      [view('a', { x: 'new', y: '1' }), view('b', { x: 'new', y: '1' }), view('c', { y: '1' })],
      missed(),
      prefer('a', 'b', 'c')
    );
    expect(del.ops).toEqual([{ op: 'upsert', instance: 'c', key: 'x', from: 'a' }]);
  });

  it('leaves a key alone when no reachable instance holds the agreed version', () => {
    const p = planTwoWay([view('c', { x: 'old', y: '1' }), view('d', { x: 'old', y: '1' })], {
      participants: ['a'],
      hashes: { x: 'new', y: '1' },
      snapshots: { c: { x: 'old', y: '1' }, d: { x: 'old', y: '1' } },
    }, prefer('c', 'd'));
    expect(p.ops).toEqual([]);
    expect(p.states?.c).toEqual({ x: 'old', y: '1' });
    expect(p.result).toEqual({ x: 'new', y: '1' });
  });

  it("measures reset detection against the instance's own snapshot", () => {
    // c missed runs that added many entries; it still has all it had.
    const agreed = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${String(i)}`, '1']));
    const p = planTwoWay([view('a', agreed), view('c', { k0: '1', k1: '1', k2: '1' })], {
      participants: ['a'],
      hashes: agreed,
      snapshots: { c: { k0: '1', k1: '1', k2: '1' } },
    }, prefer('a', 'c'));
    expect(p.resets).toEqual([]);
    expect(p.deletions).toBe(0);
  });
});

describe('planOneWay', () => {
  it('mirrors the source and deletes extras when allowed', () => {
    const src = view('a', { x: '1', y: '2' });
    const t = view('b', { x: 'old', z: '9' });
    expect(planOneWay(src, [t], 'propagate').ops).toEqual([
      { op: 'upsert', instance: 'b', key: 'x', from: 'a' },
      { op: 'upsert', instance: 'b', key: 'y', from: 'a' },
      { op: 'delete', instance: 'b', key: 'z' },
    ]);
    expect(planOneWay(src, [t], 'never').ops.some((o) => o.op === 'delete')).toBe(false);
  });
});
