import type { Readable } from "node:stream";

export interface StorageFileObject {
  name: string;
  size: number;
  is_dir: boolean;
  modified?: string;
  created?: string;
  type?: number;
}

export interface StorageFileInfo extends StorageFileObject {}

export interface StorageDirectoryListing {
  content: StorageFileObject[];
  write: boolean;
  provider?: string;
  nextCursor?: string;
}

export interface StorageSearchEntry {
  parent?: string;
  name: string;
  is_dir: boolean;
  size?: number;
  type?: number;
}

export interface StorageSearchResult {
  content: StorageSearchEntry[];
  total: number;
}

export interface StorageDirectoryEntry {
  name: string;
  parent?: string;
  path?: string;
  modified?: string;
}

export interface StorageListOptions {
  cursor?: string;
  perPage?: number;
  refresh?: boolean;
}

export interface StorageSearchOptions {
  scope?: 0 | 1;
  page?: number;
  perPage?: number;
}

export interface StorageTransferOptions {
  overwrite?: boolean;
  skipExisting?: boolean;
  merge?: boolean;
}

export interface StorageUploadOptions {
  length: number;
  overwrite?: boolean;
  sha256?: string;
  signal?: AbortSignal;
}

export interface StorageDownloadOptions {
  range?: string;
  signal?: AbortSignal;
}

export interface StorageDownload {
  status: number;
  contentLength?: string;
  contentRange?: string;
  contentType?: string;
  etag?: string;
  lastModified?: string;
  body: Readable;
}

export interface StorageBackend {
  listFiles(storagePath: string): Promise<StorageFileObject[]>;
  listDirectory(
    storagePath: string,
    options?: StorageListOptions,
  ): Promise<StorageDirectoryListing>;
  getInfo(storagePath: string): Promise<StorageFileInfo>;
  listDirectories(storagePath: string): Promise<StorageDirectoryEntry[]>;
  listFilePaths(storagePath: string): Promise<string[]>;
  copyFile(
    sourcePath: string,
    destPath: string,
    options?: { overwrite?: boolean },
  ): Promise<void>;
  deleteFile(path: string): Promise<void>;
  search(
    parentPath: string,
    keywords: string,
    options?: StorageSearchOptions,
  ): Promise<StorageSearchResult>;
  rename(storagePath: string, name: string, overwrite?: boolean): Promise<void>;
  move(
    srcDir: string,
    dstDir: string,
    names: string[],
    options?: StorageTransferOptions,
  ): Promise<void>;
  copy(
    srcDir: string,
    dstDir: string,
    names: string[],
    options?: StorageTransferOptions,
  ): Promise<void>;
  remove(dir: string, names: string[]): Promise<number>;
  upload(storagePath: string, source: Readable, options: StorageUploadOptions): Promise<void>;
  readRange(storagePath: string, position: number, length: number): Promise<Buffer>;
  download(storagePath: string, options?: StorageDownloadOptions): Promise<StorageDownload>;
  getSiteUrl(): Promise<string>;
}

export class StorageError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly upstreamCode?: string,
  ) {
    super(message);
    this.name = "StorageError";
  }
}
