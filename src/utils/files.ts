import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mime from 'mime-types';
import type { FileMetadata, IndexedFile, ScanResult, SelectableEntry } from '../types.js';

function toPosixRelative(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

function detectMimeType(filePath: string): string {
  const detected = mime.lookup(filePath);
  return typeof detected === 'string' ? detected : 'application/octet-stream';
}

/**
 * Scans a file or directory into a LocalSend-compatible file manifest.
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
  let totalSize = 0;
  let counter = 0;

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
      totalSize,
      fileCount: counter,
    };
  }

  if (!rootStat.isDirectory()) {
    throw new Error(`Unsupported file type at path: ${resolvedRoot}`);
  }

  const walk = (currentDir: string) => {
    const dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const stat = fs.statSync(fullPath);
        const innerRel = toPosixRelative(path.relative(resolvedRoot, fullPath));
        const rel = rootName ? `${rootName}/${innerRel}` : innerRel;
        registerFile(fullPath, rel, stat.size);
      }
    }
  };

  walk(resolvedRoot);

  return {
    rootPath: resolvedRoot,
    rootName,
    isDirectory: true,
    files,
    fileMap,
    totalSize,
    fileCount: counter,
  };
}

/**
 * Groups flat LocalSend file records into top-level selectable files and folders.
 * Example: "folder/a.txt" & "folder/sub/b.txt" collapse into a single "folder/" entry.
 */
export function groupFilesIntoEntries(files: Record<string, FileMetadata>): SelectableEntry[] {
  const folderMap = new Map<string, FileMetadata[]>();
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
      });
    } else {
      const folderName = `${normalized.slice(0, slashIndex)}/`;
      const existing = folderMap.get(folderName);
      if (existing) {
        existing.push(file);
      } else {
        folderMap.set(folderName, [file]);
      }
    }
  }

  const folderEntries: SelectableEntry[] = Array.from(folderMap.entries())
    .map(([name, folderFiles]) => ({
      kind: 'folder' as const,
      name,
      totalSize: folderFiles.reduce((sum, item) => sum + item.size, 0),
      fileCount: folderFiles.length,
      files: folderFiles.sort((a, b) => a.fileName.localeCompare(b.fileName)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  topFiles.sort((a, b) => a.name.localeCompare(b.name));

  return [...folderEntries, ...topFiles];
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
    const stream = fs.createReadStream(filePath);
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
