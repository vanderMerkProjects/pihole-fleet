import { describe, expect, it } from 'vitest';
import {
  buildMatrix,
  buildSettingsRows,
  domainKey,
  flattenDetailedConfig,
  globMatch,
  isSecretPath,
  mergeDeep,
  namesToIds,
  nestPath,
  normalizeDomain,
  parseCnameRecord,
  parseHostRecord,
  REDACTED,
} from '../../src/server/fleet/diff.js';
import type { DomainEntry, PiDomain } from '../../src/shared/types.js';

const d = (over: Partial<DomainEntry>): DomainEntry => ({
  domain: 'ads.example.com',
  type: 'deny',
  kind: 'exact',
  comment: null,
  groups: ['Default'],
  enabled: true,
  ...over,
});

describe('groups', () => {
  it('normalizes group ids to sorted names per instance', () => {
    const raw: PiDomain = { id: 1, domain: 'x.com', type: 'allow', kind: 'exact', comment: '', groups: [3, 0], enabled: true };
    const names = new Map([
      [0, 'Default'],
      [3, 'kids'],
    ]);
    expect(normalizeDomain(raw, names)).toEqual({
      domain: 'x.com',
      type: 'allow',
      kind: 'exact',
      comment: null,
      groups: ['Default', 'kids'],
      enabled: true,
    });
  });

  it('maps names back to ids and reports missing groups', () => {
    const groups = [
      { id: 0, name: 'Default', comment: null, enabled: true },
      { id: 7, name: 'iot', comment: null, enabled: true },
    ];
    expect(namesToIds(['iot', 'Default', 'kids'], groups)).toEqual({ ids: [7, 0], missing: ['kids'] });
  });
});

describe('buildMatrix', () => {
  it('classifies rows as same, missing or differs', () => {
    const m = buildMatrix(
      ['a', 'b'],
      {
        a: [d({}), d({ domain: 'only-a.com' }), d({ domain: 'diff.com', comment: 'x' })],
        b: [d({}), d({ domain: 'diff.com', comment: 'y' })],
      },
      {},
      domainKey,
      ['enabled', 'comment', 'groups']
    );
    const byKey = Object.fromEntries(m.rows.map((r) => [r.key, r]));
    expect(byKey['deny/exact/ads.example.com']?.status).toBe('same');
    expect(byKey['deny/exact/only-a.com']?.status).toBe('missing');
    expect(byKey['deny/exact/only-a.com']?.entries.b).toBeNull();
    expect(byKey['deny/exact/diff.com']?.status).toBe('differs');
    expect(byKey['deny/exact/diff.com']?.differingFields).toEqual(['comment']);
  });

  it('ignores unreadable instances when deciding status', () => {
    const m = buildMatrix(['a', 'b'], { a: [d({})] }, { b: 'down' }, domainKey, ['comment']);
    expect(m.rows[0]?.status).toBe('same');
    expect(m.errors).toEqual({ b: 'down' });
  });

  it('treats the same domain with a different type as separate rows', () => {
    const m = buildMatrix(['a'], { a: [d({ type: 'allow' }), d({ type: 'deny' })] }, {}, domainKey, []);
    expect(m.rows).toHaveLength(2);
  });
});

describe('dns records', () => {
  it('parses host records', () => {
    expect(parseHostRecord('192.168.1.10  NAS.lan nas')).toEqual({ key: 'nas.lan nas', value: '192.168.1.10', raw: '192.168.1.10  NAS.lan nas' });
  });
  it('parses cname records', () => {
    expect(parseCnameRecord('files.lan,nas.lan,300')).toEqual({ key: 'files.lan', value: 'nas.lan,300', raw: 'files.lan,nas.lan,300' });
  });
});

describe('settings', () => {
  const detailed = (value: unknown, flags: Record<string, boolean> = {}) => ({
    value,
    type: typeof value,
    description: 'desc',
    flags: { restart_dnsmasq: false, session_reset: false, env_var: false, ...flags },
  });

  it('flattens detailed config into dotted paths with flags', () => {
    const flat = flattenDetailedConfig({
      dns: { upstreams: detailed(['1.1.1.1'], { restart_dnsmasq: true }), reply: { host: { force4: detailed(false) } } },
      webserver: { api: { pwhash: detailed('abc') } },
    });
    expect([...flat.keys()]).toEqual(['dns.upstreams', 'dns.reply.host.force4', 'webserver.api.pwhash']);
    expect(flat.get('dns.upstreams')?.restartsDns).toBe(true);
  });

  it('builds rows: diffs, redacts secrets, marks ignored and env-locked', () => {
    const a = flattenDetailedConfig({
      dns: { upstreams: detailed(['1.1.1.1']), interface: detailed('eth0') },
      webserver: { api: { app_pwhash: detailed('hash-a'), totp_secret: detailed('') } },
      misc: { privacylevel: detailed(0, { env_var: true }) },
    });
    const b = flattenDetailedConfig({
      dns: { upstreams: detailed(['9.9.9.9']), interface: detailed('eth1') },
      webserver: { api: { app_pwhash: detailed('hash-b'), totp_secret: detailed('') } },
      misc: { privacylevel: detailed(0) },
    });
    const rows = buildSettingsRows(['a', 'b'], { a, b }, ['dns.interface']);
    const row = (p: string) => rows.find((r) => r.path === p);
    expect(row('dns.upstreams')?.differs).toBe(true);
    expect(row('dns.interface')?.ignored).toBe(true);
    expect(row('webserver.api.app_pwhash')?.secret).toBe(true);
    expect(row('webserver.api.app_pwhash')?.values).toEqual({ a: REDACTED, b: REDACTED });
    expect(JSON.stringify(rows)).not.toContain('hash-a');
    expect(row('webserver.api.totp_secret')?.values).toEqual({ a: '', b: '' });
    expect(row('misc.privacylevel')?.envLocked).toEqual(['a']);
  });

  it('keeps enum values, defaults and allowed-value hints, but not a secret default', () => {
    const flat = flattenDetailedConfig({
      dns: {
        blocking: {
          mode: {
            ...detailed('NULL'),
            type: 'enum (string)',
            default: 'NULL',
            allowed: [{ item: 'NULL', description: 'null reply' }, { item: 'NX' }, { bogus: true }],
          },
        },
        cache: { size: { ...detailed(10000), type: 'unsigned integer', default: 10000, allowed: 'A positive integer value' } },
      },
      debug: { all: { ...detailed(false), type: 'boolean', allowed: null } },
      webserver: {
        api: {
          password: { ...detailed('********'), type: 'password (write-only string)', default: '' },
          app_key: { ...detailed('abc'), type: 'password (write-only string)', default: 'key-default-x' },
        },
      },
    });
    expect(flat.get('dns.blocking.mode')?.options).toEqual([{ value: 'NULL', description: 'null reply' }, { value: 'NX' }]);
    expect(flat.get('dns.cache.size')).toMatchObject({ default: 10000, allowed: 'A positive integer value' });
    expect(flat.get('debug.all')?.allowed).toBeUndefined();
    const rows = buildSettingsRows(['a'], { a: flat }, []);
    const row = (p: string) => rows.find((r) => r.path === p);
    expect(row('dns.blocking.mode')).toMatchObject({ default: 'NULL', options: [{ value: 'NULL' }, { value: 'NX' }] });
    // A write-only password type is a secret even when its name doesn't say so.
    expect(row('webserver.api.app_key')?.secret).toBe(true);
    expect(row('webserver.api.app_key')?.values).toEqual({ a: REDACTED });
    expect(row('webserver.api.app_key')).not.toHaveProperty('default');
    expect(JSON.stringify(rows)).not.toContain('key-default-x');
  });

  it('detects secret paths', () => {
    expect(isSecretPath('webserver.api.pwhash')).toBe(true);
    expect(isSecretPath('webserver.api.totp_secret')).toBe(true);
    expect(isSecretPath('webserver.api.password')).toBe(true);
    expect(isSecretPath('dns.upstreams')).toBe(false);
    expect(isSecretPath('webserver.tls.cert')).toBe(false);
  });

  it('matches glob ignore patterns', () => {
    expect(globMatch('dns.reply.host.*', 'dns.reply.host.force4')).toBe(true);
    expect(globMatch('dns.reply.host.*', 'dns.replyXhost.force4')).toBe(false);
    expect(globMatch('files.*', 'files.database')).toBe(true);
    expect(globMatch('*.port', 'webserver.port')).toBe(true);
    expect(globMatch('dns.?nterface', 'dns.interface')).toBe(true);
    expect(globMatch('a*a*a*a*b', 'a'.repeat(5000))).toBe(false);
  });

  it('nests and merges paths for PATCH bodies', () => {
    const patch = mergeDeep(nestPath('dns.upstreams', ['1.1.1.1']), nestPath('dns.dnssec', true));
    expect(patch).toEqual({ dns: { upstreams: ['1.1.1.1'], dnssec: true } });
  });

  it('compares secrets only as set or not set, since their hashes are salted', () => {
    const inst = (pwhash: unknown, totp: unknown, app?: unknown) =>
      flattenDetailedConfig({
        dns: { upstreams: detailed(['1.1.1.1']) },
        webserver: {
          api: {
            pwhash: detailed(pwhash),
            totp_secret: detailed(totp),
            ...(app === undefined ? {} : { app_pwhash: detailed(app) }),
          },
        },
      });
    // Same password, different salt; one TOTP secret empty and one null; one
    // instance that doesn't have app_pwhash at all.
    const a = inst('$BALLOON-SHA256$salt-a$hash-a', '', '');
    const b = inst('$BALLOON-SHA256$salt-b$hash-b', null);
    const rows = buildSettingsRows(['a', 'b'], { a, b }, []);
    const row = (p: string) => rows.find((r) => r.path === p);
    expect(row('webserver.api.pwhash')).toMatchObject({ differs: false, values: { a: REDACTED, b: REDACTED } });
    expect(row('webserver.api.totp_secret')).toMatchObject({ differs: false, values: { a: '', b: '' } });
    expect(row('webserver.api.app_pwhash')).toMatchObject({ differs: false, values: { a: '', b: undefined } });
    // The page's "N setting(s) differ" count.
    expect(rows.filter((r) => r.differs && !r.ignored)).toHaveLength(0);
    expect(JSON.stringify(rows)).not.toContain('hash-a');
    expect(JSON.stringify(rows)).not.toContain('salt-b');

    // A password set on one instance but not on another does differ, and so
    // does a secret one instance has and another lacks.
    const c = inst('', '', 'app-hash-c');
    const set = buildSettingsRows(['a', 'c'], { a, c }, []);
    const setRow = (p: string) => set.find((r) => r.path === p);
    expect(setRow('webserver.api.pwhash')).toMatchObject({ differs: true, values: { a: REDACTED, c: '' } });
    expect(setRow('webserver.api.app_pwhash')).toMatchObject({ differs: true, values: { a: '', c: REDACTED } });
    const missing = buildSettingsRows(['b', 'c'], { b, c }, []);
    expect(missing.find((r) => r.path === 'webserver.api.app_pwhash')).toMatchObject({
      differs: true,
      values: { b: undefined, c: REDACTED },
    });
    expect(JSON.stringify([set, missing])).not.toContain('app-hash-c');
  });

  it('leaves an unreadable instance out of the secret comparison', () => {
    const a = flattenDetailedConfig({ webserver: { api: { pwhash: detailed('hash-a') } } });
    const rows = buildSettingsRows(['a', 'down'], { a }, []);
    expect(rows.find((r) => r.path === 'webserver.api.pwhash')).toMatchObject({
      differs: false,
      values: { a: REDACTED },
    });
  });
});

describe('dns record grouping', () => {
  it('groups dual-stack lines under one name', async () => {
    const { groupRecords } = await import('../../src/server/routes/dns.js');
    const rows = groupRecords([parseHostRecord('fd00::5 nas.lan'), parseHostRecord('10.0.0.5 nas.lan'), parseHostRecord('10.0.0.6 tv.lan')]);
    expect(rows).toEqual([
      { key: 'nas.lan', value: '10.0.0.5 / fd00::5', raw: '10.0.0.5 nas.lan\nfd00::5 nas.lan' },
      { key: 'tv.lan', value: '10.0.0.6', raw: '10.0.0.6 tv.lan' },
    ]);
  });
});

describe('input helpers', () => {
  it('strips ANSI escapes and carriage returns from gravity output', async () => {
    const { stripAnsi } = await import('../../src/server/pihole/gravity.js');
    const esc = String.fromCharCode(27);
    expect(stripAnsi(`${esc}[1;32m  [✓] Done${esc}[0m\r`)).toBe('  [✓] Done');
  });

  it('validates hostnames label by label', async () => {
    const { validHostname } = await import('../../src/server/routes/dns.js');
    expect(validHostname('nas.lan')).toBe(true);
    expect(validHostname('nas.lan.')).toBe(true);
    expect(validHostname('_srv.example')).toBe(true);
    expect(validHostname('-bad.lan')).toBe(false);
    expect(validHostname('a..b')).toBe(false);
    expect(validHostname('x'.repeat(64))).toBe(false);
    expect(validHostname('not an ip')).toBe(false);
  });

  it('refuses prototype keys when nesting setting paths', () => {
    expect(() => nestPath('__proto__.polluted', true)).toThrow();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('dns record merge', () => {
  it('replaces a CNAME in place without a duplicate alias, keeping other records', async () => {
    const { mergeRecords } = await import('../../src/server/routes/dns.js');
    const current = ['a.lan,old.lan', 'b.lan,x.lan', 'c.lan,y.lan'].map(parseCnameRecord);
    const { next, added, replaced } = mergeRecords(current, [parseCnameRecord('b.lan,new.lan,300')], (r) => r.replace(/\s+/g, ''));
    expect(next).toEqual(['a.lan,old.lan', 'b.lan,new.lan,300', 'c.lan,y.lan']);
    expect(next.filter((l) => l.startsWith('b.lan,'))).toHaveLength(1);
    expect({ added, replaced }).toEqual({ added: 1, replaced: 1 });
  });

  it('keeps every wanted line for a dual-stack host and appends new names', async () => {
    const { mergeRecords } = await import('../../src/server/routes/dns.js');
    const norm = (r: string) => r.trim().replace(/\s+/g, ' ');
    const current = ['10.0.0.5 nas.lan', 'fd00::9 nas.lan', '10.0.0.7 tv.lan'].map(parseHostRecord);
    const { next } = mergeRecords(
      current,
      ['10.0.0.5 nas.lan', 'fd00::5 nas.lan', '10.0.0.8 pi.lan'].map(parseHostRecord),
      norm
    );
    expect(next).toEqual(['10.0.0.5 nas.lan', 'fd00::5 nas.lan', '10.0.0.7 tv.lan', '10.0.0.8 pi.lan']);
  });
});
