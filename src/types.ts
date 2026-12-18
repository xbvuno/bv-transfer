export interface DeviceInfo {
  alias: string;
  version: string;
  deviceModel: string;
  deviceType: 'mobile' | 'desktop' | 'web' | 'headless' | 'server';
  fingerprint: string;
  port: number;
  protocol: 'http' | 'https';
  download: boolean;
}

export interface MulticastAnnouncement extends DeviceInfo {
  announce?: boolean;
}

export interface FileMetadata {
  id: string;
  fileName: string;
  size: number;
  fileType: string;
}

export interface IndexedFile {
  metadata: FileMetadata;
  absolutePath: string;
}

export interface ScanResult {
  rootPath: string;
  rootName: string;
  isDirectory: boolean;
  files: Record<string, FileMetadata>;
  fileMap: Map<string, IndexedFile>;
  emptyDirs: string[];
  totalSize: number;
  fileCount: number;
}

export interface PrepareDownloadResponse {
  sessionId: string;
  info: DeviceInfo;
  files: Record<string, FileMetadata>;
  emptyDirs?: string[];
}

export interface FolderDigestResponse {
  folderName: string;
  digest: string;
  fileCount: number;
  emptyDirCount: number;
  hashes: Record<string, string>;
  emptyDirs: string[];
}

export interface SelectableEntry {
  kind: 'file' | 'folder';
  /** Display name (folders include a trailing '/') */
  name: string;
  totalSize: number;
  fileCount: number;
  files: FileMetadata[];
  emptyDirs: string[];
}

export interface DiscoveredPeer {
  ip: string;
  port: number;
  info: DeviceInfo;
}

export interface DiscoveredHost {
  ip: string;
  port: number;
  protocol: 'http' | 'https';
  serverPrefersCompress?: boolean;
  serverPrefersTar?: boolean;
  info: DeviceInfo;
  sessionId: string;
  files: Record<string, FileMetadata>;
  emptyDirs: string[];
  entries: SelectableEntry[];
}

export interface ServeOptions {
  targetPath: string;
  port?: number;
  strictPort?: boolean;
  alias?: string;
  pin?: string;
  https?: boolean;
  compress?: boolean;
  tar?: boolean;
  multicastPort?: number;
  enableDiscovery?: boolean;
  onDownload?: (event: DownloadEvent) => void;
  onDownloadProgress?: (event: DownloadProgressEvent) => void;
}

export type CompressionCodec = 'zstd' | 'gzip';

export interface DownloadEvent {
  clientIp: string;
  fileName: string;
  size: number;
  compressed?: boolean;
  codec?: CompressionCodec;
}

export interface DownloadProgressEvent {
  transferId: string;
  clientIp: string;
  fileName: string;
  sentBytes: number;
  totalBytes: number;
  percent: number;
  compressed?: boolean;
  codec?: CompressionCodec;
  done: boolean;
}

export interface GetOptions {
  destination: string;
  from?: string;
  timeout?: number;
  pin?: string;
  https?: boolean;
  compress?: boolean;
  tar?: boolean;
  overwrite?: boolean;
  concurrency?: number;
}
