import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import * as tar from 'tar';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_PORT,
  MAX_PORT_ATTEMPTS,
  PROTOCOL_VERSION,
  STREAM_HIGH_WATER_MARK,
} from '../constants.js';
import type {
  DeviceInfo,
  FolderDigestResponse,
  PrepareDownloadResponse,
  ScanResult,
  ServeOptions,
} from '../types.js';
import {
  createCompressStream,
  negotiateCompression,
  shouldCompressFile,
} from '../utils/compression.js';
import { computeCanonicalFolderDigest, computeFileSha256, scanPath } from '../utils/files.js';
import { generateSelfSignedCert } from '../utils/tls.js';
import { MulticastResponder } from './discovery.js';

export interface ShareServerHandle {
  port: number;
  protocol: 'http' | 'https';
  sessionId: string;
  info: DeviceInfo;
  scan: ScanResult;
  close: () => Promise<void>;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBytes) {
        req.resume();
        reject(new Error('Request body too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON request body.'));
      }
    });
    req.on('error', reject);
  });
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

function listenOnPort(server: http.Server | https.Server, port: number): Promise<void> {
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
 * Starts an HTTP/HTTPS server implementing LocalSend v2's Reverse File Transfer (Download API)
 * with optional self-signed TLS, on-the-fly gzip streaming, SHA-256 integrity headers,
 * and UDP Multicast discovery.
 */
export async function startShareServer(options: ServeOptions): Promise<ShareServerHandle> {
  const scan = scanPath(options.targetPath);
  const alias = options.alias?.trim() || os.hostname();
  const useHttps = options.https ?? false;
  const preferCompress = options.compress ?? false;
  const preferTar = options.tar ?? false;
  const sessionId = crypto.randomUUID();
  const requestedPort = options.port ?? DEFAULT_PORT;
  const strictPort = options.strictPort ?? false;

  const tlsBundle = useHttps ? await generateSelfSignedCert(alias) : null;
  const fingerprint = tlsBundle ? tlsBundle.fingerprint : crypto.randomUUID();
  const protocol: 'http' | 'https' = useHttps ? 'https' : 'http';

  const info: DeviceInfo = {
    alias,
    version: PROTOCOL_VERSION,
    deviceModel: os.platform(),
    deviceType: 'desktop',
    fingerprint,
    port: requestedPort,
    protocol,
    download: true,
  };

  // Lazy SHA-256 cache per fileId so startup stays instantaneous even for large directories
  const sha256Cache = new Map<string, string>();
  let cachedFolderDigest: FolderDigestResponse | null = null;

  const getOrComputeHashes = async (fileIds: string[]): Promise<Record<string, string>> => {
    const result: Record<string, string> = {};
    const toCompute: string[] = [];

    for (const fileId of fileIds) {
      if (!scan.fileMap.has(fileId)) continue;
      const cached = sha256Cache.get(fileId);
      if (cached) {
        result[fileId] = cached;
      } else {
        toCompute.push(fileId);
      }
    }

    if (toCompute.length > 0) {
      let nextIdx = 0;
      const workers = Math.min(DEFAULT_CONCURRENCY, toCompute.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (nextIdx < toCompute.length) {
            const id = toCompute[nextIdx];
            nextIdx += 1;
            if (!id) break;
            const indexed = scan.fileMap.get(id);
            if (!indexed) continue;
            const digest = await computeFileSha256(indexed.absolutePath);
            sha256Cache.set(id, digest);
            result[id] = digest;
          }
        }),
      );
    }

    return result;
  };

  const requestHandler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `${protocol}://localhost:${info.port}`);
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
          emptyDirs: scan.emptyDirs,
        };
        const extraHeaders: Record<string, string> = {};
        if (preferCompress) {
          extraHeaders['X-BV-Compress'] = '1';
        }
        if (preferTar && scan.isDirectory) {
          extraHeaders['X-BV-Tar'] = '1';
        }
        sendJson(res, 200, payload, extraHeaders);
        return;
      }

      if (method === 'POST' && pathname === '/api/localsend/v2/hashes') {
        let body: Record<string, unknown>;
        try {
          body = (await readJsonBody(req)) as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { message: 'Invalid JSON body.' });
          return;
        }

        const reqSessionId =
          typeof body.sessionId === 'string' ? body.sessionId : url.searchParams.get('sessionId');
        if (!reqSessionId) {
          sendJson(res, 400, { message: 'Missing required parameter: sessionId.' });
          return;
        }
        if (reqSessionId !== sessionId) {
          sendJson(res, 403, { message: 'Invalid sessionId.' });
          return;
        }

        const fileIds = Array.isArray(body.fileIds)
          ? body.fileIds.filter((id): id is string => typeof id === 'string')
          : Array.from(scan.fileMap.keys());

        const hashes = await getOrComputeHashes(fileIds);
        sendJson(res, 200, { hashes });
        return;
      }

      if (method === 'POST' && pathname === '/api/localsend/v2/folder-digest') {
        let body: Record<string, unknown>;
        try {
          body = (await readJsonBody(req)) as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { message: 'Invalid JSON body.' });
          return;
        }

        const reqSessionId =
          typeof body.sessionId === 'string' ? body.sessionId : url.searchParams.get('sessionId');
        if (!reqSessionId) {
          sendJson(res, 400, { message: 'Missing required parameter: sessionId.' });
          return;
        }
        if (reqSessionId !== sessionId) {
          sendJson(res, 403, { message: 'Invalid sessionId.' });
          return;
        }
        if (!scan.isDirectory) {
          sendJson(res, 400, { message: 'Folder digest is only available when serving a directory.' });
          return;
        }

        if (!cachedFolderDigest) {
          const allFileIds = Array.from(scan.fileMap.keys());
          const hashes = await getOrComputeHashes(allFileIds);
          const canonicalEntries = allFileIds.map((id) => {
            const meta = scan.fileMap.get(id)!.metadata;
            return {
              fileName: meta.fileName,
              size: meta.size,
              sha256: hashes[id] ?? '',
            };
          });
          const digest = computeCanonicalFolderDigest(canonicalEntries, scan.emptyDirs);
          cachedFolderDigest = {
            folderName: `${scan.rootName}/`,
            digest,
            fileCount: scan.fileCount,
            emptyDirCount: scan.emptyDirs.length,
            hashes,
            emptyDirs: scan.emptyDirs,
          };
        }

        sendJson(res, 200, cachedFolderDigest);
        return;
      }

      if (method === 'GET' && pathname === '/api/localsend/v2/download-tar') {
        const reqSessionId = url.searchParams.get('sessionId');
        if (!reqSessionId) {
          sendJson(res, 400, { message: 'Missing required query parameter: sessionId.' });
          return;
        }
        if (reqSessionId !== sessionId) {
          sendJson(res, 403, { message: 'Invalid sessionId.' });
          return;
        }
        if (!scan.isDirectory) {
          sendJson(res, 400, { message: 'Tar streaming is only available when serving a directory.' });
          return;
        }

        const codec = negotiateCompression(
          typeof req.headers['accept-encoding'] === 'string'
            ? req.headers['accept-encoding']
            : undefined,
        );
        const willCompress = codec !== null;
        const archiveExt = codec === 'zstd' ? '.tar.zst' : codec === 'gzip' ? '.tar.gz' : '.tar';
        const archiveName = `${scan.rootName}${archiveExt}`;
        const encodedArchiveName = encodeURIComponent(archiveName);

        const headers: http.OutgoingHttpHeaders = {
          'Content-Type':
            codec === 'zstd'
              ? 'application/zstd'
              : codec === 'gzip'
                ? 'application/gzip'
                : 'application/x-tar',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodedArchiveName}`,
          'X-Original-Size': String(scan.totalSize),
        };
        if (codec) {
          headers['Content-Encoding'] = codec;
        }

        res.writeHead(200, headers);

        const webTarStream = tar.c(
          {
            cwd: path.dirname(scan.rootPath),
            portable: true,
            gzip: false,
          },
          [scan.rootName],
        );

        const nodeTarStream = Readable.fromWeb(webTarStream as unknown as NodeWebReadableStream);
        nodeTarStream.on('error', () => {
          if (!res.headersSent) {
            sendJson(res, 500, { message: 'Failed to stream tar archive.' });
          } else {
            res.destroy();
          }
        });

        const clientIp = normalizeClientIp(req.socket.remoteAddress);
        const transferId = crypto.randomUUID();
        const totalBytes = scan.totalSize;
        let sentBytes = 0;
        let lastProgressTime = 0;

        options.onDownloadProgress?.({
          transferId,
          clientIp,
          fileName: `${scan.rootName}/ (tar)`,
          sentBytes: 0,
          totalBytes,
          percent: 0,
          compressed: willCompress,
          codec: codec ?? undefined,
          done: false,
        });

        nodeTarStream.on('data', (chunk: Buffer) => {
          sentBytes += chunk.length;
          const now = Date.now();
          if (now - lastProgressTime >= 120) {
            lastProgressTime = now;
            const percent =
              totalBytes > 0 ? Math.min(99, Math.round((sentBytes / totalBytes) * 100)) : 0;
            options.onDownloadProgress?.({
              transferId,
              clientIp,
              fileName: `${scan.rootName}/ (tar)`,
              sentBytes,
              totalBytes,
              percent,
              compressed: willCompress,
              codec: codec ?? undefined,
              done: false,
            });
          }
        });

        res.on('finish', () => {
          options.onDownloadProgress?.({
            transferId,
            clientIp,
            fileName: `${scan.rootName}/ (tar)`,
            sentBytes: totalBytes,
            totalBytes,
            percent: 100,
            compressed: willCompress,
            codec: codec ?? undefined,
            done: true,
          });
          options.onDownload?.({
            clientIp,
            fileName: `${scan.rootName}/ (tar)`,
            size: scan.totalSize,
            compressed: willCompress,
            codec: codec ?? undefined,
          });
        });

        if (codec) {
          const compressor = createCompressStream(codec);
          compressor.on('error', () => res.destroy());
          nodeTarStream.pipe(compressor).pipe(res);
        } else {
          nodeTarStream.pipe(res);
        }
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname === '/api/localsend/v2/download') {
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

        let sha256 = sha256Cache.get(reqFileId);
        if (!sha256) {
          sha256 = await computeFileSha256(indexed.absolutePath);
          sha256Cache.set(reqFileId, sha256);
        }

        const downloadBaseName = path.basename(indexed.metadata.fileName);
        const encodedFileName = encodeURIComponent(downloadBaseName);

        // HEAD returns metadata + X-File-SHA256 without transferring file bytes
        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': indexed.metadata.fileType || 'application/octet-stream',
            'Content-Length': indexed.metadata.size,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodedFileName}`,
            'X-File-SHA256': sha256,
            'X-Original-Size': String(indexed.metadata.size),
          });
          res.end();
          return;
        }

        const negotiatedCodec = negotiateCompression(
          typeof req.headers['accept-encoding'] === 'string'
            ? req.headers['accept-encoding']
            : undefined,
        );
        const codec =
          negotiatedCodec &&
          shouldCompressFile(
            indexed.metadata.fileName,
            indexed.metadata.fileType,
            indexed.metadata.size,
          )
            ? negotiatedCodec
            : null;
        const willCompress = codec !== null;

        const headers: http.OutgoingHttpHeaders = {
          'Content-Type': indexed.metadata.fileType || 'application/octet-stream',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodedFileName}`,
          'X-File-SHA256': sha256,
          'X-Original-Size': String(indexed.metadata.size),
        };

        if (codec) {
          headers['Content-Encoding'] = codec;
        } else {
          headers['Content-Length'] = indexed.metadata.size;
        }

        res.writeHead(200, headers);

        const clientIp = normalizeClientIp(req.socket.remoteAddress);
        const transferId = crypto.randomUUID();
        const totalBytes = indexed.metadata.size;
        let sentBytes = 0;
        let lastProgressTime = 0;

        options.onDownloadProgress?.({
          transferId,
          clientIp,
          fileName: indexed.metadata.fileName,
          sentBytes: 0,
          totalBytes,
          percent: 0,
          compressed: willCompress,
          codec: codec ?? undefined,
          done: false,
        });

        const fileStream = fs.createReadStream(indexed.absolutePath, {
          highWaterMark: STREAM_HIGH_WATER_MARK,
        });
        fileStream.on('data', (chunk: Buffer | string) => {
          sentBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
          const now = Date.now();
          if (now - lastProgressTime >= 120) {
            lastProgressTime = now;
            const percent =
              totalBytes > 0 ? Math.min(99, Math.round((sentBytes / totalBytes) * 100)) : 100;
            options.onDownloadProgress?.({
              transferId,
              clientIp,
              fileName: indexed.metadata.fileName,
              sentBytes,
              totalBytes,
              percent,
              compressed: willCompress,
              codec: codec ?? undefined,
              done: false,
            });
          }
        });
        fileStream.on('error', () => {
          if (!res.headersSent) {
            sendJson(res, 500, { message: 'Failed to read file.' });
          } else {
            res.destroy();
          }
        });

        res.on('finish', () => {
          options.onDownloadProgress?.({
            transferId,
            clientIp,
            fileName: indexed.metadata.fileName,
            sentBytes: totalBytes,
            totalBytes,
            percent: 100,
            compressed: willCompress,
            codec: codec ?? undefined,
            done: true,
          });
          options.onDownload?.({
            clientIp,
            fileName: indexed.metadata.fileName,
            size: indexed.metadata.size,
            compressed: willCompress,
            codec: codec ?? undefined,
          });
        });

        if (codec) {
          const compressor = createCompressStream(codec);
          compressor.on('error', () => res.destroy());
          fileStream.pipe(compressor).pipe(res);
        } else {
          fileStream.pipe(res);
        }
        return;
      }

      sendJson(res, 404, { message: 'Not found.' });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { message: 'Internal server error.' });
      }
    }
  };

  const server: http.Server | https.Server = tlsBundle
    ? https.createServer({ key: tlsBundle.key, cert: tlsBundle.cert }, requestHandler)
    : http.createServer(requestHandler);

  // Optimize LAN throughput: disable Nagle's algorithm and keep connections warm for parallel workers
  server.keepAliveTimeout = 15_000;
  server.headersTimeout = 20_000;
  server.on('connection', (socket) => {
    socket.setNoDelay(true);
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
    protocol,
    sessionId,
    info,
    scan,
    close,
  };
}
