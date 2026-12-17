import path from 'node:path';

/** Minimum size in bytes before gzip compression is worthwhile. */
export const MIN_COMPRESS_SIZE_BYTES = 1024;

const ALREADY_COMPRESSED_EXTENSIONS = new Set([
  // Archives & compressed containers
  '.zip',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.zst',
  '.br',
  '.lz4',
  // Video
  '.mp4',
  '.mkv',
  '.avi',
  '.mov',
  '.webm',
  '.m4v',
  // Audio
  '.mp3',
  '.aac',
  '.ogg',
  '.opus',
  '.flac',
  '.m4a',
  // Images
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.avif',
  '.heic',
  // Documents & fonts
  '.pdf',
  '.woff',
  '.woff2',
  '.docx',
  '.xlsx',
  '.pptx',
  '.apk',
  '.jar',
]);

/**
 * Determines whether a file benefits from on-the-fly gzip compression.
 * Skips tiny files (< 1 KB) and formats that are already compressed.
 */
export function shouldCompressFile(fileName: string, fileType: string, size: number): boolean {
  if (size < MIN_COMPRESS_SIZE_BYTES) return false;

  const ext = path.extname(fileName).toLowerCase();
  if (ext && ALREADY_COMPRESSED_EXTENSIONS.has(ext)) {
    return false;
  }

  const lowerType = fileType.toLowerCase();
  if (
    lowerType.startsWith('video/') ||
    lowerType.startsWith('audio/') ||
    (lowerType.startsWith('image/') && !lowerType.includes('svg') && !lowerType.includes('bmp'))
  ) {
    return false;
  }

  return true;
}
