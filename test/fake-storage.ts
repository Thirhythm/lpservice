import { Readable } from "node:stream";
import {
  joinStoragePath,
  normalizeStoragePath,
  parentStoragePath,
} from "../src/paths.js";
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
} from "../src/storage.js";

interface FakeObject {
  data: Buffer;
  modified: string;
}

export class FakeStorage implements StorageBackend {
  objects = new Map<string, FakeObject>();
  calls: Array<{ name: string; args: unknown[] }> = [];
  uploads: Array<{ path: string; body: string; options: StorageUploadOptions }> = [];
  removals: Array<{ dir: string; names: string[] }> = [];
  lastPath = "";
  lastList: { path: string; options?: StorageListOptions } | null = null;
  lastSearch: { parent: string; keywords: string; options?: StorageSearchOptions } | null = null;

  constructor(public siteUrl = "https://pan.example.com") {}

  put(storagePath: string, data: Buffer | string, modified = "2026-01-01T00:00:00.000Z"): void {
    this.objects.set(normalizeStoragePath(storagePath), {
      data: Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"),
      modified,
    });
  }

  get(storagePath: string): FakeObject | undefined {
    return this.objects.get(normalizeStoragePath(storagePath));
  }

  async listFiles(storagePath: string): Promise<StorageFileObject[]> {
    const normalized = normalizeStoragePath(storagePath);
    this.lastPath = normalized;
    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    const files: StorageFileObject[] = [];
    const directories = new Set<string>();

    for (const [key, object] of this.objects) {
      if (!key.startsWith(prefix)) continue;
      const remainder = key.slice(prefix.length);
      if (remainder === "") continue;
      const slash = remainder.indexOf("/");
      if (slash === -1) {
        files.push({
          name: remainder,
          size: object.data.length,
          is_dir: false,
          modified: object.modified,
          created: "",
          type: 0,
        });
      } else {
        directories.add(remainder.slice(0, slash));
      }
    }

    const entries: StorageFileObject[] = [
      ...[...directories].map((name) => ({
        name,
        size: 0,
        is_dir: true,
        modified: "",
        created: "",
        type: 1,
      })),
      ...files,
    ];
    entries.sort((left, right) => {
      if (left.is_dir !== right.is_dir) return left.is_dir ? -1 : 1;
      return left.name.localeCompare(right.name, "zh-CN");
    });
    return entries;
  }

  async listDirectory(
    storagePath: string,
    options: StorageListOptions = {},
  ): Promise<StorageDirectoryListing> {
    const normalized = normalizeStoragePath(storagePath);
    this.lastList = { path: normalized, options };
    const entries = await this.listFiles(storagePath);
    const perPage =
      typeof options.perPage === "number" && Number.isFinite(options.perPage)
        ? Math.min(1000, Math.max(1, Math.floor(options.perPage)))
        : 100;
    const start = parseCursor(options.cursor);
    const content = entries.slice(start, start + perPage);
    const next = start + content.length;
    const result: StorageDirectoryListing = { content, write: true, provider: "huggingface" };
    if (next < entries.length) result.nextCursor = String(next);
    return result;
  }

  async getInfo(storagePath: string): Promise<StorageFileInfo> {
    const normalized = normalizeStoragePath(storagePath);
    this.calls.push({ name: "getInfo", args: [normalized] });
    const object = this.objects.get(normalized);
    if (object) {
      return {
        name: basename(normalized),
        size: object.data.length,
        is_dir: false,
        modified: object.modified,
        created: "",
        type: 0,
      };
    }
    if (this.hasChildren(normalized)) {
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
    const normalized = normalizeStoragePath(storagePath);
    this.calls.push({ name: "listDirectories", args: [normalized] });
    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    const names = new Set<string>();
    for (const key of this.objects.keys()) {
      if (!key.startsWith(prefix)) continue;
      const remainder = key.slice(prefix.length);
      const slash = remainder.indexOf("/");
      if (slash === -1) continue;
      names.add(remainder.slice(0, slash));
    }
    return [...names]
      .sort()
      .map((name) => ({
        name,
        parent: normalized,
        modified: "",
      }));
  }

  async listFilePaths(storagePath: string): Promise<string[]> {
    const normalized = normalizeStoragePath(storagePath);
    this.calls.push({ name: "listFilePaths", args: [normalized] });
    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  async copyFile(
    sourcePath: string,
    destPath: string,
    options: { overwrite?: boolean } = {},
  ): Promise<void> {
    const source = normalizeStoragePath(sourcePath);
    const dest = normalizeStoragePath(destPath);
    this.calls.push({ name: "copyFile", args: [source, dest, options] });
    const object = this.objects.get(source);
    if (!object) throw new StorageError(`storage path not found: ${source}`, 404);
    if (!(options.overwrite ?? false) && this.objects.has(dest)) {
      throw new StorageError(`destination already exists: ${dest}`, 409);
    }
    this.objects.set(dest, { data: Buffer.from(object.data), modified: object.modified });
  }

  async deleteFile(storagePath: string): Promise<void> {
    const normalized = normalizeStoragePath(storagePath);
    this.calls.push({ name: "deleteFile", args: [normalized] });
    this.objects.delete(normalized);
  }

  async search(
    parentPath: string,
    keywords: string,
    options: StorageSearchOptions = {},
  ): Promise<StorageSearchResult> {
    const parent = normalizeStoragePath(parentPath);
    this.lastSearch = { parent, keywords, options };
    const needle = keywords.toLowerCase();
    const matches: StorageSearchEntry[] = [];

    if (options.scope === 1) {
      const prefix = parent === "/" ? "/" : `${parent}/`;
      for (const [key, object] of this.objects) {
        if (!key.startsWith(prefix)) continue;
        const name = basename(key);
        if (!name.toLowerCase().includes(needle)) continue;
        matches.push({
          parent: parentStoragePath(key),
          name,
          is_dir: false,
          size: object.data.length,
          type: 0,
        });
      }
    } else {
      for (const entry of await this.listFiles(parent)) {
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
    this.calls.push({ name: "rename", args: [source, name, overwrite] });
    const keys = this.keysUnder(source);
    if (keys.length === 0) throw new StorageError(`storage path not found: ${source}`, 404);
    if (!overwrite) {
      for (const key of keys) {
        const target = `${dest}${key.slice(source.length)}`;
        if (this.objects.has(target)) {
          throw new StorageError(`destination already exists: ${dest}`, 409);
        }
      }
    }
    for (const key of keys) {
      const target = `${dest}${key.slice(source.length)}`;
      const object = this.objects.get(key) as FakeObject;
      this.objects.set(target, { data: object.data, modified: object.modified });
      this.objects.delete(key);
    }
  }

  async move(
    srcDir: string,
    dstDir: string,
    names: string[],
    options: StorageTransferOptions = {},
  ): Promise<void> {
    this.calls.push({ name: "move", args: [srcDir, dstDir, names, options] });
    this.transfer(srcDir, dstDir, names, options, true);
  }

  async copy(
    srcDir: string,
    dstDir: string,
    names: string[],
    options: StorageTransferOptions = {},
  ): Promise<void> {
    this.calls.push({ name: "copy", args: [srcDir, dstDir, names, options] });
    this.transfer(srcDir, dstDir, names, options, false);
  }

  async remove(dir: string, names: string[]): Promise<number> {
    const normalized = normalizeStoragePath(dir);
    this.calls.push({ name: "remove", args: [normalized, names] });
    this.removals.push({ dir: normalized, names });
    let count = 0;
    for (const name of names) {
      const source = joinStoragePath(normalized, name);
      const keys = this.keysUnder(source);
      if (keys.length === 0) continue;
      count += 1;
      for (const key of keys) this.objects.delete(key);
    }
    return count;
  }

  async upload(
    storagePath: string,
    source: Readable,
    options: StorageUploadOptions,
  ): Promise<void> {
    const normalized = normalizeStoragePath(storagePath);
    if (!(options.overwrite ?? false) && this.objects.has(normalized)) {
      throw new StorageError(`destination already exists: ${normalized}`, 409);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of source) chunks.push(Buffer.from(chunk as Buffer));
    const data = Buffer.concat(chunks);
    this.objects.set(normalized, { data, modified: new Date().toISOString() });
    this.uploads.push({ path: normalized, body: data.toString("utf8"), options });
  }

  async readRange(storagePath: string, position: number, length: number): Promise<Buffer> {
    const object = this.objects.get(normalizeStoragePath(storagePath));
    if (!object) throw new StorageError(`storage path not found: ${storagePath}`, 404);
    return object.data.subarray(position, position + length);
  }

  async download(
    storagePath: string,
    options: StorageDownloadOptions = {},
  ): Promise<StorageDownload> {
    const object = this.objects.get(normalizeStoragePath(storagePath));
    if (!object) throw new StorageError(`storage path not found: ${storagePath}`, 404);
    let data = object.data;
    let status = 200;
    let contentRange: string | undefined;
    if (options.range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(options.range.trim());
      if (!match) throw new StorageError("invalid range", 416);
      const start = Number(match[1]);
      const end = match[2] === "" ? data.length - 1 : Math.min(Number(match[2]), data.length - 1);
      if (start > end || start >= data.length) throw new StorageError("range not satisfiable", 416);
      data = data.subarray(start, end + 1);
      status = 206;
      contentRange = `bytes ${start}-${end}/${object.data.length}`;
    }
    return {
      status,
      contentLength: String(data.length),
      contentRange,
      contentType: "application/octet-stream",
      etag: '"fake-etag"',
      lastModified: object.modified,
      body: Readable.from([data]),
    };
  }

  async getSiteUrl(): Promise<string> {
    return this.siteUrl;
  }

  private transfer(
    srcDir: string,
    dstDir: string,
    names: string[],
    options: StorageTransferOptions,
    move: boolean,
  ): void {
    const overwrite = options.overwrite ?? false;
    const skipExisting = options.skipExisting ?? false;
    const merge = options.merge ?? false;

    for (const name of names) {
      const source = joinStoragePath(srcDir, name);
      const dest = joinStoragePath(dstDir, name);
      const keys = this.keysUnder(source);
      if (keys.length === 0) throw new StorageError(`storage path not found: ${source}`, 404);

      for (const key of keys) {
        const target = `${dest}${key.slice(source.length)}`;
        if (this.objects.has(target)) {
          if (skipExisting) continue;
          if (!overwrite && !merge) {
            throw new StorageError(`destination already exists: ${dest}`, 409);
          }
        }
        const object = this.objects.get(key) as FakeObject;
        this.objects.set(target, { data: object.data, modified: object.modified });
        if (move) this.objects.delete(key);
      }
    }
  }

  private keysUnder(storagePath: string): string[] {
    const normalized = normalizeStoragePath(storagePath);
    if (this.objects.has(normalized)) return [normalized];
    const prefix = `${normalized}/`;
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix));
  }

  private hasChildren(storagePath: string): boolean {
    if (storagePath === "/") return true;
    const prefix = `${storagePath}/`;
    return [...this.objects.keys()].some((key) => key.startsWith(prefix));
  }
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^\d+$/.test(cursor)) throw new StorageError("cursor is invalid", 400);
  return Number(cursor);
}

function basename(storagePath: string): string {
  const normalized = normalizeStoragePath(storagePath);
  if (normalized === "/") return "";
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}
