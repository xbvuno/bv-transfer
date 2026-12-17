import crypto from 'node:crypto';
import dgram from 'node:dgram';
import os from 'node:os';
import {
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_PORT,
  MULTICAST_GROUP,
  PROTOCOL_VERSION,
} from '../constants.js';
import type { DeviceInfo, DiscoveredPeer, MulticastAnnouncement } from '../types.js';
import { getLocalIPv4Addresses } from '../utils/network.js';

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
 * Listens for LAN discovery probes over UDP Multicast and replies with this server's DeviceInfo.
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

export interface DiscoverHostsOptions {
  timeoutMs?: number;
  multicastGroup?: string;
  multicastPort?: number;
}

/**
 * Discovers active bv-transfer / LocalSend Download API hosts on the local network.
 */
export async function discoverHosts(
  options: DiscoverHostsOptions = {},
): Promise<DiscoveredPeer[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const multicastGroup = options.multicastGroup ?? MULTICAST_GROUP;
  const multicastPort = options.multicastPort ?? DEFAULT_PORT;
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

  const sendProbe = () => {
    socket.send(probePayload, multicastPort, multicastGroup, () => {});
    // Also probe loopback so local sessions on Windows/CI without multicast routing respond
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

  return Array.from(peers.values()).sort((a, b) =>
    `${a.ip}:${a.port}`.localeCompare(`${b.ip}:${b.port}`),
  );
}
