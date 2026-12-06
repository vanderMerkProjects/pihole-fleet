import { describe, expect, it } from 'vitest';
import {
  dhcpRangeProblems,
  duplicateMacs,
  formatList,
  formatRevServer,
  formatStaticLease,
  isCidr,
  isIPv4,
  isIPv6,
  isMac,
  isNetmask,
  isServerAddress,
  isUpstreamSelected,
  joinUpstreams,
  leaseTimeProblem,
  parseList,
  parseRevServer,
  parseStaticLease,
  parseUint,
  pickUpstream,
  readDnsServers,
  revServerProblem,
  splitUpstreams,
  staticLeaseProblem,
  upstreamProblem,
} from '../../src/shared/pihole-forms.js';

const providers = [
  { name: 'Quad9', v4: ['9.9.9.9', '149.112.112.112'], v6: ['2620:fe::fe', '2620:fe::9'] },
  { name: 'Cloudflare', v4: ['1.1.1.1', '1.0.0.1'], v6: [] },
];

describe('addresses', () => {
  it('checks IPv4 addresses', () => {
    expect(isIPv4('192.168.0.1')).toBe(true);
    expect(isIPv4('0.0.0.0')).toBe(true);
    expect(isIPv4('256.1.1.1')).toBe(false);
    expect(isIPv4('01.2.3.4')).toBe(false);
    expect(isIPv4('1.2.3')).toBe(false);
    expect(isIPv4('')).toBe(false);
  });

  it('checks IPv6 addresses', () => {
    expect(isIPv6('::1')).toBe(true);
    expect(isIPv6('2001:db8::1')).toBe(true);
    expect(isIPv6('::ffff:192.168.0.1')).toBe(true);
    expect(isIPv6('2001:db8:::1')).toBe(false);
    expect(isIPv6('192.168.0.1')).toBe(false);
    expect(isIPv6('fe80::1%eth0')).toBe(false);
  });

  it('checks netmasks', () => {
    expect(isNetmask('255.255.255.0')).toBe(true);
    expect(isNetmask('255.255.0.0')).toBe(true);
    expect(isNetmask('0.0.0.0')).toBe(true);
    expect(isNetmask('255.0.255.0')).toBe(false);
    expect(isNetmask('255.255.255.1')).toBe(false);
  });

  it('checks network ranges', () => {
    expect(isCidr('192.168.0.0/24')).toBe(true);
    expect(isCidr('10.0.0.1')).toBe(true);
    expect(isCidr('fd00::/64')).toBe(true);
    expect(isCidr('192.168.0.0/33')).toBe(false);
    expect(isCidr('192.168.0.0/24/1')).toBe(false);
    expect(isCidr('lan/24')).toBe(false);
  });

  it('checks server addresses with an optional port', () => {
    expect(isServerAddress('192.168.0.1')).toBe(true);
    expect(isServerAddress('192.168.0.1#5353')).toBe(true);
    expect(isServerAddress('fd00::1#53')).toBe(true);
    expect(isServerAddress('192.168.0.1#0')).toBe(false);
    expect(isServerAddress('router.lan')).toBe(false);
  });

  it('checks MAC addresses', () => {
    expect(isMac('00:20:e0:3b:13:AF')).toBe(true);
    expect(isMac('00-20-e0-3b-13-af')).toBe(true);
    expect(isMac('00:20:e0:3b:13')).toBe(false);
    expect(isMac('00:20:e0:3b:13:ag')).toBe(false);
  });
});

describe('upstream DNS servers', () => {
  it('reads only well-formed provider suggestions', () => {
    expect(readDnsServers([{ name: 'A', v4: ['1.2.3.4', 5], v6: null }, { v4: [] }, 'x', null])).toEqual([
      { name: 'A', v4: ['1.2.3.4'], v6: [] },
    ]);
    expect(readDnsServers(undefined)).toEqual([]);
  });

  it('matches a provider address with or without the default port', () => {
    expect(isUpstreamSelected(['9.9.9.9#53'], '9.9.9.9')).toBe(true);
    expect(isUpstreamSelected(['9.9.9.9#5353'], '9.9.9.9')).toBe(false);
  });

  it('splits provider addresses from custom servers and joins them back', () => {
    const list = ['9.9.9.9', '127.0.0.1#5335', '2620:fe::9#53', 'docker-resolver'];
    const parts = splitUpstreams(list, providers);
    expect(parts).toEqual({ picked: ['9.9.9.9', '2620:fe::9#53'], custom: ['127.0.0.1#5335', 'docker-resolver'] });
    expect(joinUpstreams({ picked: ['9.9.9.9'], custom: [' 192.168.1.1 ', '', '9.9.9.9'] })).toEqual([
      '9.9.9.9',
      '192.168.1.1',
    ]);
  });

  it('ticks and unticks provider addresses', () => {
    const parts = { picked: ['9.9.9.9#53'], custom: ['127.0.0.1#5335'] };
    expect(joinUpstreams(pickUpstream(parts, '1.1.1.1', true))).toEqual(['9.9.9.9#53', '1.1.1.1', '127.0.0.1#5335']);
    expect(pickUpstream(parts, '9.9.9.9', true)).toBe(parts);
    expect(joinUpstreams(pickUpstream(parts, '9.9.9.9', false))).toEqual(['127.0.0.1#5335']);
  });

  it('unticks a provider address that was typed as a custom server', () => {
    const parts = { picked: [], custom: ['1.1.1.1', '127.0.0.1#5335'] };
    expect(isUpstreamSelected(joinUpstreams(parts), '1.1.1.1')).toBe(true);
    expect(joinUpstreams(pickUpstream(parts, '1.1.1.1', false))).toEqual(['127.0.0.1#5335']);
  });

  it('keeps a custom address that passes through a provider address while typing', () => {
    let parts = splitUpstreams(['9.9.9.9'], providers);
    for (const text of ['1', '1.1.1.1', '1.1.1.12']) parts = { ...parts, custom: text.split('\n') };
    expect(parts.custom).toEqual(['1.1.1.12']);
    expect(joinUpstreams(parts)).toEqual(['9.9.9.9', '1.1.1.12']);
    expect(isUpstreamSelected(joinUpstreams(parts), '1.1.1.1')).toBe(false);
  });

  it('checks custom entries', () => {
    expect(upstreamProblem('127.0.0.1#5335')).toBeNull();
    expect(upstreamProblem('resolver')).toBeNull();
    expect(upstreamProblem('1.1.1.1 8.8.8.8')).toMatch(/spaces/);
    expect(upstreamProblem('1.1.1.1#99999')).toMatch(/port/);
    expect(upstreamProblem('#53')).toMatch(/port|address/);
  });
});

describe('conditional forwarding', () => {
  it('parses and formats reverse servers', () => {
    expect(parseRevServer('true,192.168.0.0/24,192.168.0.1,fritz.box')).toEqual({
      enabled: true,
      network: '192.168.0.0/24',
      server: '192.168.0.1',
      domain: 'fritz.box',
    });
    expect(parseRevServer('false, 10.0.0.0/8 , 10.0.0.1')).toEqual({
      enabled: false,
      network: '10.0.0.0/8',
      server: '10.0.0.1',
      domain: '',
    });
    expect(formatRevServer({ enabled: false, network: '10.0.0.0/8', server: '10.0.0.1', domain: ' ' })).toBe(
      'false,10.0.0.0/8,10.0.0.1'
    );
  });

  it('keeps lines it cannot read exactly as written', () => {
    const lines = ['yes,10.0.0.0/8,10.0.0.1', 'true,192.168.0.0/24,192.168.0.1#5353'];
    const items = parseList(lines, parseRevServer);
    expect(items[0]).toEqual({ raw: 'yes,10.0.0.0/8,10.0.0.1' });
    expect(formatList(items, formatRevServer)).toEqual(lines);
  });

  it('checks reverse servers', () => {
    const ok = { enabled: true, network: '192.168.0.0/24', server: '192.168.0.1#53', domain: 'lan' };
    expect(revServerProblem(ok)).toBeNull();
    expect(revServerProblem({ ...ok, server: '' })).toMatch(/required/);
    expect(revServerProblem({ ...ok, network: '192.168.0.0/40' })).toMatch(/CIDR/);
    expect(revServerProblem({ ...ok, server: 'router' })).toMatch(/IP address/);
  });
});

describe('static DHCP leases', () => {
  it('parses simple entries in any order', () => {
    expect(parseStaticLease('00:20:e0:3b:13:af,192.168.0.123,laptop')).toEqual({
      hwaddr: '00:20:e0:3b:13:af',
      ip: '192.168.0.123',
      hostname: 'laptop',
    });
    expect(parseStaticLease('laptop, 00:20:e0:3b:13:af')).toEqual({ hwaddr: '00:20:e0:3b:13:af', ip: '', hostname: 'laptop' });
    expect(parseStaticLease('00:20:e0:3b:13:af,[2001:db8::1]')).toEqual({
      hwaddr: '00:20:e0:3b:13:af',
      ip: '[2001:db8::1]',
      hostname: '',
    });
  });

  it('treats advanced entries as such', () => {
    for (const line of [
      '00:20:e0:3b:13:af,192.168.0.123,laptop,infinite',
      '00:20:e0:3b:13:af,24h',
      '00:20:e0:3b:13:af,ignore',
      'id:01:02,192.168.0.5',
      '00:20:e0:*:*:*,set:iot',
      '00:20:e0:3b:13:af,,laptop',
      'laptop,desktop',
      '00:20:e0:3b:13:af,3600',
    ]) {
      expect(parseStaticLease(line), line).toBeNull();
    }
  });

  it('round-trips a mixed list', () => {
    const lines = ['00:20:e0:3b:13:af,192.168.0.123,laptop', '00:20:e0:3b:13:ae,192.168.0.124,desk,24h'];
    expect(formatList(parseList(lines, parseStaticLease), formatStaticLease)).toEqual(lines);
    expect(formatStaticLease({ hwaddr: ' aa:bb:cc:dd:ee:ff ', ip: '', hostname: 'tv' })).toBe('aa:bb:cc:dd:ee:ff,tv');
  });

  it('checks entries and finds duplicate MAC addresses', () => {
    expect(staticLeaseProblem({ hwaddr: '', ip: '192.168.0.5', hostname: '' })).toMatch(/MAC address or a host name/);
    expect(staticLeaseProblem({ hwaddr: 'aa:bb', ip: '', hostname: '' })).toMatch(/not a MAC/);
    expect(staticLeaseProblem({ hwaddr: 'aa:bb:cc:dd:ee:ff', ip: '2001:db8::1', hostname: '' })).toMatch(/brackets/);
    expect(staticLeaseProblem({ hwaddr: '', ip: '', hostname: '-bad' })).toMatch(/host name/);
    expect(staticLeaseProblem({ hwaddr: 'aa:bb:cc:dd:ee:ff', ip: '[2001:db8::1]', hostname: 'nas_1.lan' })).toBeNull();
    expect(
      duplicateMacs([
        { hwaddr: 'AA:BB:CC:DD:EE:FF', ip: '', hostname: '' },
        { hwaddr: 'aa-bb-cc-dd-ee-ff', ip: '', hostname: 'x' },
        { hwaddr: '', ip: '', hostname: 'y' },
      ])
    ).toEqual(['aa:bb:cc:dd:ee:ff']);
  });
});

describe('DHCP server', () => {
  it('checks lease times', () => {
    for (const ok of ['', '3600', '45m', '1h', '2D', '1w', 'infinite']) expect(leaseTimeProblem(ok), ok).toBeNull();
    for (const bad of ['1.5h', 'forever', '1 h', '-1']) expect(leaseTimeProblem(bad), bad).not.toBeNull();
  });

  it('checks the address range', () => {
    const range = { active: true, start: '192.168.0.10', end: '192.168.0.250', router: '192.168.0.1', netmask: '' };
    expect(dhcpRangeProblems(range)).toEqual([]);
    expect(dhcpRangeProblems({ ...range, start: '192.168.0.251' })).toEqual(['The range starts after it ends']);
    expect(dhcpRangeProblems({ ...range, end: '' })).toEqual(['The DHCP server needs the start and end of the address range']);
    expect(dhcpRangeProblems({ ...range, active: false, start: '', end: '' })).toEqual([]);
    expect(dhcpRangeProblems({ ...range, router: 'x', netmask: '255.0.255.0' })).toHaveLength(2);
  });
});

describe('numbers', () => {
  it('reads whole numbers of at least 0', () => {
    expect(parseUint(' 1000 ')).toBe(1000);
    expect(parseUint('0')).toBe(0);
    expect(parseUint('-1')).toBeNull();
    expect(parseUint('1.5')).toBeNull();
    expect(parseUint('')).toBeNull();
    expect(parseUint('99999999999999999999')).toBeNull();
  });
});
