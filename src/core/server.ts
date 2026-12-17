import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PORT, MAX_PORT_ATTEMPTS, PROTOCOL_VERSION } from '../constants.js';
import type {
  DeviceInfo,
  PrepareDownloadResponse,
  ScanResult,
  ServeOptions,
} from '../types.js';
import { scanPath } from '../utils/files.js';
import { MulticastResponder } from './discovery.js';

export interface ShareServerHandle {
  port: number;
  sessionId: string;
  info: DeviceInfo;
  scan: ScanResult;
  close: () => Promise<void>;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function drainRequestBody(req: http.IncomingMessage, maxBytes = 65536): Promise<void> {
  return new Promise((resolve) => {
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBytes) {
        req.resume();
      }
    });
    req.on('end', () => resolve());
    req.on('error', () => resolve());
  });
}

function listenOnPort(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
}

function normalizeClientIp(remoteAddress: string | undefined): string {
  if (!remoteAddress) return 'unknown';
  return remoteAddress.startsWith('::ffff:') ? remoteAddress.slice(7) : remoteAddress;
}

/**
 * Starts an HTTP server implementing LocalSend v2's Reverse File Transfer (Download API)
 * along with UDP Multicast discovery.
 */
export async function startShareServer(options: ServeOptions): Promise<ShareServerHandle> {
  const scan = scanPath(options.targetPath);
  const fingerprint = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const requestedPort = options.port ?? DEFAULT_PORT;
  const strictPort = options.strictPort ?? false;

  const info: DeviceInfo = {
    alias: options.alias?.trim() || os.hostname(),
    version: PROTOCOL_VERSION,
    deviceModel: os.platform(),
    deviceType: 'desktop',
    fingerprint,
    port: requestedPort,
    protocol: 'http',
    download: true,
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `http://localhost:${info.port}`);
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/api/localsend/v2/info') {
        sendJson(res, 200, info);
        return;
      }

      if (method === 'POST' && pathname === '/api/localsend/v2/register') {
        await drainRequestBody(req);
        sendJson(res, 200, info);
        return;
      }

      if (method === 'POST' && pathname === '/api/localsend/v2/prepare-download') {
        await drainRequestBody(req);

        if (options.pin) {
          const providedPin = url.searchParams.get('pin');
          if (providedPin !== options.pin) {
            sendJson(res, 401, { message: 'Invalid or missing PIN.' });
            return;
          }
        }

        const payload: PrepareDownloadResponse = {
          sessionId,
          info,
          files: scan.files,
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === 'GET' && pathname === '/api/localsend/v2/download') {
        const reqSessionId = url.searchParams.get('sessionId');
        const reqFileId = url.searchParams.get('fileId');

        if (!reqSessionId || !reqFileId) {
          sendJson(res, 400, { message: 'Missing required query parameters: sessionId and fileId.' });
          return;
        }

        if (reqSessionId !== sessionId) {
          sendJson(res, 403, { message: 'Invalid sessionId.' });
          return;
        }

        const indexed = scan.fileMap.get(reqFileId);
        if (!indexed) {
          sendJson(res, 404, { message: `File not found: ${reqFileId}` });
          return;
        }

        const downloadBaseName = path.basename(indexed.metadata.fileName);
        const encodedFileName = encodeURIComponent(downloadBaseName);

        res.writeHead(200, {
          'Content-Type': indexed.metadata.fileType || 'application/octet-stream',
          'Content-Length': indexed.metadata.size,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodedFileName}`,
        });

        const stream = fs.createReadStream(indexed.absolutePath);
        stream.on('error', () => {
          if (!res.headersSent) {
            sendJson(res, 500, { message: 'Failed to read file.' });
          } else {
            res.destroy();
          }
        });

        res.on('finish', () => {
          options.onDownload?.({
            clientIp: normalizeClientIp(req.socket.remoteAddress),
            fileName: indexed.metadata.fileName,
            size: indexed.metadata.size,
          });
        });

        stream.pipe(res);
        return;
      }

      sendJson(res, 404, { message: 'Not found.' });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { message: 'Internal server error.' });
      }
    }
  });

  // Bind TCP port (strict if explicitly requested, otherwise auto-increment for multi-session support)
  let boundPort = requestedPort;
  const maxAttempts = strictPort ? 1 : MAX_PORT_ATTEMPTS;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidatePort = requestedPort + attempt;
    if (candidatePort > 65535) {
      throw new Error('No available port found within valid TCP range (1-65535).');
    }
    try {
      await listenOnPort(server, candidatePort);
      boundPort = candidatePort;
      info.port = boundPort;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EADDRINUSE' && !strictPort && attempt < maxAttempts - 1) {
        continue;
      }
      if (code === 'EADDRINUSE') {
        throw new Error(`Port ${candidatePort} is already in use.`);
      }
      throw err;
    }
  }

  let responder: MulticastResponder | null = null;
  if (options.enableDiscovery !== false) {
    responder = new MulticastResponder({
      info,
      multicastPort: options.multicastPort ?? DEFAULT_PORT,
    });
    try {
      await responder.start();
    } catch {
      // If UDP multicast is unavailable (e.g. strict firewall), keep HTTP server running
      responder = null;
    }
  }

  const close = async (): Promise<void> => {
    if (responder) {
      await responder.close();
      responder = null;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };

  return {
    port: boundPort,
    sessionId,
    info,
    scan,
    close,
  };
}
