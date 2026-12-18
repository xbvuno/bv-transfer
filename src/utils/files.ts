import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mime from 'mime-types';
import { STREAM_HIGH_WATER_MARK } from '../constants.js';
import type { FileMetadata, IndexedFile, ScanResult, SelectableEntry } from '../types.js';

function toPosixRelative(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

function detectMimeType(filePath: string): string {
  const detected = mime.lookup(filePath);
  return typeof detected === 'string' ? detected : 'application/octet-stream';
}

function isSkippableFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOENT';
}

/**
 * Scans a file or directory synchronously into a LocalSend-compatible file manifest,
 * gracefully skipping unreadable files/subdirectories (EPERM/EACCES/EBUSY).
 */
export function scanPath(targetPath: string): ScanResult {
  const resolvedRoot = path.resolve(targetPath);

  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Path does not exist: ${resolvedRoot}`);
  }

  const rootStat = fs.statSync(resolvedRoot);
  const rootName = path.basename(resolvedRoot);
  const files: Record<string, FileMetadata> = {};
  const fileMap = new Map<string, IndexedFile>();
  const emptyDirs: string[] = [];
  let totalSize = 0;
  let counter = 0;
  let skippedCount = 0;

  const registerFile = (absolutePath: string, relativePosixName: string, size: number) => {
    counter += 1;
    const id = `f${counter}`;
    const metadata: FileMetadata = {
      id,
      fileName: relativePosixName,
      size,
      fileType: detectMimeType(absolutePath),
    };
    files[id] = metadata;
    fileMap.set(id, { metadata, absolutePath });
    totalSize += size;
  };

  if (rootStat.isFile()) {
    registerFile(resolvedRoot, rootName, rootStat.size);
    return {
      rootPath: resolvedRoot,
      rootName,
      isDirectory: false,
      files,
      fileMap,
      emptyDirs,
      totalSize,
      fileCount: counter,
      skippedCount,
    };
  }

  if (!rootStat.isDirectory()) {
    throw new Error(`Unsupported file type at path: ${resolvedRoot}`);
  }

  const walk = (currentDir: string) => {
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if (isSkippableFsError(err)) {
        skippedCount += 1;
        return;
      }
      throw err;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    let hasVisibleChildren = false;

    for (const entry of dirEntries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        hasVisibleChildren = true;
        walk(fullPath);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          hasVisibleChildren = true;
          const innerRel = toPosixRelative(path.relative(resolvedRoot, fullPath));
          const rel = rootName ? `${rootName}/${innerRel}` : innerRel;
          registerFile(fullPath, rel, stat.size);
        } catch (err) {
          if (isSkippableFsError(err)) {
            skippedCount += 1;
            continue;
          }
          throw err;
        }
      }
    }

    if (!hasVisibleChildren) {
      const innerRel = toPosixRelative(path.relative(resolvedRoot, currentDir));
      const rel = innerRel
        ? rootName
          ? `${rootName}/${innerRel}`
          : innerRel
        : rootName;
      if (rel) {
        emptyDirs.push(rel);
      }
    }
  };

  walk(resolvedRoot);
  emptyDirs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    rootPath: resolvedRoot,
    rootName,
    isDirectory: true,
    files,
    fileMap,
    emptyDirs,
    totalSize,
    fileCount: counter,
    skippedCount,
  };
}

/**
 * Asynchronous version of `scanPath` that keeps the event loop / CLI spinner responsive
 * on huge directory trees and gracefully skips unreadable entries (EPERM/EACCES/EBUSY).
 */
export async function scanPathAsync(
  targetPath: string,
  onProgress?: (fileCount: number, totalSize: number) => void,
): Promise<ScanResult> {
  const resolvedRoot = path.resolve(targetPath);

  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Path does not exist: ${resolvedRoot}`);
  }

  const rootStat = await fs.promises.stat(resolvedRoot);
  const rootName = path.basename(resolvedRoot);
  const files: Record<string, FileMetadata> = {};
  const fileMap = new Map<string, IndexedFile>();
  const emptyDirs: string[] = [];
  let totalSize = 0;
  let counter = 0;
  let skippedCount = 0;
  let lastProgressEmit = 0;

  const registerFile = (absolutePath: string, relativePosixName: string, size: number) => {
    counter += 1;
    const id = `f${counter}`;
    const metadata: FileMetadata = {
      id,
      fileName: relativePosixName,
      size,
      fileType: detectMimeType(absolutePath),
    };
    files[id] = metadata;
    fileMap.set(id, { metadata, absolutePath });
    totalSize += size;

    if (onProgress) {
      const now = Date.now();
      if (now - lastProgressEmit >= 120) {
        lastProgressEmit = now;
        onProgress(counter, totalSize);
      }
    }
  };

  if (rootStat.isFile()) {
    registerFile(resolvedRoot, rootName, rootStat.size);
    return {
      rootPath: resolvedRoot,
      rootName,
      isDirectory: false,
      files,
      fileMap,
      emptyDirs,
      totalSize,
      fileCount: counter,
      skippedCount,
    };
  }

  if (!rootStat.isDirectory()) {
    throw new Error(`Unsupported file type at path: ${resolvedRoot}`);
  }

  const walk = async (currentDir: string): Promise<void> => {
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if (isSkippableFsError(err)) {
        skippedCount += 1;
        return;
      }
      throw err;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    let hasVisibleChildren = false;

    for (const entry of dirEntries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        hasVisibleChildren = true;
        await walk(fullPath);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.promises.stat(fullPath);
          hasVisibleChildren = true;
          const innerRel = toPosixRelative(path.relative(resolvedRoot, fullPath));
          const rel = rootName ? `${rootName}/${innerRel}` : innerRel;
          registerFile(fullPath, rel, stat.size);
        } catch (err) {
          if (isSkippableFsError(err)) {
            skippedCount += 1;
            continue;
          }
          throw err;
        }
      }
    }

    if (!hasVisibleChildren) {
      const innerRel = toPosixRelative(path.relative(resolvedRoot, currentDir));
      const rel = innerRel
        ? rootName
          ? `${rootName}/${innerRel}`
          : innerRel
        : rootName;
      if (rel) {
        emptyDirs.push(rel);
      }
    }
  };

  await walk(resolvedRoot);
  emptyDirs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  onProgress?.(counter, totalSize);

  return {
    rootPath: resolvedRoot,
    rootName,
    isDirectory: true,
    files,
    fileMap,
    emptyDirs,
    totalSize,
    fileCount: counter,
    skippedCount,
  };
}

/**
 * Groups flat LocalSend file records (and optional empty directories) into top-level
 * selectable files and folders.
 * Example: "folder/a.txt" & "folder/sub/b.txt" collapse into a single "folder/" entry.
 */
export function groupFilesIntoEntries(
  files: Record<string, FileMetadata>,
  emptyDirs: string[] = [],
): SelectableEntry[] {
  const folderFilesMap = new Map<string, FileMetadata[]>();
  const folderEmptyDirsMap = new Map<string, string[]>();
  const topFiles: SelectableEntry[] = [];

  for (const file of Object.values(files)) {
    const normalized = file.fileName.replace(/\\/g, '/').replace(/^\/+/, '');
    const slashIndex = normalized.indexOf('/');

    if (slashIndex === -1) {
      topFiles.push({
        kind: 'file',
        name: normalized,
        totalSize: file.size,
        fileCount: 1,
        files: [file],
        emptyDirs: [],
      });
    } else {
      const folderName = `${normalized.slice(0, slashIndex)}/`;
      const existing = folderFilesMap.get(folderName);
      if (existing) {
        existing.push(file);
      } else {
        folderFilesMap.set(folderName, [file]);
      }
    }
  }

  for (const dir of emptyDirs) {
    const normalized = dir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!normalized) continue;
    const slashIndex = normalized.indexOf('/');
    const topFolder = `${slashIndex === -1 ? normalized : normalized.slice(0, slashIndex)}/`;
    if (!folderFilesMap.has(topFolder)) {
      folderFilesMap.set(topFolder, []);
    }
    const existingDirs = folderEmptyDirsMap.get(topFolder);
    if (existingDirs) {
      existingDirs.push(normalized);
    } else {
      folderEmptyDirsMap.set(topFolder, [normalized]);
    }
  }

  const folderEntries: SelectableEntry[] = Array.from(folderFilesMap.entries())
    .map(([name, folderFiles]) => ({
      kind: 'folder' as const,
      name,
      totalSize: folderFiles.reduce((sum, item) => sum + item.size, 0),
      fileCount: folderFiles.length,
      files: folderFiles.sort((a, b) => a.fileName.localeCompare(b.fileName)),
      emptyDirs: (folderEmptyDirsMap.get(name) ?? []).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  topFiles.sort((a, b) => a.name.localeCompare(b.name));

  return [...folderEntries, ...topFiles];
}

export interface CanonicalFileEntry {
  fileName: string;
  size: number;
  sha256: string;
}

/**
 * Computes a deterministic SHA-256 tree digest representing the exact authenticity
 * and completeness of a folder (every file's POSIX path, byte size, SHA-256 hash,
 * and every empty subdirectory).
 */
export function computeCanonicalFolderDigest(
  fileEntries: CanonicalFileEntry[],
  emptyDirs: string[] = [],
): string {
  const dirLines = [...emptyDirs]
    .map((d) => d.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, ''))
    .filter((d) => d.length > 0)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((d) => `D:${d}`);

  const fileLines = [...fileEntries]
    .map((f) => ({
      fileName: f.fileName.replace(/\\/g, '/').replace(/^\/+/, ''),
      size: f.size,
      sha256: f.sha256.toLowerCase(),
    }))
    .sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0))
    .map((f) => `F:${f.fileName}:${f.size}:${f.sha256}`);

  const canonical = [...dirLines, ...fileLines].join('\n');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Resolves a remote relative filename safely inside `baseDir`, blocking path traversal
 * and absolute path injection.
 */
export function resolveSafeDestination(baseDir: string, relativeFileName: string): string {
  const trimmed = relativeFileName.trim();
  if (!trimmed) {
    throw new Error('Remote filename cannot be empty.');
  }

  // Block Unix absolute paths, Windows drive paths (C:\...), and UNC paths (\\server\...)
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error(`Unsafe absolute path rejected: "${relativeFileName}"`);
  }

  const normalizedPosix = trimmed.replace(/\\/g, '/');
  const segments = normalizedPosix.split('/').filter((s) => s.length > 0);

  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) {
    throw new Error(`Unsafe path traversal rejected: "${relativeFileName}"`);
  }

  const resolvedBase = path.resolve(baseDir);
  const targetPath = path.resolve(resolvedBase, ...segments);

  if (targetPath !== resolvedBase && !targetPath.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Resolved path escapes destination directory: "${relativeFileName}"`);
  }

  return targetPath;
}

/**
 * Computes the SHA-256 hex digest of a file on disk using streaming I/O.
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: STREAM_HIGH_WATER_MARK });
    let digest: string | null = null;
    let failed = false;

    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => {
      failed = true;
      reject(err);
    });
    stream.on('end', () => {
      digest = hash.digest('hex');
    });
    stream.on('close', () => {
      if (!failed && digest !== null) {
        resolve(digest);
      }
    });
  });
}

/**
 * Resolves filename conflicts at the destination.
 * - If `overwrite` is true or the file does not exist, returns `targetPath`.
 * - Otherwise returns a non-colliding variant like `name (1).ext`, `name (2).ext`, etc.
 */
export function resolveConflictFreePath(targetPath: string, overwrite: boolean): string {
  if (overwrite || !fs.existsSync(targetPath)) {
    return targetPath;
  }

  const parsed = path.parse(targetPath);
  let counter = 1;
  while (counter < 10000) {
    const candidate = path.join(parsed.dir, `${parsed.name} (${counter})${parsed.ext}`);
    if (!fs.existsSync(candidate)) {
      return candidate;
    }
    counter += 1;
  }

  throw new Error(`Too many conflicting files for "${targetPath}".`);
}
