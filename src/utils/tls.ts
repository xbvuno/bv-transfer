import crypto from 'node:crypto';
import { generate } from 'selfsigned';

export interface TlsCertificateBundle {
  key: string;
  cert: string;
  /** SHA-256 hex fingerprint (uppercase, no colons) */
  fingerprint: string;
}

/**
 * Generates an ephemeral self-signed X.509 TLS certificate in memory for LAN HTTPS transfers.
 */
export async function generateSelfSignedCert(commonName = 'bv-transfer'): Promise<TlsCertificateBundle> {
  const pems = await generate([{ name: 'commonName', value: commonName }], {
    keySize: 2048,
    algorithm: 'sha256',
  });

  const x509 = new crypto.X509Certificate(pems.cert);
  const fingerprint = x509.fingerprint256.replace(/:/g, '').toUpperCase();

  return {
    key: pems.private,
    cert: pems.cert,
    fingerprint,
  };
}
