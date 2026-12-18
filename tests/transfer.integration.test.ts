import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  downloadFile,
  downloadFilesParallel,
  downloadFolderTar,
  fetchHostManifest,
  verifyReceivedFolder,
} from '../src/core/client.js';
import { startShareServer, type ShareServerHandle } from '../src/core/server.js';

describe('end-to-end client <-> server file transfer', () => {
  let sourceDir: string;
  let destDir: string;
  const activeServers: ShareServerHandle[] = [];

  beforeEach(() => {
    sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-transfer-src-'));
    destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-transfer-dst-'));
  });

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv) await srv.close();
    }
    fs.rmSync(sourceDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    fs.rmSync(destDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('fetches manifest and downloads binary and nested folder files with SHA-256 verification', async () => {
    const binaryPayload = crypto.randomBytes(64 * 1024); // 64 KB random binary
    const expectedHash = crypto.createHash('sha256').update(binaryPayload).digest('hex');

    fs.writeFileSync(path.join(sourceDir, 'archive.bin'), binaryPayload);
    fs.mkdirSync(path.join(sourceDir, 'docs', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'docs', 'readme.txt'), 'top-level doc');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'nested', 'notes.md'), '# Deep Notes');

    const server = await startShareServer({
      targetPath: sourceDir,
      port: 18686,
      alias: 'TransferSource',
      enableDiscovery: false,
    });
    activeServers.push(server);

    const host = await fetchHostManifest('127.0.0.1', server.port);
    const rootName = path.basename(sourceDir);
    expect(host.info.alias).toBe('TransferSource');
    expect(host.entries.map((e) => e.name)).toEqual([`${rootName}/`]);

    // Download binary file and verify progress callback + SHA-256 + byte equality
    const rootEntry = host.entries[0]!;
    const binFile = rootEntry.files.find((f) => f.fileName.endsWith('/archive.bin'))!;
    let lastReceived = 0;
    const result = await downloadFile(host, binFile, destDir, (received) => {
      lastReceived = received;
    });
    expect(lastReceived).toBe(binaryPayload.length);
    expect(result.verified).toBe(true);
    expect(result.sha256).toBe(expectedHash);
    expect(fs.readFileSync(result.savedPath).equals(binaryPayload)).toBe(true);

    // Download all nested files in the served folder and verify root folder reconstruction
    for (const file of rootEntry.files.filter((f) => f.id !== binFile.id)) {
      const fileRes = await downloadFile(host, file, destDir);
      expect(fileRes.verified).toBe(true);
    }

    expect(fs.readFileSync(path.join(destDir, rootName, 'docs', 'readme.txt'), 'utf8')).toBe(
      'top-level doc',
    );
    expect(fs.readFileSync(path.join(destDir, rootName, 'docs', 'nested', 'notes.md'), 'utf8')).toBe(
      '# Deep Notes',
    );
  });

  it('streams on-the-fly gzip compression for text files and skips already-compressed formats', async () => {
    const bigText = 'bv-transfer compressible log line\n'.repeat(500);
    const fakeZip = crypto.randomBytes(4096);
    fs.writeFileSync(path.join(sourceDir, 'server.log'), bigText);
    fs.writeFileSync(path.join(sourceDir, 'bundle.zip'), fakeZip);

    const server = await startShareServer({
      targetPath: sourceDir,
      port: 18696,
      enableDiscovery: false,
    });
    activeServers.push(server);

    const host = await fetchHostManifest('127.0.0.1', server.port);

    const logFile = Object.values(host.files).find((f) => f.fileName.endsWith('/server.log'))!;
    const zipFile = Object.values(host.files).find((f) => f.fileName.endsWith('/bundle.zip'))!;

    const logRes = await downloadFile(host, logFile, destDir, { compress: true });
    expect(logRes.compressed).toBe(true);
    expect(logRes.codec).toBe('zstd');
    expect(logRes.verified).toBe(true);
    expect(fs.readFileSync(logRes.savedPath, 'utf8')).toBe(bigText);

    const zipRes = await downloadFile(host, zipFile, destDir, { compress: true });
    expect(zipRes.compressed).toBe(false);
    expect(zipRes.verified).toBe(true);
    expect(fs.readFileSync(zipRes.savedPath).equals(fakeZip)).toBe(true);
  });

  it('skips only when size and SHA-256 match, re-downloads truncated or modified files, and uses atomic .bvpart', async () => {
    const remoteContent = 'fresh content!';
    fs.writeFileSync(path.join(sourceDir, 'note.txt'), remoteContent);

    const progressEvents: Array<{ percent: number; done: boolean; fileName: string }> = [];
    const server = await startShareServer({
      targetPath: sourceDir,
      port: 18706,
      enableDiscovery: false,
      onDownloadProgress: (ev) => {
        progressEvents.push({ percent: ev.percent, done: ev.done, fileName: ev.fileName });
      },
    });
    activeServers.push(server);

    const host = await fetchHostManifest('127.0.0.1', server.port);
    const file = Object.values(host.files)[0]!;

    // 1. First download saves note.txt and leaves no .bvpart behind
    const first = await downloadFile(host, file, destDir);
    expect(first.skipped).toBe(false);
    expect(first.verified).toBe(true);
    expect(fs.readFileSync(first.savedPath, 'utf8')).toBe(remoteContent);
    expect(fs.existsSync(`${first.savedPath}.bvpart`)).toBe(false);
    expect(progressEvents.some((e) => e.done && e.percent === 100)).toBe(true);

    // 2. Identical file on disk (same size + same SHA-256) -> skipped!
    const identicalSkip = await downloadFile(host, file, destDir, { overwrite: false });
    expect(identicalSkip.skipped).toBe(true);
    expect(identicalSkip.verified).toBe(true);

    // 3. Truncated / smaller local file -> re-downloaded automatically!
    fs.writeFileSync(first.savedPath, 'fresh');
    const afterTruncated = await downloadFile(host, file, destDir, { overwrite: false });
    expect(afterTruncated.skipped).toBe(false);
    expect(fs.readFileSync(afterTruncated.savedPath, 'utf8')).toBe(remoteContent);

    // 4. Same-size but DIFFERENT content (SHA-256 mismatch) -> re-downloaded automatically!
    fs.writeFileSync(first.savedPath, 'XXXXX content!');
    expect(fs.statSync(first.savedPath).size).toBe(Buffer.byteLength(remoteContent));
    const afterCorrupted = await downloadFile(host, file, destDir, { overwrite: false });
    expect(afterCorrupted.skipped).toBe(false);
    expect(fs.readFileSync(afterCorrupted.savedPath, 'utf8')).toBe(remoteContent);

    // 5. Explicit overwrite=true forces re-download even when identical
    const forced = await downloadFile(host, file, destDir, { overwrite: true });
    expect(forced.skipped).toBe(false);
    expect(fs.readFileSync(forced.savedPath, 'utf8')).toBe(remoteContent);
  });

  it('streams folders via tar / tar.gz and respects skip-existing vs overwrite', async () => {
    fs.mkdirSync(path.join(sourceDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'a.txt'), 'alpha-content\n'.repeat(100));
    fs.writeFileSync(path.join(sourceDir, 'sub', 'b.txt'), 'beta-content');

    const server = await startShareServer({
      targetPath: sourceDir,
      port: 18708,
      enableDiscovery: false,
    });
    activeServers.push(server);

    const host = await fetchHostManifest('127.0.0.1', server.port);

    const rootName = path.basename(sourceDir);
    const entry = host.entries[0]!;

    // First streaming tar.zst extraction
    const tarRes = await downloadFolderTar(host, entry, destDir, { compress: true });
    expect(tarRes.compressed).toBe(true);
    expect(tarRes.codec).toBe('zstd');
    expect(tarRes.fileCount).toBe(2);
    const extractedA = path.join(destDir, rootName, 'a.txt');
    const extractedB = path.join(destDir, rootName, 'sub', 'b.txt');
    expect(fs.readFileSync(extractedA, 'utf8')).toBe('alpha-content\n'.repeat(100));
    expect(fs.readFileSync(extractedB, 'utf8')).toBe('beta-content');

    // Modify local file -> re-extract without overwrite should preserve local file
    fs.writeFileSync(extractedB, 'keep-me');
    await downloadFolderTar(host, entry, destDir, { compress: false, overwrite: false });
    expect(fs.readFileSync(extractedB, 'utf8')).toBe('keep-me');

    // Re-extract with overwrite=true should restore remote file
    await downloadFolderTar(host, entry, destDir, { compress: false, overwrite: true });
    expect(fs.readFileSync(extractedB, 'utf8')).toBe('beta-content');

    // Verify full folder authenticity after tar extraction
    const tarVerification = await verifyReceivedFolder(host, entry, destDir);
    expect(tarVerification.authentic).toBe(true);
    expect(tarVerification.localDigest).toBe(tarVerification.remoteDigest);
  });

  it('verifies end-to-end folder authenticity WITHOUT --tar (including empty dirs, tamper, and missing file detection)', async () => {
    fs.writeFileSync(path.join(sourceDir, 'one.txt'), 'file-one');
    fs.mkdirSync(path.join(sourceDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'nested', 'two.bin'), crypto.randomBytes(2048));
    fs.mkdirSync(path.join(sourceDir, 'empty-sub'), { recursive: true });

    const server = await startShareServer({
      targetPath: sourceDir,
      port: 18712,
      enableDiscovery: false,
    });
    activeServers.push(server);

    const host = await fetchHostManifest('127.0.0.1', server.port);
    const rootName = path.basename(sourceDir);
    const entry = host.entries[0]!;
    expect(entry.emptyDirs).toEqual([`${rootName}/empty-sub`]);

    // Download all files in parallel WITHOUT --tar
    const tasks = entry.files.map((file) => ({ host, file }));
    const { succeeded, failed } = await downloadFilesParallel(tasks, destDir);
    expect(failed).toHaveLength(0);
    expect(succeeded).toHaveLength(2);

    // 1. Folder verification recreates empty-sub and confirms 100% authenticity
    const okResult = await verifyReceivedFolder(host, entry, destDir);
    expect(okResult.authentic).toBe(true);
    expect(okResult.localDigest).toBe(okResult.remoteDigest);
    expect(okResult.emptyDirCount).toBe(1);
    expect(fs.existsSync(path.join(destDir, rootName, 'empty-sub'))).toBe(true);

    // 2. Tamper with 1 byte of a received file -> authenticity check MUST FAIL
    const onePath = path.join(destDir, rootName, 'one.txt');
    fs.writeFileSync(onePath, 'file-ONE');
    const tamperedResult = await verifyReceivedFolder(host, entry, destDir);
    expect(tamperedResult.authentic).toBe(false);
    expect(tamperedResult.mismatchedFiles).toEqual([`${rootName}/one.txt`]);

    // 3. Delete a received file -> authenticity check MUST FAIL and list missing file
    fs.rmSync(onePath);
    const missingResult = await verifyReceivedFolder(host, entry, destDir);
    expect(missingResult.authentic).toBe(false);
    expect(missingResult.missingFiles).toEqual([`${rootName}/one.txt`]);

    // 4. Re-running downloadFilesParallel uses batch /hashes skip for two.bin and restores one.txt
    const resumed = await downloadFilesParallel(tasks, destDir);
    expect(resumed.failed).toHaveLength(0);
    expect(resumed.succeeded.filter((r) => r.skipped)).toHaveLength(1);
    expect(resumed.succeeded.filter((r) => !r.skipped)).toHaveLength(1);

    const restoredResult = await verifyReceivedFolder(host, entry, destDir);
    expect(restoredResult.authentic).toBe(true);
  });

  it('defaults to encrypted HTTPS and auto-detects both HTTPS and plain HTTP hosts', async () => {
    const payload = 'encrypted LAN transfer payload';
    fs.writeFileSync(path.join(sourceDir, 'secure.txt'), payload);

    // 1. Default server uses HTTPS with ephemeral self-signed TLS cert
    const httpsServer = await startShareServer({
      targetPath: sourceDir,
      port: 18716,
      enableDiscovery: false,
    });
    activeServers.push(httpsServer);
    expect(httpsServer.protocol).toBe('https');
    expect(httpsServer.info.protocol).toBe('https');
    expect(httpsServer.info.fingerprint).toMatch(/^[0-9A-F]{64}$/);

    // Auto-detects HTTPS without passing protocol
    const httpsHost = await fetchHostManifest('127.0.0.1', httpsServer.port);
    expect(httpsHost.protocol).toBe('https');
    const httpsFile = Object.values(httpsHost.files)[0]!;
    const httpsRes = await downloadFile(httpsHost, httpsFile, destDir);
    expect(httpsRes.verified).toBe(true);
    expect(fs.readFileSync(httpsRes.savedPath, 'utf8')).toBe(payload);

    // 2. Plain HTTP server (--http) is also auto-detected via fallback
    const httpServer = await startShareServer({
      targetPath: sourceDir,
      port: 18718,
      https: false,
      enableDiscovery: false,
    });
    activeServers.push(httpServer);
    expect(httpServer.protocol).toBe('http');

    const httpHost = await fetchHostManifest('127.0.0.1', httpServer.port);
    expect(httpHost.protocol).toBe('http');
  });

  it('downloads multiple files concurrently using downloadFilesParallel', async () => {
    for (let i = 1; i <= 8; i++) {
      fs.writeFileSync(path.join(sourceDir, `chunk-${i}.txt`), `payload-${i}`);
    }

    const server = await startShareServer({
      targetPath: sourceDir,
      port: 18726,
      enableDiscovery: false,
    });
    activeServers.push(server);

    const host = await fetchHostManifest('127.0.0.1', server.port);
    const tasks = Object.values(host.files).map((file) => ({ host, file }));

    const { succeeded, failed } = await downloadFilesParallel(tasks, destDir, {
      concurrency: 4,
    });

    const rootName = path.basename(sourceDir);
    expect(failed).toHaveLength(0);
    expect(succeeded).toHaveLength(8);
    for (let i = 1; i <= 8; i++) {
      expect(fs.readFileSync(path.join(destDir, rootName, `chunk-${i}.txt`), 'utf8')).toBe(
        `payload-${i}`,
      );
    }
  });

  it('rejects PIN-protected hosts when PIN is missing/wrong and succeeds with correct PIN', async () => {
    fs.writeFileSync(path.join(sourceDir, 'secret.txt'), 'top secret');

    const server = await startShareServer({
      targetPath: sourceDir,
      port: 18786,
      pin: '9876',
      enableDiscovery: false,
    });
    activeServers.push(server);

    await expect(fetchHostManifest('127.0.0.1', server.port)).rejects.toThrow(/PIN/i);
    await expect(fetchHostManifest('127.0.0.1', server.port, { pin: '1111' })).rejects.toThrow(
      /PIN/i,
    );

    const host = await fetchHostManifest('127.0.0.1', server.port, { pin: '9876' });
    expect(host.entries).toHaveLength(1);
    expect(host.entries[0]?.name).toBe(`${path.basename(sourceDir)}/`);
  });

  it('throws a clear connection error when targeting an unreachable host', async () => {
    await expect(fetchHostManifest('127.0.0.1', 19999, { timeoutMs: 1000 })).rejects.toThrow(
      /Could not connect/i,
    );
  });
});
