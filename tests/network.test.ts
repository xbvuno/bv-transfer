import type os from 'node:os';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT } from '../src/constants.js';
import {
  formatBytes,
  getLocalIPv4Addresses,
  getLocalSubnetBroadcasts,
  getLocalSubnetPrefixes24,
  parseHostAddress,
} from '../src/utils/network.js';

describe('parseHostAddress', () => {
  it('defaults port to 6686 when only an IPv4 address is provided', () => {
    expect(parseHostAddress('192.168.1.10')).toEqual({
      host: '192.168.1.10',
      port: DEFAULT_PORT,
    });
  });

  it('parses explicit IPv4:port addresses', () => {
    expect(parseHostAddress('192.168.1.10:7000')).toEqual({
      host: '192.168.1.10',
      port: 7000,
    });
  });

  it('supports hostnames, whitespace trimming, and optional http:// prefix', () => {
    expect(parseHostAddress('  my-laptop.local  ')).toEqual({
      host: 'my-laptop.local',
      port: 6686,
    });
    expect(parseHostAddress('http://127.0.0.1:6687/')).toEqual({
      host: '127.0.0.1',
      port: 6687,
    });
  });

  it('respects a custom defaultPort argument', () => {
    expect(parseHostAddress('10.0.0.5', 9999)).toEqual({
      host: '10.0.0.5',
      port: 9999,
    });
  });

  it('throws on empty, malformed, or out-of-range inputs', () => {
    expect(() => parseHostAddress('')).toThrow();
    expect(() => parseHostAddress('   ')).toThrow();
    expect(() => parseHostAddress(':6686')).toThrow();
    expect(() => parseHostAddress('192.168.1.1:abc')).toThrow();
    expect(() => parseHostAddress('192.168.1.1:0')).toThrow();
    expect(() => parseHostAddress('192.168.1.1:65536')).toThrow();
    expect(() => parseHostAddress('192.168.1.1:-1')).toThrow();
    expect(() => parseHostAddress('192.168.1.1:6686:9999')).toThrow();
  });
});

describe('formatBytes', () => {
  it('formats zero, bytes, KB, MB, and GB cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(2.5 * 1024 * 1024)).toBe('2.5 MB');
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe('3.0 GB');
  });

  it('handles negative or non-finite values safely', () => {
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });
});

describe('getLocalIPv4Addresses', () => {
  it('filters out internal/IPv6 addresses and prioritizes private LAN subnets', () => {
    const mockInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      lo: [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
      eth0: [
        {
          address: 'fe80::1',
          netmask: 'ffff:ffff:ffff:ffff::',
          family: 'IPv6',
          mac: 'aa:bb:cc:dd:ee:ff',
          internal: false,
          cidr: 'fe80::1/64',
          scopeid: 0,
        },
        {
          address: '172.20.0.5',
          netmask: '255.255.0.0',
          family: 'IPv4',
          mac: 'aa:bb:cc:dd:ee:ff',
          internal: false,
          cidr: '172.20.0.5/16',
        },
      ],
      vpn0: [
        {
          address: '10.8.0.2',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: 'aa:bb:cc:dd:ee:01',
          internal: false,
          cidr: '10.8.0.2/24',
        },
      ],
      wlan0: [
        {
          address: '192.168.1.42',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: 'aa:bb:cc:dd:ee:02',
          internal: false,
          cidr: '192.168.1.42/24',
        },
      ],
      pub0: [
        {
          address: '203.0.113.10',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: 'aa:bb:cc:dd:ee:03',
          internal: false,
          cidr: '203.0.113.10/24',
        },
      ],
    };

    expect(getLocalIPv4Addresses(mockInterfaces)).toEqual([
      '192.168.1.42',
      '10.8.0.2',
      '172.20.0.5',
      '203.0.113.10',
    ]);

    expect(getLocalSubnetBroadcasts(mockInterfaces)).toContain('192.168.1.255');
    expect(getLocalSubnetBroadcasts(mockInterfaces)).toContain('10.8.0.255');
    expect(getLocalSubnetBroadcasts(mockInterfaces)).toContain('172.20.255.255');

    expect(getLocalSubnetPrefixes24(mockInterfaces)).toEqual([
      '192.168.1',
      '10.8.0',
      '172.20.0',
      '203.0.113',
    ]);
  });
});
