import { describe, expect, it } from 'vitest';
import { filterParams } from '../../src/server/fleet/queries.js';
import { requestFilters, sameFilters } from '../../src/web/queryFilters.js';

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
