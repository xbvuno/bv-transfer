export const APP_NAME = 'bv-transfer';
export const APP_VERSION = '1.1.0';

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
export const DEFAULT_CONCURRENCY = 4;
export const MAX_PORT_ATTEMPTS = 50;
export const HTTP_REQUEST_TIMEOUT_MS = 5000;
