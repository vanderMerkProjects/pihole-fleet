import { describe, expect, it } from 'vitest';
import { parseNetworkDevices, parseNetworkInfo } from '../../src/server/pihole/network.js';

class BadResponse extends Error {}
const fail = (what: string): never => {
  throw new BadResponse(what);
};

// Trimmed from a real pihole/pihole:2026.11.0 answer.
const devicesBody = {
  devices: [
    {
      id: 1,
      hwaddr: '00:00:00:00:00:00',
      interface: 'lo',
      firstSeen: 1796584920,
      lastQuery: 1796585866,
      numQueries: 7,
      macVendor: 'virtual interface',
      ips: [
        { ip: '127.0.0.1', name: 'localhost', lastSeen: 1796585880, nameUpdated: 1796585880 },
        { ip: '::1', name: null, lastSeen: 1796585880, nameUpdated: 0 },
      ],
    },
    { id: 2, hwaddr: '06:f7:2b:10:ae:1c', interface: 'eth0', firstSeen: 1796584920, lastQuery: 0, numQueries: 0, macVendor: '', ips: [] },
  ],
  took: 0.0006,
};

describe('parseNetworkDevices', () => {
  it('reads devices and their addresses', () => {
    expect(parseNetworkDevices(devicesBody, fail)).toEqual([
      {
        id: 1,
        hwaddr: '00:00:00:00:00:00',
        interface: 'lo',
        macVendor: 'virtual interface',
        firstSeen: 1796584920,
        lastQuery: 1796585866,
        numQueries: 7,
        ips: [
          { ip: '127.0.0.1', name: 'localhost', lastSeen: 1796585880 },
          { ip: '::1', name: null, lastSeen: 1796585880 },
        ],
        ipsTruncated: false,
      },
      { id: 2, hwaddr: '06:f7:2b:10:ae:1c', interface: 'eth0', macVendor: '', firstSeen: 1796584920, lastQuery: 0, numQueries: 0, ips: [], ipsTruncated: false },
    ]);
  });

  it('reads an empty list as no devices', () => {
    expect(parseNetworkDevices({ devices: [], took: 0.001 }, fail)).toEqual([]);
  });

  it('treats a missing list as an error, never as no devices', () => {
    for (const body of [{ took: 0.001 }, { devices: null }, { devices: { id: 1 } }, null, 'devices']) {
      expect(() => parseNetworkDevices(body, fail)).toThrow(BadResponse);
    }
  });

  it('rejects a device without a usable id, which could not be deleted', () => {
    for (const id of [undefined, 0, -1, 1.5, '3']) {
      expect(() => parseNetworkDevices({ devices: [{ ...devicesBody.devices[1], id }] }, fail)).toThrow(/without an id/);
    }
  });

  it('tolerates missing fields inside a device', () => {
    expect(parseNetworkDevices({ devices: [{ id: 4, macVendor: null, ips: [{ ip: '10.0.0.4', name: '' }, { name: 'x' }] }] }, fail)).toEqual([
      { id: 4, hwaddr: '', interface: '', macVendor: '', firstSeen: 0, lastQuery: 0, numQueries: 0, ips: [{ ip: '10.0.0.4', name: null, lastSeen: 0 }], ipsTruncated: false },
    ]);
  });

  it('flags and trims a device with more addresses than are kept', () => {
    const [lo, eth] = parseNetworkDevices(devicesBody, fail, 1);
    expect(lo?.ips.map((a) => a.ip)).toEqual(['127.0.0.1']);
    expect(lo?.ipsTruncated).toBe(true);
    expect(eth?.ipsTruncated).toBe(false);
  });

  it('does not flag a device with exactly as many addresses as are kept', () => {
    const [lo] = parseNetworkDevices(devicesBody, fail, 2);
    expect(lo?.ips).toHaveLength(2);
    expect(lo?.ipsTruncated).toBe(false);
  });
});

// Trimmed from a real GET /api/network/gateway?detailed=true.
const eth0 = {
  name: 'eth0',
  index: 2,
  speed: 10000,
  type: 'ether',
  flags: ['up', 'broadcast', 'running', 'multicast', 'lower_up'],
  state: 'up',
  carrier: true,
  address: 'ee:a4:b9:a4:70:98',
  broadcast: 'ff:ff:ff:ff:ff:ff',
  stats: {
    rx_bytes: { value: 970.1083984375, unit: 'k' },
    tx_bytes: { value: 111.52734375, unit: 'k' },
    bits: 64,
    rx_packets: 1199,
    tx_packets: 1012,
    rx_errors: 0,
    tx_errors: 1,
    rx_dropped: 2,
    tx_dropped: 0,
  },
  addresses: [
    {
      index: 2,
      family: 'inet',
      scope: 'universe',
      flags: ['permanent'],
      prefixlen: 16,
      address: '172.19.0.2',
      address_type: 'private',
      local: '172.19.0.2',
      broadcast: '172.19.255.255',
      label: 'eth0',
    },
  ],
};
const infoBody = {
  gateway: [{ family: 'inet', interface: 'eth0', address: '172.19.0.1', local: ['172.19.0.2'] }],
  routes: [{ table: 254, family: 'inet', dst: 'default', gateway: '172.19.0.1', oif: 'eth0' }],
  interfaces: [eth0, { name: 'lo', speed: null, type: 'loopback', flags: ['up', 'loopback'], state: 'unknown' }],
  took: 0.001,
};

describe('parseNetworkInfo', () => {
  it('reads the gateway and interfaces', () => {
    expect(parseNetworkInfo(infoBody, fail)).toEqual({
      gateway: [{ family: 'inet', interface: 'eth0', address: '172.19.0.1', local: ['172.19.0.2'] }],
      interfaces: [
        {
          name: 'eth0',
          state: 'up',
          carrier: true,
          speed: 10000,
          type: 'ether',
          hwaddr: 'ee:a4:b9:a4:70:98',
          flags: ['up', 'broadcast', 'running', 'multicast', 'lower_up'],
          addresses: [
            { family: 'inet', address: '172.19.0.2', local: null, prefixlen: 16, addressType: 'private', scope: 'universe', flags: ['permanent'] },
          ],
          stats: {
            rxBytes: { value: 970.1083984375, unit: 'k' },
            txBytes: { value: 111.52734375, unit: 'k' },
            rxPackets: 1199,
            txPackets: 1012,
            rxErrors: 0,
            txErrors: 1,
            rxDropped: 2,
            txDropped: 0,
          },
        },
        // No addresses, carrier, speed or counters: left empty, not an error.
        {
          name: 'lo',
          state: 'unknown',
          carrier: null,
          speed: null,
          type: 'loopback',
          hwaddr: null,
          flags: ['up', 'loopback'],
          addresses: [],
          stats: null,
        },
      ],
    });
  });

  it("keeps this host's address on a point-to-point link, where address is the peer", () => {
    const tun = { name: 'tun0', addresses: [{ family: 'inet', address: '10.0.0.1', local: '10.0.0.2', prefixlen: 32 }] };
    const info = parseNetworkInfo({ gateway: [], interfaces: [tun] }, fail);
    expect(info.interfaces[0]?.addresses).toMatchObject([{ address: '10.0.0.1', local: '10.0.0.2' }]);
  });

  it('reads no default gateway as an empty list', () => {
    expect(parseNetworkInfo({ ...infoBody, gateway: [] }, fail).gateway).toEqual([]);
  });

  it('treats a missing gateway or interfaces list as an error', () => {
    for (const body of [{ gateway: [] }, { interfaces: [] }, { gateway: null, interfaces: [] }, { gateway: [], interfaces: {} }, null]) {
      expect(() => parseNetworkInfo(body, fail)).toThrow(BadResponse);
    }
  });

  it('rejects an interface without a name', () => {
    expect(() => parseNetworkInfo({ gateway: [], interfaces: [{ state: 'up' }] }, fail)).toThrow(/without a name/);
  });
});
