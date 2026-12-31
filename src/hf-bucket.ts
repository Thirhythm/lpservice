import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  joinStoragePath,
  normalizeStoragePath,
  parentStoragePath,
} from "./paths.js";
import { S3Client, S3Error, type S3ObjectSummary } from "./s3-client.js";
import {
  StorageError,
  type StorageBackend,
  type StorageDirectoryEntry,
  type StorageDirectoryListing,
  type StorageDownload,
  type StorageDownloadOptions,
  type StorageFileInfo,
  type StorageFileObject,
  type StorageListOptions,
  type StorageSearchEntry,
  type StorageSearchOptions,
  type StorageSearchResult,
  type StorageTransferOptions,
  type StorageUploadOptions,
} from "./storage.js";

const PROVIDER = "huggingface";
const DEFAULT_MULTIPART_THRESHOLD = 256 * 1024 * 1024;
const DEFAULT_PART_SIZE = 256 * 1024 * 1024;
const MAX_LIST_KEYS = 1000;
const DEFAULT_PER_PAGE = 100;
const MAX_CURSOR_LENGTH = 2048;
const CURSOR_PATTERN = /^[A-Za-z0-9+/=_-]+$/;
const DEFAULT_LIST_CACHE_TTL_MS = 10_000;
const MAX_LIST_CACHE_ENTRIES = 500;
const MAX_SEARCH_OBJECTS = 50_000;
const MAX_MULTIPART_PARTS = 10_000;

export interface HfBucketStorageOptions {
  client: S3Client;
  publicUrl?: string;
  multipartThresholdBytes?: number;
  multipartPartSizeBytes?: number;
  listCacheTtlMs?: number;
}

type PathKind = "file" | "dir";

interface ListCacheEntry {
  expiresAt: number;
  value: unknown;
}

export class HfBucketStorage implements StorageBackend {
  private readonly client: S3Client;
  private readonly publicUrl?: string;
  private readonly multipartThresholdBytes: number;
  private readonly multipartPartSizeBytes: number;
  private readonly listCacheTtlMs: number;
  private readonly listCache = new Map<string, ListCacheEntry>();
  private readonly keyLocks = new Map<string, Promise<void>>();

  constructor(options: HfBucketStorageOptions) {
    this.client = options.client;
    this.publicUrl = options.publicUrl;
    this.multipartThresholdBytes =
      options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD;
    this.multipartPartSizeBytes = options.multipartPartSizeBytes ?? DEFAULT_PART_SIZE;
    this.listCacheTtlMs = options.listCacheTtlMs ?? DEFAULT_LIST_CACHE_TTL_MS;
  }

  async listFiles(storagePath: string): Promise<StorageFileObject[]> {
    const prefix = dirPrefix(storagePath);
    const { objects, prefixes } = await this.listAll({ prefix, delimiter: "/" });
    return buildEntries(prefix, objects, prefixes);
  }

  async listDirectory(
    storagePath: string,
    options: StorageListOptions = {},
  ): Promise<StorageDirectoryListing> {
    const normalized = normalizeStoragePath(storagePath);
    const prefix = dirPrefix(normalized);
    const perPage = normalizePerPage(options.perPage);
    const cursor = normalizeCursor(options.cursor);
    const cacheKey = `list:${prefix}:${cursor ?? ""}:${perPage}`;
    if (!options.refresh) {
      const cached = this.cacheGet<StorageDirectoryListing>(cacheKey);
      if (cached) return cached;
    }

    const page = await this.client.listObjectsV2({
      prefix,
      delimiter: "/",
      continuationToken: cursor,
      maxKeys: perPage,
    });
    const result: StorageDirectoryListing = {
      content: buildEntries(prefix, page.objects, page.prefixes),
      write: true,
      provider: PROVIDER,
      ...(page.nextContinuationToken ? { nextCursor: page.nextContinuationToken } : {}),
    };
    this.cacheSet(cacheKey, result);
    return result;
  }

  async getInfo(storagePath: string): Promise<StorageFileInfo> {
    const normalized = normalizeStoragePath(storagePath);
    const key = toKey(normalized);
    if (key === "") {
      return { name: "", size: 0, is_dir: true, modified: "", created: "", type: 1 };
    }

    try {
      const head = await this.client.headObject(key);
      return {
        name: basename(normalized),
        size: head.size,
        is_dir: false,
        modified: toIsoDate(head.lastModified),
        created: "",
        type: 0,
      };
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }

    const listing = await this.client.listObjectsV2({
      prefix: `${key}/`,
      maxKeys: 1,
    });
    if (listing.objects.length > 0 || listing.prefixes.length > 0) {
      return {
        name: basename(normalized),
        size: 0,
        is_dir: true,
        modified: "",
        created: "",
        type: 1,
      };
    }
    throw new StorageError(`storage path not found: ${normalized}`, 404);
  }

  async listDirectories(storagePath: string): Promise<StorageDirectoryEntry[]> {
    const root = normalizeStoragePath(storagePath);
    const cacheKey = `dirs:${root}`;
    const cached = this.cacheGet<StorageDirectoryEntry[]>(cacheKey);
    if (cached) return cached;

    const { prefixes } = await this.listAll({
      prefix: dirPrefix(root),
      delimiter: "/",
    });
    const directories: StorageDirectoryEntry[] = [];
    const seen = new Set<string>();
    for (const prefix of prefixes) {
      const full = `/${prefix.replace(/\/+$/, "")}`;
      if (full === root || seen.has(full)) continue;
      seen.add(full);
      directories.push({
        name: basename(full),
        parent: parentStoragePath(full),
        modified: "",
      });
    }
    this.cacheSet(cacheKey, directories);
    return directories;
  }

  async listFilePaths(storagePath: string): Promise<string[]> {
    const normalized = normalizeStoragePath(storagePath);
    const keys = await this.listAllKeys(dirPrefix(normalized));
    return keys.map((key) => `/${key}`);
  }

  async copyFile(
    sourcePath: string,
    destPath: string,
    options: { overwrite?: boolean } = {},
  ): Promise<void> {
    const source = normalizeStoragePath(sourcePath);
    const dest = normalizeStoragePath(destPath);
    const sourceKey = toKey(source);
    const destKey = toKey(dest);
    if (sourceKey === "" || destKey === "") {
      throw new StorageError("copy source and destination must point to files", 400);
    }
    this.invalidateListCache();
    if (!(options.overwrite ?? false) && (await this.keyExists(destKey))) {
      throw new StorageError(`destination already exists: ${dest}`, 409);
    }
    await this.client.copyObject(sourceKey, destKey);
    this.invalidateListCache();
  }

  async deleteFile(storagePath: string): Promise<void> {
    const key = toKey(storagePath);
    if (key === "") {
      throw new StorageError("delete path must point to a file", 400);
    }
    this.invalidateListCache();
    await this.client.deleteObject(key);
    this.invalidateListCache();
  }

  async search(
    parentPath: string,
    keywords: string,
    options: StorageSearchOptions = {},
  ): Promise<StorageSearchResult> {
    const parent = normalizeStoragePath(parentPath);
    const needle = keywords.toLowerCase();
    const matches: StorageSearchEntry[] = [];

    if (options.scope === 1) {
      const prefix = dirPrefix(parent);
      const { objects } = await this.listAll({ prefix, maxObjects: MAX_SEARCH_OBJECTS });
      const seenDirs = new Set<string>();

      for (const object of objects) {
        const full = `/${object.key}`;
        const name = basename(full);
        const itemParent = parentStoragePath(full);
        if (name.toLowerCase().includes(needle)) {
          matches.push({
            parent: itemParent,
            name,
            is_dir: false,
            size: object.size,
            type: 0,
          });
        }

        const relative = full.slice(parent === "/" ? 1 : parent.length + 1);
        const segments = relative.split("/");
        for (let index = 1; index < segments.length; index += 1) {
          const dirName = segments[index - 1] as string;
          if (!dirName.toLowerCase().includes(needle)) continue;
          const dirPath = joinStoragePath(parent, segments.slice(0, index).join("/"));
          if (seenDirs.has(dirPath)) continue;
          seenDirs.add(dirPath);
          matches.push({
            parent: parentStoragePath(dirPath),
            name: dirName,
            is_dir: true,
            size: 0,
            type: 1,
          });
        }
      }
    } else {
      const entries = await this.listFiles(parent);
      for (const entry of entries) {
        if (!entry.name.toLowerCase().includes(needle)) continue;
        matches.push({
          parent,
          name: entry.name,
          is_dir: entry.is_dir,
          size: entry.size,
          type: entry.is_dir ? 1 : 0,
        });
      }
    }

    const page = Math.max(1, options.page ?? 1);
    const perPage = Math.max(1, options.perPage ?? 30);
    const start = (page - 1) * perPage;
    return { content: matches.slice(start, start + perPage), total: matches.length };
  }

  async rename(storagePath: string, name: string, overwrite = false): Promise<void> {
    const source = normalizeStoragePath(storagePath);
    const dest = joinStoragePath(parentStoragePath(source), name);
    if (source === dest) return;
    this.invalidateListCache();

    const kind = await this.statKind(source);
    if (!kind) throw new StorageError(`storage path not found: ${source}`, 404);
    const sourceKey = toKey(source);
    const destKey = toKey(dest);

    if (kind === "file") {
      if (!overwrite && (await this.keyExists(destKey))) {
        throw new StorageError(`destination already exists: ${dest}`, 409);
      }
      await this.client.copyObject(sourceKey, destKey);
      await this.client.deleteObject(sourceKey);
      this.invalidateListCache();
      return;
    }

    const sourcePrefix = `${sourceKey}/`;
    const destPrefix = `${destKey}/`;
    const keys = await this.listAllKeys(sourcePrefix);
    if (keys.length === 0) throw new StorageError(`storage path not found: ${source}`, 404);

    if (!overwrite) {
      for (const key of keys) {
        const target = `${destPrefix}${key.slice(sourcePrefix.length)}`;
        if (await this.keyExists(target)) {
          throw new StorageError(`destination already exists: ${dest}`, 409);
        }
      }
    }
    for (const key of keys) {
      const target = `${destPrefix}${key.slice(sourcePrefix.length)}`;
      await this.client.copyObject(key, target);
    }
    await this.client.deleteObjects(keys);
    this.invalidateListCache();
  }

  async move(
    srcDir: string,
    dstDir: string,
    names: string[],
    options: StorageTransferOptions = {},
  ): Promise<void> {
    await this.transfer("move", srcDir, dstDir, names, options);
  }

  async copy(
    srcDir: string,
    dstDir: string,
    names: string[],
    options: StorageTransferOptions = {},
  ): Promise<void> {
    await this.transfer("copy", srcDir, dstDir, names, options);
  }

  async remove(dir: string, names: string[]): Promise<number> {
    this.invalidateListCache();
    let count = 0;
    for (const name of names) {
      const source = joinStoragePath(dir, name);
      const kind = await this.statKind(source);
      if (!kind) continue;
      count += 1;
      if (kind === "file") {
        await this.client.deleteObject(toKey(source));
        continue;
      }
      const keys = await this.listAllKeys(`${toKey(source)}/`);
      await this.client.deleteObjects(keys);
    }
    this.invalidateListCache();
    return count;
  }

  async upload(
    storagePath: string,
    source: Readable,
    options: StorageUploadOptions,
  ): Promise<void> {
    const normalized = normalizeStoragePath(storagePath);
    const key = toKey(normalized);
    if (key === "") {
      throw new StorageError("upload path must point to a file", 400);
    }
    const length = options.length;
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new StorageError("upload length is invalid", 411);
    }
    const overwrite = options.overwrite ?? false;

    await this.withKeyLock(key, async () => {
      this.invalidateListCache();

      if (!overwrite) {
        if (await this.keyExists(key)) {
          throw new StorageError(`destination already exists: ${normalized}`, 409);
        }
        const listing = await this.client.listObjectsV2({ prefix: `${key}/`, maxKeys: 1 });
        if (listing.objects.length > 0 || listing.prefixes.length > 0) {
          throw new StorageError(`destination already exists: ${normalized}`, 409);
        }
      }

      if (length <= this.multipartThresholdBytes) {
        if (length === 0) {
          await this.client.putObject(key, Buffer.alloc(0), {
            contentLength: 0,
            ifNoneMatch: overwrite ? undefined : "*",
            signal: options.signal,
          });
          this.invalidateListCache();
          return;
        }
        await this.client.putObject(key, source, {
          contentLength: length,
          ifNoneMatch: overwrite ? undefined : "*",
          signal: options.signal,
        });
        this.invalidateListCache();
        return;
      }

      await this.multipartUpload(normalized, key, source, length, overwrite, options.signal);
      this.invalidateListCache();
    });
  }

  private async withKeyLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.keyLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => gate);
    this.keyLocks.set(key, next);
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.keyLocks.get(key) === next) {
        this.keyLocks.delete(key);
      }
    }
  }

  async readRange(storagePath: string, position: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    const key = toKey(storagePath);
    const response = await this.client.getObject(key, {
      range: `bytes=${position}-${position + length - 1}`,
    });
    const data = Buffer.from(await response.arrayBuffer());
    if (response.status === 200 && position > 0) {
      return data.subarray(position, position + length);
    }
    return data;
  }

  async download(
    storagePath: string,
    options: StorageDownloadOptions = {},
  ): Promise<StorageDownload> {
    const key = toKey(storagePath);
    const response = await this.client.getObject(key, {
      range: options.range,
      signal: options.signal,
      timeoutMs: 0,
    });
    const headers = response.headers;
    const body = response.body
      ? Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
      : Readable.from([]);
    return {
      status: response.status,
      contentLength: headers.get("content-length") ?? undefined,
      contentRange: headers.get("content-range") ?? undefined,
      contentType: headers.get("content-type") ?? undefined,
      etag: headers.get("etag") ?? undefined,
      lastModified: headers.get("last-modified") ?? undefined,
      body,
    };
  }

  async getSiteUrl(): Promise<string> {
    return this.publicUrl ?? "";
  }

  private async transfer(
    kind: "move" | "copy",
    srcDir: string,
    dstDir: string,
    names: string[],
    options: StorageTransferOptions,
  ): Promise<void> {
    const overwrite = options.overwrite ?? false;
    const skipExisting = options.skipExisting ?? false;
    const merge = options.merge ?? false;
    this.invalidateListCache();

    for (const name of names) {
      const source = joinStoragePath(srcDir, name);
      const dest = joinStoragePath(dstDir, name);
      const sourceKind = await this.statKind(source);
      if (!sourceKind) throw new StorageError(`storage path not found: ${source}`, 404);

      if (sourceKind === "file") {
        const sourceKey = toKey(source);
        const destKey = toKey(dest);
        if (await this.keyExists(destKey)) {
          if (skipExisting) continue;
          if (!overwrite && !merge) {
            throw new StorageError(`destination already exists: ${dest}`, 409);
          }
        }
        await this.client.copyObject(sourceKey, destKey);
        if (kind === "move") await this.client.deleteObject(sourceKey);
        continue;
      }

      const sourcePrefix = `${toKey(source)}/`;
      const destPrefix = `${toKey(dest)}/`;
      const keys = await this.listAllKeys(sourcePrefix);
      if (keys.length === 0) continue;

      const pairs: Array<{ sourceKey: string; destKey: string }> = [];
      for (const sourceKey of keys) {
        const destKey = `${destPrefix}${sourceKey.slice(sourcePrefix.length)}`;
        if (await this.keyExists(destKey)) {
          if (skipExisting) continue;
          if (!overwrite && !merge) {
            throw new StorageError(`destination already exists: ${dest}`, 409);
          }
        }
        pairs.push({ sourceKey, destKey });
      }

      for (const pair of pairs) {
        await this.client.copyObject(pair.sourceKey, pair.destKey);
      }
      if (kind === "move") {
        await this.client.deleteObjects(pairs.map((pair) => pair.sourceKey));
      }
    }
    this.invalidateListCache();
  }

  private async multipartUpload(
    normalizedPath: string,
    key: string,
    source: Readable,
    length: number,
    overwrite: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const tempDirectory = await mkdtemp(path.join(tmpdir(), "lpservice-mpu-"));
    let uploadId: string | undefined;
    let completed = false;
    try {
      uploadId = await this.client.createMultipartUpload(key);
      const reader = new SourceReader(source);
      const parts: Array<{ partNumber: number; etag: string }> = [];
      let received = 0;

      for (let partNumber = 1; ; partNumber += 1) {
        if (partNumber > MAX_MULTIPART_PARTS) {
          throw new StorageError("upload requires too many multipart parts", 413);
        }
        signal?.throwIfAborted();
        const partFile = path.join(tempDirectory, `part-${partNumber}`);
        const partLength = await reader.readPart(partFile, this.multipartPartSizeBytes);
        if (partLength === 0) break;
        received += partLength;
        if (received > length) {
          throw new StorageError(
            `upload stream exceeded the declared length of ${length} bytes`,
            400,
          );
        }
        const etag = await this.client.uploadPart(
          key,
          uploadId,
          partNumber,
          createReadStream(partFile),
          partLength,
          { signal },
        );
        parts.push({ partNumber, etag });
        await rm(partFile, { force: true });
      }

      if (received !== length) {
        throw new StorageError(
          `upload stream ended after ${received} bytes, expected ${length}`,
          400,
        );
      }
      if (!overwrite && (await this.keyExists(key))) {
        throw new StorageError(`destination already exists: ${normalizedPath}`, 409);
      }
      await this.client.completeMultipartUpload(key, uploadId, parts);
      completed = true;
    } catch (error) {
      if (uploadId && !completed) {
        await this.client.abortMultipartUpload(key, uploadId).catch(() => undefined);
      }
      if (error instanceof S3Error || error instanceof StorageError) throw error;
      if (isAbortError(error)) {
        throw new StorageError("upload was aborted", 499);
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new StorageError(`multipart upload failed: ${reason}`, 502);
    } finally {
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private cacheGet<T>(key: string): T | undefined {
    if (this.listCacheTtlMs <= 0) return undefined;
    const entry = this.listCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.listCache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  private cacheSet(key: string, value: unknown): void {
    if (this.listCacheTtlMs <= 0) return;
    if (this.listCache.size >= MAX_LIST_CACHE_ENTRIES) {
      const now = Date.now();
      for (const [entryKey, entry] of this.listCache) {
        if (entry.expiresAt <= now) this.listCache.delete(entryKey);
      }
      if (this.listCache.size >= MAX_LIST_CACHE_ENTRIES) this.listCache.clear();
    }
    this.listCache.set(key, { expiresAt: Date.now() + this.listCacheTtlMs, value });
  }

  private invalidateListCache(): void {
    this.listCache.clear();
  }

  private async statKind(storagePath: string): Promise<PathKind | null> {
    const normalized = normalizeStoragePath(storagePath);
    const key = toKey(normalized);
    if (key === "") return "dir";
    try {
      await this.client.headObject(key);
      return "file";
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const listing = await this.client.listObjectsV2({ prefix: `${key}/`, maxKeys: 1 });
    return listing.objects.length > 0 || listing.prefixes.length > 0 ? "dir" : null;
  }

  private async keyExists(key: string): Promise<boolean> {
    try {
      await this.client.headObject(key);
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  private async listAllKeys(prefix: string): Promise<string[]> {
    const { objects } = await this.listAll({ prefix });
    return objects.map((object) => object.key);
  }

  private async listAll(options: {
    prefix: string;
    delimiter?: string;
    maxObjects?: number;
  }): Promise<{ objects: S3ObjectSummary[]; prefixes: string[] }> {
    const objects: S3ObjectSummary[] = [];
    const prefixes: string[] = [];
    let token: string | undefined;

    do {
      const page = await this.client.listObjectsV2({
        prefix: options.prefix,
        delimiter: options.delimiter,
        continuationToken: token,
        maxKeys: MAX_LIST_KEYS,
      });
      objects.push(...page.objects);
      prefixes.push(...page.prefixes);
      token = page.nextContinuationToken;
      if (options.maxObjects !== undefined && objects.length >= options.maxObjects) break;
    } while (token);

    if (options.maxObjects !== undefined && objects.length > options.maxObjects) {
      objects.length = options.maxObjects;
    }
    return { objects, prefixes };
  }
}

class SourceReader {
  private readonly iterator: AsyncIterator<unknown>;
  private readonly pending: Buffer[] = [];
  private ended = false;

  constructor(source: Readable) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async readPart(filePath: string, maxBytes: number): Promise<number> {
    const handle = await open(filePath, "w");
    let written = 0;
    try {
      while (written < maxBytes) {
        let chunk = this.pending.shift();
        if (!chunk) {
          if (this.ended) break;
          const next = await this.iterator.next();
          if (next.done) {
            this.ended = true;
            break;
          }
          const value = next.value;
          chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
        }
        if (chunk.length === 0) continue;
        const room = maxBytes - written;
        if (chunk.length > room) {
          this.pending.unshift(chunk.subarray(room));
          chunk = chunk.subarray(0, room);
        }
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(
            chunk,
            offset,
            chunk.length - offset,
          );
          offset += bytesWritten;
        }
        written += chunk.length;
      }
    } finally {
      await handle.close();
    }
    return written;
  }
}

function normalizePerPage(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_PER_PAGE;
  return Math.min(MAX_LIST_KEYS, Math.max(1, Math.floor(value)));
}

function normalizeCursor(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_CURSOR_LENGTH ||
    !CURSOR_PATTERN.test(value)
  ) {
    throw new StorageError("cursor is invalid", 400);
  }
  return value;
}

function dirPrefix(storagePath: string): string {
  const key = toKey(storagePath);
  return key === "" ? "" : `${key}/`;
}

function toKey(storagePath: string): string {
  const normalized = normalizeStoragePath(storagePath);
  if (normalized === "/") return "";
  const key = normalized.slice(1);
  if (key.endsWith("/") || key.includes("//") || key.includes("\\") || key.includes("\0")) {
    throw new StorageError(`invalid object key: ${storagePath}`, 400);
  }
  if (key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new StorageError(`invalid object key: ${storagePath}`, 400);
  }
  return key;
}

function basename(storagePath: string): string {
  const normalized = normalizeStoragePath(storagePath);
  if (normalized === "/") return "";
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function buildEntries(
  prefix: string,
  objects: S3ObjectSummary[],
  prefixes: string[],
): StorageFileObject[] {
  const entries: StorageFileObject[] = [];
  for (const commonPrefix of prefixes) {
    const name = commonPrefix.slice(prefix.length).replace(/\/+$/, "");
    if (name === "") continue;
    entries.push({
      name,
      size: 0,
      is_dir: true,
      modified: "",
      created: "",
      type: 1,
    });
  }
  for (const object of objects) {
    const name = object.key.slice(prefix.length);
    if (name === "" || name.includes("/")) continue;
    entries.push({
      name,
      size: object.size,
      is_dir: false,
      modified: object.lastModified,
      created: "",
      type: 0,
    });
  }
  entries.sort((left, right) => {
    if (left.is_dir !== right.is_dir) return left.is_dir ? -1 : 1;
    return left.name.localeCompare(right.name, "zh-CN");
  });
  return entries;
}

function toIsoDate(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function isNotFound(error: unknown): boolean {
  return error instanceof StorageError && error.status === 404;
}

function isAbortError(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    ((error as { name?: unknown }).name === "AbortError" ||
      (error as { code?: unknown }).code === "ABORT_ERR")
  );
}
