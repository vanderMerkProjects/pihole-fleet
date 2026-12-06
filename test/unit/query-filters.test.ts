import { describe, expect, it } from 'vitest';
import { filterParams } from '../../src/server/fleet/queries.js';
import {
  localInputToSeconds,
  planAddEntry,
  requestFilters,
  resolveRange,
  sameFilters,
  secondsToLocalInput,
} from '../../src/web/queryFilters.js';

describe('query log text filters', () => {
  it('match typed text anywhere in the domain or client', () => {
    expect(requestFilters({ domain: ' iam.ad ', client: 'laptop' }, new Set())).toEqual({
      domain: '*iam.ad*',
      client: '*laptop*',
    });
  });

  it('keep a clicked value exact', () => {
    const f = requestFilters({ domain: 'support.iam.ad.azure.com', client: '192.168.10.6' }, new Set(['domain', 'client'] as const));
    expect(f).toEqual({ domain: 'support.iam.ad.azure.com', client: '192.168.10.6' });
  });

  it('leave text with its own wildcard and the other filters alone', () => {
    expect(requestFilters({ domain: '*.azure.com', status: 'REGEX', upstream: 'blocklist' }, new Set())).toEqual({
      domain: '*.azure.com',
      status: 'REGEX',
      upstream: 'blocklist',
    });
    expect(requestFilters({ domain: '  ' }, new Set())).toEqual({ domain: '  ' });
  });

  it('still send a partial IP as client_ip and a partial name as client_name', () => {
    expect(filterParams(requestFilters({ client: '192.168.10' }, new Set()))).toMatchObject({ client_ip: '*192.168.10*' });
    expect(filterParams(requestFilters({ client: 'fe80::1' }, new Set()))).toMatchObject({ client_ip: '*fe80::1*' });
    expect(filterParams(requestFilters({ client: 'tv' }, new Set()))).toMatchObject({ client_name: '*tv*', client_ip: undefined });
  });
});

describe('comparing query log filters', () => {
  it('treats a missing and an empty value as the same', () => {
    expect(sameFilters({}, { domain: '', status: undefined })).toBe(true);
    expect(sameFilters({ domain: '*a*' }, { domain: '*a*' })).toBe(true);
    expect(sameFilters({ domain: '*a*' }, { domain: 'a' })).toBe(false);
    expect(sameFilters({ upstream: 'blocklist' }, {})).toBe(false);
  });
});

describe('query log time range', () => {
  it('sends nothing for recent queries and counts presets back from now', () => {
    expect(resolveRange({ preset: 'recent' }, 1_000_000.7)).toEqual({});
    expect(resolveRange({ preset: '1h' }, 1_000_000.7)).toEqual({ from: 996_400 });
    expect(resolveRange({ preset: '7d' }, 1_000_000)).toEqual({ from: 1_000_000 - 7 * 86_400 });
    expect(resolveRange({ preset: 'custom', from: 5, until: 9 }, 1_000_000)).toEqual({ from: 5, until: 9 });
  });

  it('converts datetime-local values in local time both ways', () => {
    const s = localInputToSeconds('2026-12-06T09:30');
    expect(s).toBe(Math.floor(new Date(2026, 11, 6, 9, 30).getTime() / 1000));
    expect(secondsToLocalInput(s ?? 0)).toBe('2026-12-06T09:30');
    expect(localInputToSeconds('')).toBeUndefined();
    expect(localInputToSeconds('not a date')).toBeUndefined();
  });
});

describe('allow / deny from the query log', () => {
  it('adds where missing, fixes what is off or outside Default, and leaves the rest', () => {
    const entries = {
      a: { enabled: true, comment: 'mine', groups: ['Default', 'kids'] },
      b: { enabled: false, comment: 'off', groups: ['Default'] },
      c: null,
      e: { enabled: true, comment: null, groups: ['kids'] },
    };
    expect(planAddEntry(entries, ['a', 'b', 'c', 'd', 'e', 'f'], ['f'])).toEqual({
      add: ['c', 'd'],
      update: [
        { instance: 'b', comment: 'off', groups: ['Default'] },
        { instance: 'e', comment: null, groups: ['kids', 'Default'] },
      ],
      present: ['a'],
      unreadable: ['f'],
    });
    expect(planAddEntry(undefined, ['a'])).toEqual({ add: ['a'], update: [], present: [], unreadable: [] });
  });
});
