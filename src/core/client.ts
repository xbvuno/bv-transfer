import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Readable } from 'node:stream';
import * as tar from 'tar';
import {
  DEFAULT_CONCURRENCY,
  HTTP_REQUEST_TIMEOUT_MS,
  MAX_CONCURRENCY,
  STREAM_HIGH_WATER_MARK,
} from '../constants.js';
import type {
  CompressionCodec,
  DiscoveredHost,
  FileMetadata,
  FolderDigestResponse,
  PrepareDownloadResponse,
  SelectableEntry,
} from '../types.js';
import { createDecompressStream } from '../utils/compression.js';
import {
  computeCanonicalFolderDigest,
  computeFileSha256,
  groupFilesIntoEntries,
  resolveSafeDestination,
} from '../utils/files.js';

// Shared Keep-Alive agents reuse TCP/TLS sockets across parallel workers (huge speedup on LAN)
const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 10_000,
  maxSockets: MAX_CONCURRENCY,
});

const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10_000,
  maxSockets: MAX_CONCURRENCY,
  // LAN self-signed certificates are expected when --https is enabled (LocalSend v2 style)
  rejectUnauthorized: false,
});

export interface FetchManifestOptions {
  pin?: string;
  /** Explicit protocol, or omit to auto-detect (tries HTTPS first, falls back to HTTP). */
  protocol?: 'http' | 'https';
  timeoutMs?: number;
}

export interface DownloadFileOptions {
  compress?: boolean;
  overwrite?: boolean;
  verifyChecksum?: boolean;
  preFetchedSha256?: string;
  maxRetries?: number;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}

export interface DownloadFileResult {
  file: FileMetadata;
  savedPath: string;
  skipped: boolean;
  compressed: boolean;
  codec?: CompressionCodec;
  sha256: string;
  verified: boolean;
}

export interface DownloadTarResult {
  entry: SelectableEntry;
  destDir: string;
  compressed: boolean;
  codec?: CompressionCodec;
  fileCount: number;
  totalSize: number;
}

export interface FolderVerificationResult {
  authentic: boolean;
  folderName: string;
  localDigest: string;
  remoteDigest: string;
  fileCount: number;
  emptyDirCount: number;
  missingFiles: string[];
  mismatchedFiles: string[];
  missingDirs: string[];
  leftoverPartFiles: string[];
}

function sendHttpRequest(
  protocol: 'http' | 'https',
  url: URL,
  method: 'GET' | 'POST' | 'HEAD',
  headers: Record<string, string>,
  timeoutMs: number,
  body?: string,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const requestFn = protocol === 'https' ? https.request : http.request;
    const reqHeaders: Record<string, string> = { ...headers };
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
      reqHeaders['Content-Length'] = String(Buffer.byteLength(body));
    }

    const req = requestFn(
      url,
      {
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        agent: protocol === 'https' ? sharedHttpsAgent : sharedHttpAgent,
      },
      (res) => resolve(res),
    );
    req.setNoDelay(true);

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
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

async function fetchHostManifestWithProtocol(
  ip: string,
  port: number,
  protocol: 'http' | 'https',
  options: FetchManifestOptions,
): Promise<DiscoveredHost> {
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
    const authErr = new Error(`Authentication failed for ${ip}:${port}: invalid or missing PIN.`);
    authErr.name = 'AuthError';
    throw authErr;
  }

  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(`Host ${ip}:${port} returned HTTP ${statusCode} ${res.statusMessage ?? ''}.`);
  }

  const data = JSON.parse(bodyText) as PrepareDownloadResponse;
  if (!data || typeof data.sessionId !== 'string' || !data.files || typeof data.files !== 'object') {
    throw new Error(`Host ${ip}:${port} returned an invalid prepare-download payload.`);
  }

  const emptyDirs = Array.isArray(data.emptyDirs) ? data.emptyDirs : [];

  return {
    ip,
    port,
    protocol,
    info: data.info,
    sessionId: data.sessionId,
    files: data.files,
    emptyDirs,
    entries: groupFilesIntoEntries(data.files, emptyDirs),
  };
}

/**
 * Queries a host's LocalSend v2 `prepare-download` endpoint over HTTPS or HTTP
 * to retrieve its metadata, file manifest, and empty directories.
 * When `options.protocol` is omitted, tries HTTPS first and automatically falls back to HTTP.
 */
export async function fetchHostManifest(
  ip: string,
  port: number,
  options: FetchManifestOptions = {},
): Promise<DiscoveredHost> {
  if (options.protocol) {
    return fetchHostManifestWithProtocol(ip, port, options.protocol, options);
  }

  try {
    return await fetchHostManifestWithProtocol(ip, port, 'https', options);
  } catch (httpsErr) {
    // Do not fall back to plain HTTP if the server rejected our PIN over HTTPS
    if (httpsErr instanceof Error && httpsErr.name === 'AuthError') {
      throw httpsErr;
    }
    try {
      return await fetchHostManifestWithProtocol(ip, port, 'http', options);
    } catch {
      throw httpsErr;
    }
  }
}

/**
 * Queries a host's `HEAD /api/localsend/v2/download` endpoint to fetch a single file's SHA-256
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
 * Fetches SHA-256 hashes for multiple files in a single batch request (`POST /api/localsend/v2/hashes`).
 * Returns an empty map if the server does not support batch hashing (backward compatible).
 */
export async function fetchRemoteHashesBatch(
  host: DiscoveredHost,
  fileIds: string[],
): Promise<Record<string, string>> {
  if (fileIds.length === 0) return {};

  const url = new URL(`${host.protocol}://${host.ip}:${host.port}/api/localsend/v2/hashes`);
  try {
    const res = await sendHttpRequest(
      host.protocol,
      url,
      'POST',
      {},
      60_000,
      JSON.stringify({ sessionId: host.sessionId, fileIds }),
    );
    const bodyText = await readResponseBody(res);
    if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
      return {};
    }
    const parsed = JSON.parse(bodyText) as { hashes?: Record<string, string> };
    return parsed.hashes && typeof parsed.hashes === 'object' ? parsed.hashes : {};
  } catch {
    return {};
  }
}

/**
 * Fetches the server's canonical folder tree digest (`POST /api/localsend/v2/folder-digest`).
 */
export async function fetchRemoteFolderDigest(host: DiscoveredHost): Promise<FolderDigestResponse> {
  const url = new URL(`${host.protocol}://${host.ip}:${host.port}/api/localsend/v2/folder-digest`);
  let res: http.IncomingMessage;
  try {
    res = await sendHttpRequest(
      host.protocol,
      url,
      'POST',
      {},
      120_000,
      JSON.stringify({ sessionId: host.sessionId }),
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not fetch folder digest from ${host.ip}:${host.port} (${reason})`);
  }

  const bodyText = await readResponseBody(res);
  const statusCode = res.statusCode ?? 0;
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(`Folder digest request failed on ${host.ip}:${host.port} (HTTP ${statusCode}).`);
  }

  return JSON.parse(bodyText) as FolderDigestResponse;
}

async function performSingleDownloadAttempt(
  host: DiscoveredHost,
  file: FileMetadata,
  safePath: string,
  options: DownloadFileOptions,
): Promise<DownloadFileResult> {
  await fs.promises.mkdir(path.dirname(safePath), { recursive: true });
  const partPath = `${safePath}.bvpart`;

  const url = new URL(`${host.protocol}://${host.ip}:${host.port}/api/localsend/v2/download`);
  url.searchParams.set('sessionId', host.sessionId);
  url.searchParams.set('fileId', file.id);

  const wantCompress = Boolean(options.compress);
  const headers: Record<string, string> = wantCompress
    ? { 'Accept-Encoding': 'zstd, gzip' }
    : {};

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

  const { codec, stream: decompressStream } = createDecompressStream(
    typeof res.headers['content-encoding'] === 'string'
      ? res.headers['content-encoding']
      : undefined,
  );
  const expectedSha256Header = res.headers['x-file-sha256'];
  const expectedSha256 =
    typeof expectedSha256Header === 'string'
      ? expectedSha256Header.toLowerCase()
      : options.preFetchedSha256?.toLowerCase();

  const originalSizeHeader = res.headers['x-original-size'] ?? res.headers['content-length'];
  const totalBytes = originalSizeHeader ? Number(originalSizeHeader) : file.size;

  const hash = crypto.createHash('sha256');
  const writeStream = fs.createWriteStream(partPath, {
    highWaterMark: STREAM_HIGH_WATER_MARK,
  });
  let receivedBytes = 0;

  const sourceStream: Readable = decompressStream ? res.pipe(decompressStream) : res;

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
    const mismatchErr = new Error(
      `SHA-256 checksum mismatch for "${file.fileName}" (expected ${expectedSha256}, got ${actualSha256}).`,
    );
    mismatchErr.name = 'ChecksumMismatchError';
    throw mismatchErr;
  }

  // Atomically promote verified .bvpart file to final destination path
  await fs.promises.rename(partPath, safePath);

  return {
    file,
    savedPath: safePath,
    skipped: false,
    compressed: codec !== null,
    codec: codec ?? undefined,
    sha256: actualSha256,
    verified: shouldVerify,
  };
}

/**
 * Downloads a single file from a host into `destDir`, supporting:
 * - HTTP and self-signed HTTPS
 * - On-the-fly gzip decompression when requested (`compress: true`)
 * - 2-level smart skip: checks size first, then compares local vs remote SHA-256
 * - Atomic `.bvpart` temporary file write + rename only after SHA-256 verification succeeds
 * - Automatic retry (default 1) on transient SHA-256 checksum mismatch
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
        options.preFetchedSha256
          ? Promise.resolve(options.preFetchedSha256.toLowerCase())
          : fetchRemoteFileSha256(host, file),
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

  const maxRetries = options.maxRetries ?? 1;
  let attempt = 0;

  while (true) {
    try {
      return await performSingleDownloadAttempt(host, file, safePath, options);
    } catch (err) {
      if (err instanceof Error && err.name === 'ChecksumMismatchError' && attempt < maxRetries) {
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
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

  const wantCompress = Boolean(options.compress);
  const headers: Record<string, string> = wantCompress
    ? { 'Accept-Encoding': 'zstd, gzip' }
    : {};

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

  const { codec, stream: decompressStream } = createDecompressStream(
    typeof res.headers['content-encoding'] === 'string'
      ? res.headers['content-encoding']
      : undefined,
  );
  const totalBytes = entry.totalSize;
  let receivedBytes = 0;

  const tarInputStream: Readable = decompressStream ? res.pipe(decompressStream) : res;

  async function* trackedChunks(): AsyncIterable<Uint8Array> {
    for await (const chunk of tarInputStream) {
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
    compressed: codec !== null,
    codec: codec ?? undefined,
    fileCount: entry.fileCount,
    totalSize: entry.totalSize,
  };
}

/**
 * Verifies end-to-end authenticity and completeness of a received folder (both with and without `--tar`):
 * 1. Recreates any empty subdirectories from the server manifest.
 * 2. Fetches the server's canonical folder tree digest (`POST /folder-digest`).
 * 3. Verifies every file exists on disk with exact size, SHA-256, and no leftover `.bvpart`.
 * 4. Computes the local canonical tree digest and asserts `localDigest === remoteDigest`.
 */
export async function verifyReceivedFolder(
  host: DiscoveredHost,
  entry: SelectableEntry,
  destDir: string,
  options: { knownHashes?: Map<string, string>; concurrency?: number } = {},
): Promise<FolderVerificationResult> {
  const remote = await fetchRemoteFolderDigest(host);
  const emptyDirs = remote.emptyDirs.length > 0 ? remote.emptyDirs : entry.emptyDirs;

  // 1. Ensure all empty directories from the served folder exist locally
  const missingDirs: string[] = [];
  const presentDirs: string[] = [];

  for (const dirRel of emptyDirs) {
    const safeDir = resolveSafeDestination(destDir, dirRel);
    await fs.promises.mkdir(safeDir, { recursive: true });
    try {
      const stat = fs.statSync(safeDir);
      if (stat.isDirectory()) {
        presentDirs.push(dirRel);
      } else {
        missingDirs.push(dirRel);
      }
    } catch {
      missingDirs.push(dirRel);
    }
  }

  // 2. Verify every file in parallel
  const missingFiles: string[] = [];
  const mismatchedFiles: string[] = [];
  const leftoverPartFiles: string[] = [];
  const localCanonicalFiles: Array<{ fileName: string; size: number; sha256: string }> = [];

  const files = entry.files;
  const workerCount = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, files.length || 1));
  let nextIdx = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < files.length) {
        const file = files[nextIdx];
        nextIdx += 1;
        if (!file) break;

        const safePath = resolveSafeDestination(destDir, file.fileName);
        if (fs.existsSync(`${safePath}.bvpart`)) {
          leftoverPartFiles.push(`${file.fileName}.bvpart`);
        }

        if (!fs.existsSync(safePath)) {
          missingFiles.push(file.fileName);
          continue;
        }

        const stat = fs.statSync(safePath);
        if (!stat.isFile() || stat.size !== file.size) {
          mismatchedFiles.push(file.fileName);
          continue;
        }

        const knownHash = options.knownHashes?.get(file.id);
        const actualSha256 = (knownHash ?? (await computeFileSha256(safePath))).toLowerCase();
        const expectedSha256 = remote.hashes[file.id]?.toLowerCase();

        if (expectedSha256 && actualSha256 !== expectedSha256) {
          mismatchedFiles.push(file.fileName);
          continue;
        }

        localCanonicalFiles.push({
          fileName: file.fileName,
          size: stat.size,
          sha256: actualSha256,
        });
      }
    }),
  );

  const localDigest = computeCanonicalFolderDigest(localCanonicalFiles, presentDirs);
  const authentic =
    missingFiles.length === 0 &&
    mismatchedFiles.length === 0 &&
    missingDirs.length === 0 &&
    leftoverPartFiles.length === 0 &&
    localDigest === remote.digest;

  return {
    authentic,
    folderName: remote.folderName,
    localDigest,
    remoteDigest: remote.digest,
    fileCount: remote.fileCount,
    emptyDirCount: remote.emptyDirCount,
    missingFiles: missingFiles.sort(),
    mismatchedFiles: mismatchedFiles.sort(),
    missingDirs: missingDirs.sort(),
    leftoverPartFiles: leftoverPartFiles.sort(),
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
 * Downloads multiple files concurrently using a bounded worker pool (default: CPU threads).
 * Pre-fetches remote SHA-256 hashes in batch for any locally existing files with matching size.
 */
export async function downloadFilesParallel(
  tasks: ParallelDownloadTask[],
  destDir: string,
  options: ParallelDownloadOptions = {},
): Promise<{ succeeded: DownloadFileResult[]; failed: Array<{ task: ParallelDownloadTask; error: Error }> }> {
  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, tasks.length || 1));
  const succeeded: DownloadFileResult[] = [];
  const failed: Array<{ task: ParallelDownloadTask; error: Error }> = [];

  // Batch pre-fetch remote SHA-256 for existing local files with matching size
  const preFetchedByKey = new Map<string, string>();
  if (!options.overwrite) {
    const candidatesByHost = new Map<string, { host: DiscoveredHost; fileIds: string[] }>();
    for (const task of tasks) {
      try {
        const safePath = resolveSafeDestination(destDir, task.file.fileName);
        if (fs.existsSync(safePath)) {
          const st = fs.statSync(safePath);
          if (st.isFile() && st.size === task.file.size) {
            const hostKey = `${task.host.protocol}://${task.host.ip}:${task.host.port}:${task.host.sessionId}`;
            const bucket = candidatesByHost.get(hostKey);
            if (bucket) {
              bucket.fileIds.push(task.file.id);
            } else {
              candidatesByHost.set(hostKey, { host: task.host, fileIds: [task.file.id] });
            }
          }
        }
      } catch {
        // Ignore path errors here; downloadFile will surface them cleanly
      }
    }

    await Promise.all(
      Array.from(candidatesByHost.values()).map(async ({ host, fileIds }) => {
        const hashes = await fetchRemoteHashesBatch(host, fileIds);
        for (const [id, hash] of Object.entries(hashes)) {
          preFetchedByKey.set(`${host.sessionId}:${id}`, hash);
        }
      }),
    );
  }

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
          preFetchedSha256: preFetchedByKey.get(`${current.host.sessionId}:${current.file.id}`),
          maxRetries: options.maxRetries,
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
