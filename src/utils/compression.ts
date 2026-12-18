import path from 'node:path';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';
import { STREAM_HIGH_WATER_MARK } from '../constants.js';
import type { CompressionCodec } from '../types.js';

/** Minimum size in bytes before streaming compression is worthwhile. */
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
  '.cab',
  '.deb',
  '.rpm',
  '.dmg',
  '.iso',
  // Game asset containers & already-compressed media
  '.pak',
  '.vpk',
  '.bsa',
  '.ba2',
  '.dds',
  '.wem',
  '.bik',
  '.bk2',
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
  // Documents, fonts & packaged archives
  '.pdf',
  '.woff',
  '.woff2',
  '.docx',
  '.xlsx',
  '.pptx',
  '.apk',
  '.jar',
  '.msi',
]);

/**
 * Determines whether a file benefits from on-the-fly streaming compression.
 * Skips tiny files (< 1 KB) and formats that are already compressed (media, archives, game .pak/.vpk).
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

/**
 * Negotiates the fastest mutually supported compression codec from an `Accept-Encoding` header.
 * Prefers Node 24's native Zstandard (`zstd`) over `gzip` (4-6x faster).
 */
export function negotiateCompression(acceptEncodingHeader: string | undefined): CompressionCodec | null {
  if (!acceptEncodingHeader) return null;
  const lower = acceptEncodingHeader.toLowerCase();
  if (lower.includes('zstd') && typeof zlib.createZstdCompress === 'function') {
    return 'zstd';
  }
  if (lower.includes('gzip')) {
    return 'gzip';
  }
  return null;
}

/**
 * Creates a fast streaming compressor for the negotiated codec.
 */
export function createCompressStream(codec: CompressionCodec): Transform {
  if (codec === 'zstd') {
    return zlib.createZstdCompress({
      chunkSize: STREAM_HIGH_WATER_MARK,
      params: {
        // Level 3 is zstd's sweet spot (~300-500 MB/s with strong compression)
        [zlib.constants.ZSTD_c_compressionLevel]: 3,
      },
    });
  }
  return zlib.createGzip({
    chunkSize: STREAM_HIGH_WATER_MARK,
    level: zlib.constants.Z_BEST_SPEED,
  });
}

/**
 * Creates a streaming decompressor matching the server's `Content-Encoding` header.
 */
export function createDecompressStream(contentEncoding: string | undefined): {
  codec: CompressionCodec | null;
  stream: Transform | null;
} {
  const lower = String(contentEncoding ?? '').toLowerCase().trim();
  if (lower === 'zstd') {
    return {
      codec: 'zstd',
      stream: zlib.createZstdDecompress({ chunkSize: STREAM_HIGH_WATER_MARK }),
    };
  }
  if (lower === 'gzip') {
    return {
      codec: 'gzip',
      stream: zlib.createGunzip({ chunkSize: STREAM_HIGH_WATER_MARK }),
    };
  }
  return { codec: null, stream: null };
}
