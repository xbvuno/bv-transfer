import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startShareServer, type ShareServerHandle } from '../src/core/server.js';
import type { DeviceInfo, PrepareDownloadResponse } from '../src/types.js';

describe('share HTTP server', () => {
  let tempDir: string;
  const activeServers: ShareServerHandle[] = [];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-transfer-server-test-'));
    fs.writeFileSync(path.join(tempDir, 'sample.txt'), 'hello localsend');
  });

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv) await srv.close();
    }
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('exposes /info, /prepare-download, /download, and returns 404 on unknown routes', async () => {
    const server = await startShareServer({
      targetPath: tempDir,
      port: 17686,
      alias: 'UnitTestHost',
      https: false,
      enableDiscovery: false,
    });
    activeServers.push(server);

    const baseUrl = `http://127.0.0.1:${server.port}`;

    // GET /api/localsend/v2/info
    const infoRes = await fetch(`${baseUrl}/api/localsend/v2/info`);
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as DeviceInfo;
    expect(info.alias).toBe('UnitTestHost');
    expect(info.port).toBe(server.port);
    expect(info.download).toBe(true);

    // POST /api/localsend/v2/prepare-download
    const prepRes = await fetch(`${baseUrl}/api/localsend/v2/prepare-download`, {
      method: 'POST',
    });
    expect(prepRes.status).toBe(200);
    const prep = (await prepRes.json()) as PrepareDownloadResponse;
    expect(prep.sessionId).toBe(server.sessionId);
    const fileEntry = Object.values(prep.files)[0];
    expect(fileEntry?.fileName).toBe(`${path.basename(tempDir)}/sample.txt`);

    // HEAD /api/localsend/v2/download returns X-File-SHA256 with empty body
    const headRes = await fetch(
      `${baseUrl}/api/localsend/v2/download?sessionId=${prep.sessionId}&fileId=${fileEntry!.id}`,
      { method: 'HEAD' },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('x-file-sha256')).toMatch(/^[0-9a-f]{64}$/);
    expect(await headRes.text()).toBe('');

    // GET /api/localsend/v2/download (valid)
    const dlRes = await fetch(
      `${baseUrl}/api/localsend/v2/download?sessionId=${prep.sessionId}&fileId=${fileEntry!.id}`,
    );
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toBe('hello localsend');

    // Error status checks
    const missingParamsRes = await fetch(`${baseUrl}/api/localsend/v2/download`);
    expect(missingParamsRes.status).toBe(400);

    const badSessionRes = await fetch(
      `${baseUrl}/api/localsend/v2/download?sessionId=wrong&fileId=${fileEntry!.id}`,
    );
    expect(badSessionRes.status).toBe(403);

    const badFileRes = await fetch(
      `${baseUrl}/api/localsend/v2/download?sessionId=${prep.sessionId}&fileId=unknown`,
    );
    expect(badFileRes.status).toBe(404);

    const notFoundRes = await fetch(`${baseUrl}/api/localsend/v2/does-not-exist`);
    expect(notFoundRes.status).toBe(404);

    // POST /api/localsend/v2/hashes (batch SHA-256)
    const hashesRes = await fetch(`${baseUrl}/api/localsend/v2/hashes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: prep.sessionId, fileIds: [fileEntry!.id] }),
    });
    expect(hashesRes.status).toBe(200);
    const hashesBody = (await hashesRes.json()) as { hashes: Record<string, string> };
    expect(hashesBody.hashes[fileEntry!.id]).toMatch(/^[0-9a-f]{64}$/);

    // Invalid sessionId rejected on /hashes
    const badHashesRes = await fetch(`${baseUrl}/api/localsend/v2/hashes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'wrong', fileIds: [fileEntry!.id] }),
    });
    expect(badHashesRes.status).toBe(403);

    // POST /api/localsend/v2/folder-digest
    const digestRes = await fetch(`${baseUrl}/api/localsend/v2/folder-digest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: prep.sessionId }),
    });
    expect(digestRes.status).toBe(200);
    const digestBody = (await digestRes.json()) as {
      folderName: string;
      digest: string;
      fileCount: number;
      emptyDirCount: number;
    };
    expect(digestBody.folderName).toBe(`${path.basename(tempDir)}/`);
    expect(digestBody.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digestBody.fileCount).toBe(1);
    expect(digestBody.emptyDirCount).toBe(0);
  });

  it('enforces PIN protection on /prepare-download when configured', async () => {
    const server = await startShareServer({
      targetPath: tempDir,
      port: 17786,
      pin: '4321',
      https: false,
      enableDiscovery: false,
    });
    activeServers.push(server);

    const baseUrl = `http://127.0.0.1:${server.port}`;

    const noPinRes = await fetch(`${baseUrl}/api/localsend/v2/prepare-download`, {
      method: 'POST',
    });
    expect(noPinRes.status).toBe(401);

    const wrongPinRes = await fetch(`${baseUrl}/api/localsend/v2/prepare-download?pin=0000`, {
      method: 'POST',
    });
    expect(wrongPinRes.status).toBe(401);

    const validPinRes = await fetch(`${baseUrl}/api/localsend/v2/prepare-download?pin=4321`, {
      method: 'POST',
    });
    expect(validPinRes.status).toBe(200);
  });

  it('auto-increments port when strictPort is false, and throws when strictPort is true', async () => {
    const basePort = 17886;

    const srv1 = await startShareServer({
      targetPath: tempDir,
      port: basePort,
      strictPort: false,
      enableDiscovery: false,
    });
    activeServers.push(srv1);
    expect(srv1.port).toBe(basePort);

    // Second server without strictPort auto-increments to basePort + 1
    const srv2 = await startShareServer({
      targetPath: tempDir,
      port: basePort,
      strictPort: false,
      enableDiscovery: false,
    });
    activeServers.push(srv2);
    expect(srv2.port).toBe(basePort + 1);

    // Third server with strictPort: true on occupied basePort throws cleanly
    await expect(
      startShareServer({
        targetPath: tempDir,
        port: basePort,
        strictPort: true,
        enableDiscovery: false,
      }),
    ).rejects.toThrow(/already in use/i);
  });
});
