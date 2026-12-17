import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { HTTP_REQUEST_TIMEOUT_MS } from '../constants.js';
import type { DiscoveredHost, FileMetadata, PrepareDownloadResponse } from '../types.js';
import { groupFilesIntoEntries, resolveSafeDestination } from '../utils/files.js';

export interface FetchManifestOptions {
  pin?: string;
  timeoutMs?: number;
}

/**
 * Queries a host's LocalSend v2 `prepare-download` endpoint to retrieve its metadata and file list.
 */
export async function fetchHostManifest(
  ip: string,
  port: number,
  options: FetchManifestOptions = {},
): Promise<DiscoveredHost> {
  const url = new URL(`http://${ip}:${port}/api/localsend/v2/prepare-download`);
  if (options.pin) {
    url.searchParams.set('pin', options.pin);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(options.timeoutMs ?? HTTP_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not connect to ${ip}:${port} (${reason})`);
  }

  if (response.status === 401) {
    throw new Error(`Authentication failed for ${ip}:${port}: invalid or missing PIN.`);
  }

  if (!response.ok) {
    throw new Error(`Host ${ip}:${port} returned HTTP ${response.status} ${response.statusText}.`);
  }

  const data = (await response.json()) as PrepareDownloadResponse;
  if (!data || typeof data.sessionId !== 'string' || !data.files || typeof data.files !== 'object') {
    throw new Error(`Host ${ip}:${port} returned an invalid prepare-download payload.`);
  }

  return {
    ip,
    port,
    info: data.info,
    sessionId: data.sessionId,
    files: data.files,
    entries: groupFilesIntoEntries(data.files),
  };
}

/**
 * Downloads a single file from a host into `destDir`, preserving relative folder structure
 * and guarding against path traversal.
 */
export async function downloadFile(
  host: DiscoveredHost,
  file: FileMetadata,
  destDir: string,
  onProgress?: (receivedBytes: number, totalBytes: number) => void,
): Promise<string> {
  const destPath = resolveSafeDestination(destDir, file.fileName);
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  const url = new URL(`http://${host.ip}:${host.port}/api/localsend/v2/download`);
  url.searchParams.set('sessionId', host.sessionId);
  url.searchParams.set('fileId', file.id);

  let response: Response;
  try {
    response = await fetch(url, { method: 'GET' });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Download failed for "${file.fileName}" from ${host.ip}:${host.port} (${reason})`);
  }

  if (!response.ok) {
    throw new Error(
      `Failed to download "${file.fileName}" from ${host.ip}:${host.port} (HTTP ${response.status}).`,
    );
  }

  if (!response.body) {
    await fs.promises.writeFile(destPath, Buffer.alloc(0));
    onProgress?.(0, file.size);
    return destPath;
  }

  const contentLengthHeader = response.headers.get('content-length');
  const totalBytes = contentLengthHeader ? Number(contentLengthHeader) : file.size;
  let receivedBytes = 0;

  const nodeReadable = Readable.fromWeb(response.body as unknown as NodeWebReadableStream);
  const writeStream = fs.createWriteStream(destPath);

  try {
    await new Promise<void>((resolve, reject) => {
      nodeReadable.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.length;
        onProgress?.(receivedBytes, totalBytes);
      });
      nodeReadable.on('error', reject);
      writeStream.on('error', reject);
      writeStream.on('finish', resolve);
      nodeReadable.pipe(writeStream);
    });
  } catch (err) {
    // Clean up partial file on failure
    await fs.promises.rm(destPath, { force: true }).catch(() => {});
    throw err;
  }

  return destPath;
}
