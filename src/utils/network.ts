import os from 'node:os';
import { DEFAULT_PORT } from '../constants.js';

export interface ParsedHostAddress {
  host: string;
  port: number;
}

function getPrivateIPv4Priority(address: string): number {
  if (address.startsWith('192.168.')) return 0;
  if (address.startsWith('10.')) return 1;
  const parts = address.split('.').map(Number);
  if (parts[0] === 172 && parts[1] !== undefined && parts[1] >= 16 && parts[1] <= 31) {
    return 2;
  }
  return 3;
}

/**
 * Returns non-internal local IPv4 addresses sorted with private LAN subnets first.
 */
export function getLocalIPv4Addresses(
  networkInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] {
  const candidates: string[] = [];

  for (const entries of Object.values(networkInterfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        if (!candidates.includes(info.address)) {
          candidates.push(info.address);
        }
      }
    }
  }

  return candidates.sort((a, b) => {
    const diff = getPrivateIPv4Priority(a) - getPrivateIPv4Priority(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (
    (((parts[0] ?? 0) << 24) |
      ((parts[1] ?? 0) << 16) |
      ((parts[2] ?? 0) << 8) |
      (parts[3] ?? 0)) >>>
    0
  );
}

function intToIpv4(num: number): string {
  return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join('.');
}

/**
 * Returns directed UDP broadcast addresses (e.g. "192.168.1.255") for all non-internal IPv4 interfaces.
 */
export function getLocalSubnetBroadcasts(
  networkInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] {
  const broadcasts: string[] = [];

  for (const entries of Object.values(networkInterfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address && info.netmask) {
        const ipInt = ipv4ToInt(info.address);
        const maskInt = ipv4ToInt(info.netmask);
        const broadcast = intToIpv4((ipInt | (~maskInt >>> 0)) >>> 0);
        if (!broadcasts.includes(broadcast)) {
          broadcasts.push(broadcast);
        }
      }
    }
  }

  return broadcasts;
}

/**
 * Returns unique `/24` IPv4 prefixes (e.g. "192.168.1") sorted with private LAN subnets first.
 */
export function getLocalSubnetPrefixes24(
  networkInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] {
  const addresses = getLocalIPv4Addresses(networkInterfaces);
  const prefixes: string[] = [];

  for (const ip of addresses) {
    const parts = ip.split('.');
    if (parts.length === 4) {
      const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
      if (!prefixes.includes(prefix)) {
        prefixes.push(prefix);
      }
    }
  }

  return prefixes;
}

/**
 * Parses an address in the form `host` or `host:port`.
 * Defaults the port to `DEFAULT_PORT` (6686) when omitted.
 */
export function parseHostAddress(
  input: string,
  defaultPort: number = DEFAULT_PORT,
): ParsedHostAddress {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Host address cannot be empty.');
  }

  // Strip optional http:// prefix for user convenience
  const withoutScheme = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const colonParts = withoutScheme.split(':');

  if (colonParts.length > 2) {
    throw new Error(`Invalid host address "${input}". Expected format: <ip> or <ip>:<port>.`);
  }

  const host = (colonParts[0] ?? '').trim();
  if (!host) {
    throw new Error(`Missing host in address "${input}".`);
  }

  if (colonParts.length === 1) {
    return { host, port: defaultPort };
  }

  const portStr = (colonParts[1] ?? '').trim();
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`Invalid port "${portStr}" in address "${input}".`);
  }

  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port ${port} is out of range (1-65535).`);
  }

  return { host, port };
}

/**
 * Formats a byte count into a human-readable string (e.g. "2.4 MB").
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes === 0) return '0 B';

  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  const formatted = exponent === 0 ? String(Math.round(value)) : value.toFixed(value >= 100 ? 0 : 1);

  return `${formatted} ${units[exponent]}`;
}
