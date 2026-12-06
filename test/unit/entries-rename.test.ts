// Changing what identifies an entry (a regex pattern, its type or kind):
// the new entry goes in first, then the old one is deleted and checked gone.

import { describe, expect, it } from 'vitest';
import { PiholeApiError } from '../../src/server/pihole/client.js';
import { type Adapter, adapters, canonicalDomain, renameOnInstance } from '../../src/server/routes/entries.js';
import type { DomainEntry, PiDomain } from '../../src/shared/types.js';

const DEFAULT_GROUP = { id: 0, name: 'Default', comment: null, enabled: true };
const domains = adapters.find((a) => a.path === 'domains') as unknown as Adapter<DomainEntry>;

function fakeClient(
  start: Omit<PiDomain, 'id' | 'groups'>[],
  opts: { keepOnDelete?: boolean; duringDelete?: (rows: PiDomain[]) => PiDomain[] } = {}
) {
  let rows: PiDomain[] = start.map((d, i) => ({ ...d, id: i + 1, groups: [0] }));
  const calls: string[] = [];
  return {
    calls,
    rows: () => rows,
    client: {
      name: 'fake',
      getGroups: async () => [DEFAULT_GROUP],
      getDomains: async () => rows,
      upsertDomain: async (d: Omit<PiDomain, 'id'>) => {
        calls.push(`upsert ${d.type}/${d.kind}/${d.domain}`);
        const same = (r: PiDomain) => r.domain === d.domain && r.type === d.type && r.kind === d.kind;
        if (rows.some(same)) {
          rows = rows.map((r) => (same(r) ? { ...r, ...d } : r));
          return 'updated';
        }
        rows = [...rows, { ...d, id: rows.length + 1 }];
        return 'created';
      },
      deleteDomains: async (items: { domain: string; type: string; kind: string }[]) => {
        calls.push(`delete ${items.map((i) => `${i.type}/${i.kind}/${i.domain}`).join(',')}`);
        if (opts.keepOnDelete) return;
        const before = rows.length;
        rows = rows.filter((r) => !items.some((i) => i.domain === r.domain && i.type === r.type && i.kind === r.kind));
        // What someone else changes at the same moment.
        if (opts.duringDelete) rows = opts.duringDelete(rows);
        if (rows.length === before) throw new PiholeApiError('{"took":0.001}', 404);
      },
    },
  };
}

const OLD = '(^|\\.)azure\\.com$';
const NEW = '(^|\\.)iam\\.ad(\\.ext)?\\.azure\\.com$';
const entry = (domain: string, over: Partial<DomainEntry> = {}): DomainEntry => ({
  domain,
  type: 'allow',
  kind: 'regex',
  comment: 'azure sign-in',
  groups: ['Default'],
  enabled: true,
  ...over,
});
const base = { comment: 'azure sign-in', enabled: true, date_added: 0, date_modified: 0 } as const;

describe('renaming an entry', () => {
  it('adds the new pattern before deleting the old one', async () => {
    const f = fakeClient([{ ...base, domain: OLD, type: 'allow', kind: 'regex' }]);
    const stats = await renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW), false);
    expect(f.calls).toEqual([`upsert allow/regex/${NEW}`, `delete allow/regex/${OLD}`]);
    expect(f.rows().map((r) => r.domain)).toEqual([NEW]);
    expect(stats).toMatchObject({ created: 1, deleted: 1 });
  });

  it('moves an entry to another type or kind', async () => {
    const f = fakeClient([{ ...base, domain: OLD, type: 'deny', kind: 'regex' }]);
    await renameOnInstance(domains, f.client as never, `deny/regex/${OLD}`, entry(OLD, { type: 'allow' }), false);
    expect(f.rows().map((r) => `${r.type}/${r.kind}/${r.domain}`)).toEqual([`allow/regex/${OLD}`]);
  });

  it('only adds on an instance that lacks the old entry', async () => {
    const f = fakeClient([]);
    const stats = await renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW), false);
    expect(f.calls).toEqual([`upsert allow/regex/${NEW}`]);
    expect(stats.deleted).toBe(0);
  });

  it('deletes nothing when the key did not change', async () => {
    const f = fakeClient([{ ...base, domain: OLD, type: 'allow', kind: 'regex' }]);
    await renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(OLD, { comment: 'changed' }), false);
    expect(f.calls).toEqual([`upsert allow/regex/${OLD}`]);
    expect(f.rows()).toHaveLength(1);
  });

  it('fails when the old entry is still there afterwards', async () => {
    const f = fakeClient([{ ...base, domain: OLD, type: 'allow', kind: 'regex' }], { keepOnDelete: true });
    await expect(
      renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW), false)
    ).rejects.toThrow(/could not be deleted/);
    // The new entry is in place, so nothing was lost.
    expect(f.rows().map((r) => r.domain)).toContain(NEW);
  });

  it('refuses to overwrite an entry already under the new key', async () => {
    const f = fakeClient([
      { ...base, domain: OLD, type: 'allow', kind: 'regex' },
      { ...base, domain: NEW, type: 'allow', kind: 'regex', comment: 'keep me' },
    ]);
    await expect(
      renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW), false)
    ).rejects.toThrow(/already exists on fake/);
    expect(f.calls).toEqual([]);
    expect(f.rows().find((r) => r.domain === NEW)?.comment).toBe('keep me');
  });

  it('finishes on a retry after the old entry could not be deleted', async () => {
    const f = fakeClient([{ ...base, domain: OLD, type: 'allow', kind: 'regex' }], { keepOnDelete: true });
    await expect(renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW), false)).rejects.toThrow();
    const retry = fakeClient(f.rows().map(({ id: _id, groups: _g, ...r }) => r));
    const stats = await renameOnInstance(domains, retry.client as never, `allow/regex/${OLD}`, entry(NEW), false);
    expect(retry.calls).toEqual([`delete allow/regex/${OLD}`]);
    expect(retry.rows().map((r) => r.domain)).toEqual([NEW]);
    expect(stats).toMatchObject({ unchanged: 1, deleted: 1 });
  });

  it('finishes a retry whatever order the request gives the groups in', async () => {
    const f = fakeClient([
      { ...base, domain: OLD, type: 'allow', kind: 'regex' },
      { ...base, domain: NEW, type: 'allow', kind: 'regex' },
    ]);
    const twoGroups = { ...f.client, getGroups: async () => [DEFAULT_GROUP, { ...DEFAULT_GROUP, id: 1, name: 'Work' }] };
    const renamed = f.rows().find((r) => r.domain === NEW);
    if (renamed) renamed.groups = [0, 1];
    await renameOnInstance(domains, twoGroups as never, `allow/regex/${OLD}`, entry(NEW, { groups: ['Work', 'Default'] }), false);
    expect(f.calls).toEqual([`delete allow/regex/${OLD}`]);
  });

  it('finishes a retry that sends an empty comment, which Pi-hole stores as none', async () => {
    const f = fakeClient([
      { ...base, domain: OLD, type: 'allow', kind: 'regex' },
      { ...base, domain: NEW, type: 'allow', kind: 'regex', comment: null },
    ]);
    await renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW, { comment: '' }), false);
    expect(f.calls).toEqual([`delete allow/regex/${OLD}`]);
  });

  it('counts a group listed twice once', async () => {
    const f = fakeClient([
      { ...base, domain: OLD, type: 'allow', kind: 'regex' },
      { ...base, domain: NEW, type: 'allow', kind: 'regex' },
    ]);
    await renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW, { groups: ['Default', 'Default'] }), false);
    expect(f.rows().map((r) => r.domain)).toEqual([NEW]);
  });

  it('writes the new entry back when it vanished while the old one was deleted', async () => {
    // A rename the other way (NEW to OLD) or a delete of NEW runs at the same time.
    const f = fakeClient(
      [
        { ...base, domain: OLD, type: 'allow', kind: 'regex' },
        { ...base, domain: NEW, type: 'allow', kind: 'regex' },
      ],
      { duringDelete: (rows) => rows.filter((r) => r.domain !== NEW) }
    );
    const stats = await renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW), false);
    expect(f.rows().map((r) => r.domain)).toEqual([NEW]);
    expect(stats).toMatchObject({ created: 1, deleted: 1 });
  });

  it('keeps an edit someone made to the new entry meanwhile', async () => {
    const f = fakeClient(
      [
        { ...base, domain: OLD, type: 'allow', kind: 'regex' },
        { ...base, domain: NEW, type: 'allow', kind: 'regex' },
      ],
      { duringDelete: (rows) => rows.map((r) => (r.domain === NEW ? { ...r, comment: 'edited meanwhile' } : r)) }
    );
    await renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW), false);
    expect(f.rows().map((r) => `${r.domain} ${r.comment}`)).toEqual([`${NEW} edited meanwhile`]);
  });

  it('writes the new entry when it vanished on an instance that had no old one', async () => {
    const f = fakeClient([{ ...base, domain: NEW, type: 'allow', kind: 'regex' }]);
    const vanishing = {
      ...f.client,
      // The first read sees the new entry; it is gone by the time the rename writes.
      getDomains: (() => {
        let reads = 0;
        return async () => (reads++ === 0 ? f.rows() : f.rows().filter((r) => r.domain !== NEW));
      })(),
    };
    await renameOnInstance(domains, vanishing as never, `allow/regex/${OLD}`, entry(NEW), false);
    expect(f.calls).toEqual([`upsert allow/regex/${NEW}`]);
  });

  it('loses neither entry when two renames run the opposite way at once', async () => {
    const f = fakeClient([
      { ...base, domain: OLD, type: 'allow', kind: 'regex' },
      { ...base, domain: NEW, type: 'allow', kind: 'regex' },
    ]);
    await Promise.all([
      renameOnInstance(domains, f.client as never, `allow/regex/${OLD}`, entry(NEW), false),
      renameOnInstance(domains, f.client as never, `allow/regex/${NEW}`, entry(OLD), false),
    ]);
    expect(f.rows().length).toBeGreaterThan(0);
  });

  it('treats a change of case in an exact domain as the same entry', async () => {
    const f = fakeClient([{ ...base, domain: 'example.com', type: 'deny', kind: 'exact' }]);
    const body = domains.schema.parse(entry('EXAMPLE.com', { type: 'deny', kind: 'exact' }));
    await renameOnInstance(domains, f.client as never, 'deny/exact/example.com', body, false);
    expect(f.calls).toEqual(['upsert deny/exact/example.com']);
    expect(f.rows()).toHaveLength(1);
  });

  it('stores exact domains the way Pi-hole does, and leaves regex patterns alone', () => {
    expect(canonicalDomain('Ads.Example.COM')).toBe('ads.example.com');
    expect(canonicalDomain('Bücher.example')).toBe('xn--bcher-kva.example');
    expect(domains.schema.parse(entry('Ads\\.Example', { kind: 'regex' })).domain).toBe('Ads\\.Example');
  });

  it('is not offered for groups, whose members would lose them', () => {
    expect(adapters.find((a) => a.path === 'groups')?.renamable).toBe(false);
  });
});
