import os from 'node:os';

export const APP_NAME = 'bv-transfer';
export const APP_VERSION = '1.5.0';

/**
 * Default TCP (HTTP) and UDP (Multicast) port.
 * 6686 = ASCII 'B' (66) + 'V' (86).
 */
export const DEFAULT_PORT = 6686;

/**
 * LocalSend v2 multicast group address (224.0.0.0/24 local scope).
 */
export const MULTICAST_GROUP = '224.0.0.167';

export const PROTOCOL_VERSION = '2.0';
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 1500;

/**
 * Default parallel download concurrency: matches available hardware CPU threads.
 */
export const DEFAULT_CONCURRENCY = Math.max(
  1,
  typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
);

export const MAX_CONCURRENCY = Math.max(128, DEFAULT_CONCURRENCY);
export const MAX_PORT_ATTEMPTS = 50;
export const HTTP_REQUEST_TIMEOUT_MS = 5000;
/** 256 KB streaming I/O buffer for high-throughput LAN transfers */
export const STREAM_HIGH_WATER_MARK = 256 * 1024;
