import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileMetadata } from '../src/types.js';
import { negotiateCompression, shouldCompressFile } from '../src/utils/compression.js';
import {
  computeCanonicalFolderDigest,
  computeFileSha256,
  groupFilesIntoEntries,
  resolveConflictFreePath,
  resolveSafeDestination,
  scanPath,
  scanPathAsync,
} from '../src/utils/files.js';

describe('files utilities', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-transfer-files-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  describe('scanPath', () => {
    it('throws when the target path does not exist', () => {
      expect(() => scanPath(path.join(tempDir, 'does-not-exist'))).toThrow(/does not exist/i);
    });

    it('scans a single file with accurate metadata and MIME type', () => {
      const filePath = path.join(tempDir, 'hello.txt');
      fs.writeFileSync(filePath, 'hello world');

      const result = scanPath(filePath);
      expect(result.isDirectory).toBe(false);
      expect(result.fileCount).toBe(1);
      expect(result.totalSize).toBe(11);

      const first = Object.values(result.files)[0];
      expect(first).toBeDefined();
      expect(first?.fileName).toBe('hello.txt');
      expect(first?.size).toBe(11);
      expect(first?.fileType).toBe('text/plain');
    });

    it('recursively scans nested directories using POSIX relative paths', () => {
      fs.writeFileSync(path.join(tempDir, 'root.json'), '{}');
      fs.mkdirSync(path.join(tempDir, 'folder', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(tempDir, 'folder', 'a.txt'), 'aaa');
      fs.writeFileSync(path.join(tempDir, 'folder', 'sub', 'b.bin'), Buffer.from([1, 2, 3, 4]));

      const result = scanPath(tempDir);
      const rootName = path.basename(tempDir);
      expect(result.isDirectory).toBe(true);
      expect(result.fileCount).toBe(3);
      expect(result.totalSize).toBe(2 + 3 + 4);

      const fileNames = Object.values(result.files).map((f) => f.fileName).sort();
      expect(fileNames).toEqual([
        `${rootName}/folder/a.txt`,
        `${rootName}/folder/sub/b.bin`,
        `${rootName}/root.json`,
      ]);

      // Grouped entries expose the served directory as a single root folder entry
      const grouped = groupFilesIntoEntries(result.files);
      expect(grouped).toHaveLength(1);
      expect(grouped[0]).toMatchObject({
        kind: 'folder',
        name: `${rootName}/`,
        fileCount: 3,
      });
    });

    it('handles an empty directory cleanly and records it in emptyDirs', () => {
      const result = scanPath(tempDir);
      const rootName = path.basename(tempDir);
      expect(result.isDirectory).toBe(true);
      expect(result.fileCount).toBe(0);
      expect(result.totalSize).toBe(0);
      expect(Object.keys(result.files)).toHaveLength(0);
      expect(result.emptyDirs).toEqual([rootName]);

      const entries = groupFilesIntoEntries(result.files, result.emptyDirs);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        kind: 'folder',
        name: `${rootName}/`,
        fileCount: 0,
        emptyDirs: [rootName],
      });
    });

    it('records nested empty subdirectories in emptyDirs', () => {
      fs.writeFileSync(path.join(tempDir, 'a.txt'), 'hi');
      fs.mkdirSync(path.join(tempDir, 'empty-child', 'deep-empty'), { recursive: true });
      const result = scanPath(tempDir);
      const rootName = path.basename(tempDir);
      expect(result.emptyDirs).toEqual([`${rootName}/empty-child/deep-empty`]);
    });

    it('scanPathAsync scans nested trees asynchronously and invokes progress callback', async () => {
      fs.writeFileSync(path.join(tempDir, 'one.txt'), 'hello');
      fs.mkdirSync(path.join(tempDir, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(tempDir, 'nested', 'two.txt'), 'world!');

      let lastCount = 0;
      const result = await scanPathAsync(tempDir, (count) => {
        lastCount = count;
      });

      expect(result.fileCount).toBe(2);
      expect(result.skippedCount).toBe(0);
      expect(result.totalSize).toBe(11);
      expect(lastCount).toBe(2);
    });
  });

  describe('groupFilesIntoEntries', () => {
    it('collapses nested paths into top-level folders and keeps top-level files separate', () => {
      const files: Record<string, FileMetadata> = {
        f1: { id: 'f1', fileName: 'file.1', size: 100, fileType: 'application/octet-stream' },
        f2: { id: 'f2', fileName: 'folder/a.txt', size: 200, fileType: 'text/plain' },
        f3: { id: 'f3', fileName: 'folder/sub/b.txt', size: 300, fileType: 'text/plain' },
        f4: { id: 'f4', fileName: 'casda', size: 50, fileType: 'application/octet-stream' },
      };

      const entries = groupFilesIntoEntries(files);
      expect(entries).toHaveLength(3);

      // Folders first, then files alphabetically
      expect(entries[0]).toMatchObject({
        kind: 'folder',
        name: 'folder/',
        fileCount: 2,
        totalSize: 500,
      });
      expect(entries[1]).toMatchObject({
        kind: 'file',
        name: 'casda',
        fileCount: 1,
        totalSize: 50,
      });
      expect(entries[2]).toMatchObject({
        kind: 'file',
        name: 'file.1',
        fileCount: 1,
        totalSize: 100,
      });
    });
  });

  describe('resolveSafeDestination', () => {
    it('resolves valid relative file and folder paths inside baseDir', () => {
      const resolved = resolveSafeDestination(tempDir, 'folder/sub/file.txt');
      expect(resolved).toBe(path.join(tempDir, 'folder', 'sub', 'file.txt'));
    });

    it('blocks path traversal attempts', () => {
      expect(() => resolveSafeDestination(tempDir, '../secret.txt')).toThrow(/traversal/i);
      expect(() => resolveSafeDestination(tempDir, 'folder/../../etc/passwd')).toThrow(/traversal/i);
      expect(() => resolveSafeDestination(tempDir, '..\\windows\\system32')).toThrow(/traversal/i);
    });

    it('blocks absolute paths', () => {
      expect(() => resolveSafeDestination(tempDir, '/etc/passwd')).toThrow(/absolute/i);
      expect(() => resolveSafeDestination(tempDir, 'C:\\Windows\\win.ini')).toThrow(/absolute/i);
      expect(() => resolveSafeDestination(tempDir, '\\\\server\\share\\file.txt')).toThrow(/absolute/i);
    });
  });

  describe('computeFileSha256', () => {
    it('computes accurate SHA-256 digest for a file', async () => {
      const filePath = path.join(tempDir, 'hashme.txt');
      const content = 'integrity-check-payload';
      fs.writeFileSync(filePath, content);

      const expected = crypto.createHash('sha256').update(content).digest('hex');
      expect(await computeFileSha256(filePath)).toBe(expected);
    });
  });

  describe('resolveConflictFreePath', () => {
    it('auto-renames existing files when overwrite is false, and keeps path when overwrite is true', () => {
      const base = path.join(tempDir, 'report.txt');
      expect(resolveConflictFreePath(base, false)).toBe(base);

      fs.writeFileSync(base, 'v1');
      const firstRename = resolveConflictFreePath(base, false);
      expect(firstRename).toBe(path.join(tempDir, 'report (1).txt'));

      fs.writeFileSync(firstRename, 'v2');
      const secondRename = resolveConflictFreePath(base, false);
      expect(secondRename).toBe(path.join(tempDir, 'report (2).txt'));

      expect(resolveConflictFreePath(base, true)).toBe(base);
    });
  });

  describe('computeCanonicalFolderDigest', () => {
    it('is deterministic regardless of input order and detects any mutation', () => {
      const d1 = computeCanonicalFolderDigest(
        [
          { fileName: 'dir/b.txt', size: 20, sha256: 'bbb' },
          { fileName: 'dir/a.txt', size: 10, sha256: 'aaa' },
        ],
        ['dir/empty2', 'dir/empty1'],
      );
      const d2 = computeCanonicalFolderDigest(
        [
          { fileName: 'dir/a.txt', size: 10, sha256: 'AAA' },
          { fileName: 'dir/b.txt', size: 20, sha256: 'BBB' },
        ],
        ['dir/empty1', 'dir/empty2'],
      );
      expect(d1).toBe(d2);
      expect(d1).toMatch(/^[0-9a-f]{64}$/);

      // Mutating a single hash, size, or empty dir changes the canonical digest
      const mutatedHash = computeCanonicalFolderDigest(
        [
          { fileName: 'dir/a.txt', size: 10, sha256: 'ccc' },
          { fileName: 'dir/b.txt', size: 20, sha256: 'bbb' },
        ],
        ['dir/empty1', 'dir/empty2'],
      );
      const missingEmptyDir = computeCanonicalFolderDigest(
        [
          { fileName: 'dir/a.txt', size: 10, sha256: 'aaa' },
          { fileName: 'dir/b.txt', size: 20, sha256: 'bbb' },
        ],
        ['dir/empty1'],
      );
      expect(mutatedHash).not.toBe(d1);
      expect(missingEmptyDir).not.toBe(d1);
    });
  });

  describe('shouldCompressFile & negotiateCompression', () => {
    it('compresses eligible text/code files >= 1 KB and skips tiny, media, archive, and game container files', () => {
      expect(shouldCompressFile('notes.txt', 'text/plain', 4096)).toBe(true);
      expect(shouldCompressFile('data.json', 'application/json', 2048)).toBe(true);
      expect(shouldCompressFile('tiny.txt', 'text/plain', 256)).toBe(false);
      expect(shouldCompressFile('movie.mp4', 'video/mp4', 10_000_000)).toBe(false);
      expect(shouldCompressFile('archive.zip', 'application/zip', 500_000)).toBe(false);
      expect(shouldCompressFile('photo.png', 'image/png', 100_000)).toBe(false);
      expect(shouldCompressFile('assets.pak', 'application/octet-stream', 50_000_000)).toBe(false);
      expect(shouldCompressFile('textures.vpk', 'application/octet-stream', 50_000_000)).toBe(false);
    });

    it('prefers Node 24 native zstd over gzip when both are accepted', () => {
      expect(negotiateCompression('zstd, gzip')).toBe('zstd');
      expect(negotiateCompression('gzip')).toBe('gzip');
      expect(negotiateCompression('identity')).toBeNull();
      expect(negotiateCompression(undefined)).toBeNull();
    });
  });
});
