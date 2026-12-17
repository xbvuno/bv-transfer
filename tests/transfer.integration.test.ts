import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downloadFile, fetchHostManifest } from '../src/core/client.js';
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
    fs.rmSync(sourceDir, { recursive: true, force: true });
    fs.rmSync(destDir, { recursive: true, force: true });
  });

  it('fetches manifest and downloads binary and nested folder files byte-for-byte', async () => {
    const binaryPayload = crypto.randomBytes(64 * 1024); // 64 KB random binary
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
    expect(host.info.alias).toBe('TransferSource');
    expect(host.entries.map((e) => e.name)).toEqual(['docs/', 'archive.bin']);

    // Download binary file and verify progress callback + byte equality
    const binEntry = host.entries.find((e) => e.name === 'archive.bin')!;
    let lastReceived = 0;
    const savedBinPath = await downloadFile(host, binEntry.files[0]!, destDir, (received) => {
      lastReceived = received;
    });
    expect(lastReceived).toBe(binaryPayload.length);
    expect(fs.readFileSync(savedBinPath).equals(binaryPayload)).toBe(true);

    // Download all files in nested folder entry and verify directory reconstruction
    const docsEntry = host.entries.find((e) => e.name === 'docs/')!;
    for (const file of docsEntry.files) {
      await downloadFile(host, file, destDir);
    }

    expect(fs.readFileSync(path.join(destDir, 'docs', 'readme.txt'), 'utf8')).toBe('top-level doc');
    expect(fs.readFileSync(path.join(destDir, 'docs', 'nested', 'notes.md'), 'utf8')).toBe(
      '# Deep Notes',
    );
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
    expect(host.entries[0]?.name).toBe('secret.txt');
  });

  it('throws a clear connection error when targeting an unreachable host', async () => {
    await expect(fetchHostManifest('127.0.0.1', 19999, { timeoutMs: 1000 })).rejects.toThrow(
      /Could not connect/i,
    );
  });
});
