import crypto from 'node:crypto';
import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import {
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_PORT,
  MULTICAST_GROUP,
  PROTOCOL_VERSION,
} from '../constants.js';
import type { DeviceInfo, DiscoveredPeer, MulticastAnnouncement } from '../types.js';
import {
  getLocalIPv4Addresses,
  getLocalSubnetBroadcasts,
  getLocalSubnetPrefixes24,
} from '../utils/network.js';

/**
 * Validates and parses a raw UDP packet into a LocalSend v2 MulticastAnnouncement.
 */
export function parseAnnouncement(raw: Buffer | string): MulticastAnnouncement | null {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return null;

    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.alias !== 'string' ||
      typeof obj.version !== 'string' ||
      typeof obj.fingerprint !== 'string' ||
      typeof obj.port !== 'number' ||
      !Number.isInteger(obj.port) ||
      obj.port < 0 ||
      obj.port > 65535 ||
      (obj.protocol !== 'http' && obj.protocol !== 'https')
    ) {
      return null;
    }

    return {
      alias: obj.alias,
      version: obj.version,
      deviceModel: typeof obj.deviceModel === 'string' ? obj.deviceModel : 'unknown',
      deviceType:
        obj.deviceType === 'mobile' ||
        obj.deviceType === 'desktop' ||
        obj.deviceType === 'web' ||
        obj.deviceType === 'headless' ||
        obj.deviceType === 'server'
          ? obj.deviceType
          : 'desktop',
      fingerprint: obj.fingerprint,
      port: obj.port,
      protocol: obj.protocol,
      download: Boolean(obj.download),
      announce: typeof obj.announce === 'boolean' ? obj.announce : undefined,
    };
  } catch {
    return null;
  }
}

function joinMulticastSafe(socket: dgram.Socket, group: string): void {
  try {
    socket.addMembership(group);
  } catch {
    // Fallback: try joining per local interface
  }

  for (const iface of getLocalIPv4Addresses()) {
    try {
      socket.addMembership(group, iface);
    } catch {
      // Ignore duplicate membership or unsupported interface errors
    }
  }

  try {
    socket.setMulticastLoopback(true);
    socket.setMulticastTTL(128);
    socket.setBroadcast(true);
  } catch {
    // Best effort on restricted environments
  }
}

export interface MulticastResponderOptions {
  info: DeviceInfo;
  multicastGroup?: string;
  multicastPort?: number;
}

/**
 * Listens for LAN discovery probes over UDP Multicast and UDP Broadcast, replying with DeviceInfo.
 * Uses reuseAddr: true so multiple bv-transfer terminal sessions on the same host can coexist.
 */
export class MulticastResponder {
  private readonly info: DeviceInfo;
  private readonly multicastGroup: string;
  private readonly multicastPort: number;
  private socket: dgram.Socket | null = null;
  private closed = false;

  constructor(options: MulticastResponderOptions) {
    this.info = options.info;
    this.multicastGroup = options.multicastGroup ?? MULTICAST_GROUP;
    this.multicastPort = options.multicastPort ?? DEFAULT_PORT;
  }

  async start(): Promise<void> {
    if (this.socket) return;

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;

    socket.on('message', (msg, rinfo) => {
      const packet = parseAnnouncement(msg);
      if (!packet) return;
      if (packet.fingerprint === this.info.fingerprint) return;

      if (packet.announce) {
        this.sendReply(rinfo.address, rinfo.port);
      }
    });

    socket.on('error', () => {
      // Keep server alive even if multicast encounters a transient socket error
    });

    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(this.multicastPort, () => {
        socket.removeListener('error', reject);
        joinMulticastSafe(socket, this.multicastGroup);
        this.announce();
        resolve();
      });
    });
  }

  announce(): void {
    if (!this.socket || this.closed) return;
    const payload = Buffer.from(
      JSON.stringify({ ...this.info, announce: false } satisfies MulticastAnnouncement),
    );
    this.socket.send(payload, this.multicastPort, this.multicastGroup, () => {});
  }

  private sendReply(targetIp: string, targetPort: number): void {
    if (!this.socket || this.closed) return;
    const payload = Buffer.from(
      JSON.stringify({ ...this.info, announce: false } satisfies MulticastAnnouncement),
    );

    // Unicast reply directly to the requester (works even when multicast routing is restricted)
    if (targetPort > 0) {
      this.socket.send(payload, targetPort, targetIp, () => {});
    }
    // Also broadcast to multicast group for standard LocalSend compatibility
    this.socket.send(payload, this.multicastPort, this.multicastGroup, () => {});
  }

  async close(): Promise<void> {
    if (!this.socket || this.closed) return;
    this.closed = true;
    const socket = this.socket;
    this.socket = null;
    await new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

function probeHostInfo(
  ip: string,
  port: number,
  protocol: 'https' | 'http',
  timeoutMs: number,
): Promise<DiscoveredPeer | null> {
  return new Promise((resolve) => {
    const requestFn = protocol === 'https' ? https.request : http.request;
    const req = requestFn(
      {
        hostname: ip,
        port,
        path: '/api/localsend/v2/info',
        method: 'GET',
        timeout: timeoutMs,
        ...(protocol === 'https' ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        if ((res.statusCode ?? 0) !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', () => resolve(null));
        res.on('end', () => {
          const parsed = parseAnnouncement(Buffer.concat(chunks));
          if (!parsed || !parsed.download) {
            resolve(null);
            return;
          }
          resolve({
            ip,
            port: parsed.port || port,
            info: {
              alias: parsed.alias,
              version: parsed.version,
              deviceModel: parsed.deviceModel,
              deviceType: parsed.deviceType,
              fingerprint: parsed.fingerprint,
              port: parsed.port || port,
              protocol,
              download: parsed.download,
            },
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

/**
 * Layer 3 fallback: fast parallel `/24` HTTPS/HTTP probe on the local LAN subnet
 * for routers that drop both UDP Multicast and UDP Broadcast between Wi-Fi and Ethernet.
 */
async function scanSubnetHosts(
  port: number,
  probeTimeoutMs = 350,
  concurrency = 64,
): Promise<DiscoveredPeer[]> {
  const prefixes = getLocalSubnetPrefixes24().slice(0, 2);
  if (prefixes.length === 0) return [];

  const targets: string[] = [];
  for (const prefix of prefixes) {
    for (let octet = 1; octet <= 254; octet++) {
      targets.push(`${prefix}.${octet}`);
    }
  }

  const found: DiscoveredPeer[] = [];
  let nextIdx = 0;

  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      while (nextIdx < targets.length) {
        const ip = targets[nextIdx];
        nextIdx += 1;
        if (!ip) break;

        const httpsPeer = await probeHostInfo(ip, port, 'https', probeTimeoutMs);
        if (httpsPeer) {
          found.push(httpsPeer);
          continue;
        }
        const httpPeer = await probeHostInfo(ip, port, 'http', probeTimeoutMs);
        if (httpPeer) {
          found.push(httpPeer);
        }
      }
    }),
  );

  return found;
}

export interface DiscoverHostsOptions {
  timeoutMs?: number;
  multicastGroup?: string;
  multicastPort?: number;
  /** Enable fast /24 HTTPS/HTTP subnet fallback if UDP discovery finds 0 hosts (default: true). */
  enableSubnetFallback?: boolean;
}

/**
 * Discovers active bv-transfer / LocalSend Download API hosts on the local network using 3 layers:
 * 1. Per-interface UDP Multicast (224.0.0.167)
 * 2. UDP Subnet Broadcast (e.g. 192.168.1.255 + 255.255.255.255)
 * 3. Fast parallel `/24` HTTPS/HTTP subnet probe fallback if UDP finds 0 hosts
 */
export async function discoverHosts(
  options: DiscoverHostsOptions = {},
): Promise<DiscoveredPeer[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const multicastGroup = options.multicastGroup ?? MULTICAST_GROUP;
  const multicastPort = options.multicastPort ?? DEFAULT_PORT;
  const enableSubnetFallback = options.enableSubnetFallback ?? true;
  const clientFingerprint = crypto.randomUUID();

  const peers = new Map<string, DiscoveredPeer>();
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  socket.on('message', (msg, rinfo) => {
    const packet = parseAnnouncement(msg);
    if (!packet) return;
    if (packet.fingerprint === clientFingerprint) return;
    if (!packet.download || packet.port <= 0) return;

    const ip = rinfo.address;
    const key = `${ip}:${packet.port}`;
    if (!peers.has(key)) {
      peers.set(key, {
        ip,
        port: packet.port,
        info: {
          alias: packet.alias,
          version: packet.version,
          deviceModel: packet.deviceModel,
          deviceType: packet.deviceType,
          fingerprint: packet.fingerprint,
          port: packet.port,
          protocol: packet.protocol,
          download: packet.download,
        },
      });
    }
  });

  socket.on('error', () => {
    // Ignore transient UDP errors during discovery
  });

  // Bind to an ephemeral port so unicast replies always reach this client cleanly
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, () => {
      socket.removeListener('error', reject);
      try {
        socket.setMulticastLoopback(true);
        socket.setMulticastTTL(128);
        socket.setBroadcast(true);
      } catch {
        // Best effort
      }
      resolve();
    });
  });

  const probePayload = Buffer.from(
    JSON.stringify({
      alias: 'bv-transfer-client',
      version: PROTOCOL_VERSION,
      deviceModel: os.platform(),
      deviceType: 'headless',
      fingerprint: clientFingerprint,
      port: 0,
      protocol: 'http',
      download: false,
      announce: true,
    } satisfies MulticastAnnouncement),
  );

  const localIps = getLocalIPv4Addresses();
  const broadcasts = getLocalSubnetBroadcasts();

  const sendProbe = () => {
    // Layer 1: Send multicast on every local IPv4 interface (prevents WSL/VPN/virtual adapter hijacking)
    if (localIps.length > 0) {
      for (const localIp of localIps) {
        try {
          socket.setMulticastInterface(localIp);
          socket.send(probePayload, multicastPort, multicastGroup, () => {});
        } catch {
          // Ignore interfaces that don't support multicast
        }
      }
    } else {
      socket.send(probePayload, multicastPort, multicastGroup, () => {});
    }

    // Layer 2: UDP Subnet Broadcast (works on routers that block 224.0.0.167 between Wi-Fi and Ethernet)
    for (const bcast of broadcasts) {
      socket.send(probePayload, multicastPort, bcast, () => {});
    }
    socket.send(probePayload, multicastPort, '255.255.255.255', () => {});

    // Loopback probe for same-machine sessions
    socket.send(probePayload, multicastPort, '127.0.0.1', () => {});
  };

  sendProbe();
  const retryTimer =
    timeoutMs > 400
      ? setTimeout(() => {
          sendProbe();
        }, 300)
      : null;

  await new Promise<void>((resolve) => {
    setTimeout(resolve, timeoutMs);
  });

  if (retryTimer) clearTimeout(retryTimer);

  await new Promise<void>((resolve) => {
    try {
      socket.close(() => resolve());
    } catch {
      resolve();
    }
  });

  // Layer 3: If UDP returned 0 hosts, fall back to fast parallel /24 HTTPS/HTTP probe
  if (peers.size === 0 && enableSubnetFallback) {
    const subnetPeers = await scanSubnetHosts(multicastPort);
    for (const peer of subnetPeers) {
      const key = `${peer.ip}:${peer.port}`;
      if (!peers.has(key)) {
        peers.set(key, peer);
      }
    }
  }

  return Array.from(peers.values()).sort((a, b) =>
    `${a.ip}:${a.port}`.localeCompare(`${b.ip}:${b.port}`),
  );
}
