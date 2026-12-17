import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import * as tar from 'tar';
import { DEFAULT_CONCURRENCY, HTTP_REQUEST_TIMEOUT_MS } from '../constants.js';
import type {
  DiscoveredHost,
  FileMetadata,
  PrepareDownloadResponse,
  SelectableEntry,
} from '../types.js';
import {
  computeFileSha256,
  groupFilesIntoEntries,
  resolveSafeDestination,
} from '../utils/files.js';

export interface FetchManifestOptions {
  pin?: string;
  protocol?: 'http' | 'https';
  timeoutMs?: number;
}

export interface DownloadFileOptions {
  compress?: boolean;
  overwrite?: boolean;
  verifyChecksum?: boolean;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}

export interface DownloadFileResult {
  file: FileMetadata;
  savedPath: string;
  skipped: boolean;
  compressed: boolean;
  sha256: string;
  verified: boolean;
}

export interface DownloadTarResult {
  entry: SelectableEntry;
  destDir: string;
  compressed: boolean;
  fileCount: number;
  totalSize: number;
}

function sendHttpRequest(
  protocol: 'http' | 'https',
  url: URL,
  method: 'GET' | 'POST' | 'HEAD',
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const requestFn = protocol === 'https' ? https.request : http.request;
    const req = requestFn(
      url,
      {
        method,
        headers,
        timeout: timeoutMs,
        // LAN self-signed certificates are expected when --https is enabled (LocalSend v2 style)
        ...(protocol === 'https' ? { rejectUnauthorized: false } : {}),
      },
      (res) => resolve(res),
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

function readResponseBody(res: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('error', reject);
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/**
 * Queries a host's LocalSend v2 `prepare-download` endpoint over HTTP or HTTPS
 * to retrieve its metadata and file manifest.
 */
export async function fetchHostManifest(
  ip: string,
  port: number,
  options: FetchManifestOptions = {},
): Promise<DiscoveredHost> {
  const protocol: 'http' | 'https' = options.protocol ?? 'http';
  const url = new URL(`${protocol}://${ip}:${port}/api/localsend/v2/prepare-download`);
  if (options.pin) {
    url.searchParams.set('pin', options.pin);
  }

  let res: http.IncomingMessage;
  try {
    res = await sendHttpRequest(
      protocol,
      url,
      'POST',
      {},
      options.timeoutMs ?? HTTP_REQUEST_TIMEOUT_MS,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not connect to ${protocol}://${ip}:${port} (${reason})`);
  }

  const bodyText = await readResponseBody(res);
  const statusCode = res.statusCode ?? 0;

  if (statusCode === 401) {
    throw new Error(`Authentication failed for ${ip}:${port}: invalid or missing PIN.`);
  }

  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(`Host ${ip}:${port} returned HTTP ${statusCode} ${res.statusMessage ?? ''}.`);
  }

  const data = JSON.parse(bodyText) as PrepareDownloadResponse;
  if (!data || typeof data.sessionId !== 'string' || !data.files || typeof data.files !== 'object') {
    throw new Error(`Host ${ip}:${port} returned an invalid prepare-download payload.`);
  }

  return {
    ip,
    port,
    protocol,
    serverPrefersCompress: res.headers['x-bv-compress'] === '1',
    serverPrefersTar: res.headers['x-bv-tar'] === '1',
    info: data.info,
    sessionId: data.sessionId,
    files: data.files,
    entries: groupFilesIntoEntries(data.files),
  };
}

/**
 * Queries a host's `HEAD /api/localsend/v2/download` endpoint to fetch the file's SHA-256
 * without transferring any file payload bytes.
 */
export async function fetchRemoteFileSha256(
  host: DiscoveredHost,
  file: FileMetadata,
): Promise<string | null> {
  const url = new URL(`${host.protocol}://${host.ip}:${host.port}/api/localsend/v2/download`);
  url.searchParams.set('sessionId', host.sessionId);
  url.searchParams.set('fileId', file.id);

  try {
    const res = await sendHttpRequest(host.protocol, url, 'HEAD', {}, HTTP_REQUEST_TIMEOUT_MS);
    res.resume();
    if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
      return null;
    }
    const header = res.headers['x-file-sha256'];
    return typeof header === 'string' && header.length > 0 ? header.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Downloads a single file from a host into `destDir`, supporting:
 * - HTTP and self-signed HTTPS
 * - On-the-fly gzip decompression when requested (`compress: true`)
 * - 2-level smart skip: checks size first, then compares local vs remote SHA-256 via HEAD
 * - Atomic `.bvpart` temporary file write + rename only after SHA-256 verification succeeds
 * - Safe path-traversal protection
 */
export async function downloadFile(
  host: DiscoveredHost,
  file: FileMetadata,
  destDir: string,
  optionsOrProgress?:
    | DownloadFileOptions
    | ((receivedBytes: number, totalBytes: number) => void),
): Promise<DownloadFileResult> {
  const options: DownloadFileOptions =
    typeof optionsOrProgress === 'function'
      ? { onProgress: optionsOrProgress }
      : (optionsOrProgress ?? {});

  const safePath = resolveSafeDestination(destDir, file.fileName);

  // 2-level smart skip: only skip if existing file has exact same size AND identical SHA-256
  if (!options.overwrite && fs.existsSync(safePath)) {
    const localStat = fs.statSync(safePath);
    if (localStat.isFile() && localStat.size === file.size) {
      const [localSha256, remoteSha256] = await Promise.all([
        computeFileSha256(safePath),
        fetchRemoteFileSha256(host, file),
      ]);
      if (remoteSha256 && localSha256.toLowerCase() === remoteSha256) {
        return {
          file,
          savedPath: safePath,
          skipped: true,
          compressed: false,
          sha256: localSha256.toLowerCase(),
          verified: true,
        };
      }
    }
  }

  await fs.promises.mkdir(path.dirname(safePath), { recursive: true });
  const partPath = `${safePath}.bvpart`;

  const url = new URL(`${host.protocol}://${host.ip}:${host.port}/api/localsend/v2/download`);
  url.searchParams.set('sessionId', host.sessionId);
  url.searchParams.set('fileId', file.id);

  const wantCompress = Boolean(options.compress || host.serverPrefersCompress);
  const headers: Record<string, string> = wantCompress ? { 'Accept-Encoding': 'gzip' } : {};

  let res: http.IncomingMessage;
  try {
    res = await sendHttpRequest(host.protocol, url, 'GET', headers, 60_000);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Download failed for "${file.fileName}" from ${host.ip}:${host.port} (${reason})`);
  }

  const statusCode = res.statusCode ?? 0;
  if (statusCode < 200 || statusCode >= 300) {
    res.resume();
    throw new Error(
      `Failed to download "${file.fileName}" from ${host.ip}:${host.port} (HTTP ${statusCode}).`,
    );
  }

  const isGzip = String(res.headers['content-encoding'] ?? '').toLowerCase() === 'gzip';
  const expectedSha256Header = res.headers['x-file-sha256'];
  const expectedSha256 =
    typeof expectedSha256Header === 'string' ? expectedSha256Header.toLowerCase() : undefined;

  const originalSizeHeader = res.headers['x-original-size'] ?? res.headers['content-length'];
  const totalBytes = originalSizeHeader ? Number(originalSizeHeader) : file.size;

  const hash = crypto.createHash('sha256');
  const writeStream = fs.createWriteStream(partPath);
  let receivedBytes = 0;

  const sourceStream: Readable = isGzip ? res.pipe(zlib.createGunzip()) : res;

  try {
    await new Promise<void>((resolve, reject) => {
      res.on('error', reject);
      sourceStream.on('error', reject);
      writeStream.on('error', reject);
      writeStream.on('close', resolve);

      sourceStream.on('data', (chunk: Buffer) => {
        hash.update(chunk);
        receivedBytes += chunk.length;
        options.onProgress?.(receivedBytes, totalBytes);
      });

      sourceStream.pipe(writeStream);
    });
  } catch (err) {
    await fs.promises.rm(partPath, { force: true }).catch(() => {});
    throw err;
  }

  const actualSha256 = hash.digest('hex').toLowerCase();
  const shouldVerify = options.verifyChecksum !== false && expectedSha256 !== undefined;

  if (shouldVerify && actualSha256 !== expectedSha256) {
    await fs.promises.rm(partPath, { force: true }).catch(() => {});
    throw new Error(
      `SHA-256 checksum mismatch for "${file.fileName}" (expected ${expectedSha256}, got ${actualSha256}).`,
    );
  }

  // Atomically promote verified .bvpart file to final destination path
  await fs.promises.rename(partPath, safePath);

  return {
    file,
    savedPath: safePath,
    skipped: false,
    compressed: isGzip,
    sha256: actualSha256,
    verified: shouldVerify,
  };
}

/**
 * Downloads an entire served directory in a single streaming tar (or tar.gz) request,
 * extracting directly into `destDir` with zero temporary archive files on disk.
 * Existing files are skipped unless `overwrite: true` is passed.
 */
export async function downloadFolderTar(
  host: DiscoveredHost,
  entry: SelectableEntry,
  destDir: string,
  options: Pick<DownloadFileOptions, 'compress' | 'overwrite' | 'onProgress'> = {},
): Promise<DownloadTarResult> {
  await fs.promises.mkdir(destDir, { recursive: true });

  const url = new URL(`${host.protocol}://${host.ip}:${host.port}/api/localsend/v2/download-tar`);
  url.searchParams.set('sessionId', host.sessionId);

  const wantCompress = Boolean(options.compress || host.serverPrefersCompress);
  const headers: Record<string, string> = wantCompress ? { 'Accept-Encoding': 'gzip' } : {};

  let res: http.IncomingMessage;
  try {
    res = await sendHttpRequest(host.protocol, url, 'GET', headers, 120_000);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Tar download failed for "${entry.name}" from ${host.ip}:${host.port} (${reason})`);
  }

  const statusCode = res.statusCode ?? 0;
  if (statusCode < 200 || statusCode >= 300) {
    res.resume();
    throw new Error(
      `Failed to stream tar archive for "${entry.name}" from ${host.ip}:${host.port} (HTTP ${statusCode}).`,
    );
  }

  const isGzip = String(res.headers['content-encoding'] ?? '').toLowerCase() === 'gzip';
  const totalBytes = entry.totalSize;
  let receivedBytes = 0;

  async function* trackedChunks(): AsyncIterable<Uint8Array> {
    for await (const chunk of res) {
      const buf = chunk as Buffer;
      receivedBytes += buf.length;
      options.onProgress?.(receivedBytes, totalBytes);
      yield buf;
    }
  }

  await tar.x({
    cwd: path.resolve(destDir),
    // keep: true skips existing files instead of overwriting them
    keep: !options.overwrite,
    preservePaths: false,
    input: trackedChunks(),
  });

  return {
    entry,
    destDir: path.resolve(destDir),
    compressed: isGzip,
    fileCount: entry.fileCount,
    totalSize: entry.totalSize,
  };
}

export interface ParallelDownloadTask {
  host: DiscoveredHost;
  file: FileMetadata;
}

export interface ParallelDownloadOptions extends DownloadFileOptions {
  concurrency?: number;
  onFileProgress?: (task: ParallelDownloadTask, receivedBytes: number, totalBytes: number) => void;
  onFileComplete?: (result: DownloadFileResult) => void;
  onFileError?: (task: ParallelDownloadTask, error: Error) => void;
}

/**
 * Downloads multiple files concurrently using a bounded worker pool.
 */
export async function downloadFilesParallel(
  tasks: ParallelDownloadTask[],
  destDir: string,
  options: ParallelDownloadOptions = {},
): Promise<{ succeeded: DownloadFileResult[]; failed: Array<{ task: ParallelDownloadTask; error: Error }> }> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, tasks.length || 1));
  const succeeded: DownloadFileResult[] = [];
  const failed: Array<{ task: ParallelDownloadTask; error: Error }> = [];

  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < tasks.length) {
      const current = tasks[nextIndex];
      nextIndex += 1;
      if (!current) break;

      try {
        const result = await downloadFile(current.host, current.file, destDir, {
          compress: options.compress,
          overwrite: options.overwrite,
          verifyChecksum: options.verifyChecksum,
          onProgress: (received, total) => {
            options.onProgress?.(received, total);
            options.onFileProgress?.(current, received, total);
          },
        });
        succeeded.push(result);
        options.onFileComplete?.(result);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        failed.push({ task: current, error });
        options.onFileError?.(current, error);
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  return { succeeded, failed };
}
