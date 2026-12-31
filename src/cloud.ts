import { Transform, type Readable } from "node:stream";
import {
  buildDownloadUrl,
  cloudDisplayPath,
  isValidEntryName,
  joinStoragePath,
  normalizeStoragePath,
  parentStoragePath,
  resolveCloudStoragePath,
} from "./paths.js";
import type {
  StorageBackend,
  StorageDirectoryEntry,
  StorageFileObject,
  StorageSearchEntry,
  StorageTransferOptions,
} from "./storage.js";

const MAX_PATH_LENGTH = 4096;
const MAX_NAMES = 1000;
const MAX_PER_PAGE = 1000;
const DEFAULT_PER_PAGE = 100;
const MAX_SEARCH_PER_PAGE = 200;

export interface CloudEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modified: string;
  created: string;
  type: number;
  hashInfo: Record<string, string> | null;
  url: string | null;
}

export interface CloudListResult {
  path: string;
  files: CloudEntry[];
  total: number;
  write: boolean;
  provider: string | null;
}

export interface CloudDirEntry {
  name: string;
  path: string;
  modified: string;
}

export interface CloudAccess {
  reviewer: boolean;
}

export const FULL_CLOUD_ACCESS: CloudAccess = { reviewer: false };
export const REVIEWER_CLOUD_ACCESS: CloudAccess = { reviewer: true };

export interface CloudChartTracker {
  renamePath(oldPath: string, newPath: string): void;
  copyPath(srcPath: string, dstPath: string): void;
  removeTree(path: string): void;
}

export interface CloudServiceOptions {
  storage: StorageBackend;
  basePath: string;
  uploadMaxBytes: number;
  chartTracker?: CloudChartTracker;
}

export class CloudError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CloudError";
  }
}

export class CloudService {
  private readonly storage: StorageBackend;
  private readonly basePath: string;
  private readonly reviewerRoot: string;
  private readonly uploadMaxBytes: number;
  private readonly chartTracker?: CloudChartTracker;

  constructor(options: CloudServiceOptions) {
    this.storage = options.storage;
    this.basePath = normalizeStoragePath(options.basePath);
    this.reviewerRoot = joinStoragePath(this.basePath, "/SongPackages");
    this.uploadMaxBytes = options.uploadMaxBytes;
    this.chartTracker = options.chartTracker;
  }

  async list(
    params: {
      path?: string;
      page?: number;
      perPage?: number;
      refresh?: boolean;
      siteUrl?: string;
    },
    access: CloudAccess,
  ): Promise<CloudListResult> {
    const full = this.resolve(params.path);
    this.checkAccess(full, access);
    const page = requireInteger(params.page ?? 1, "page", 1, Number.MAX_SAFE_INTEGER);
    const perPage = requireInteger(params.perPage ?? DEFAULT_PER_PAGE, "perPage", 0, MAX_PER_PAGE);

    const [listing, siteUrl] = await Promise.all([
      this.storage.listDirectory(full, { page, perPage, refresh: params.refresh ?? false }),
      this.resolveSiteUrl(params.siteUrl),
    ]);

    return {
      path: this.display(full),
      files: listing.content.map((file) =>
        this.toEntryAt(joinStoragePath(full, file.name), file, siteUrl),
      ),
      total: listing.total,
      write: listing.write,
      provider: listing.provider ?? null,
    };
  }

  async info(
    params: { path?: string; siteUrl?: string },
    access: CloudAccess,
  ): Promise<{ file: CloudEntry }> {
    const full = this.resolve(params.path);
    this.checkAccess(full, access);
    const [info, siteUrl] = await Promise.all([
      this.storage.getInfo(full),
      this.resolveSiteUrl(params.siteUrl),
    ]);
    return { file: this.toEntryAt(full, info, siteUrl) };
  }

  async directories(
    params: { path?: string },
    access: CloudAccess,
  ): Promise<{ path: string; dirs: CloudDirEntry[] }> {
    const full = this.resolve(params.path);
    this.checkAccess(full, access);
    const items = await this.storage.getDirectories(full);

    const seen = new Set<string>();
    const dirs: CloudDirEntry[] = [];
    for (const item of items) {
      const itemPath = this.directoryItemPath(full, item);
      if (!itemPath || seen.has(itemPath)) continue;
      if (!this.isAccessible(itemPath, access)) continue;
      seen.add(itemPath);
      dirs.push({
        name: item.name,
        path: this.display(itemPath),
        modified: item.modified ?? "",
      });
    }

    return { path: this.display(full), dirs };
  }

  async search(
    params: {
      parent?: string;
      keywords?: string;
      scope?: 0 | 1;
      page?: number;
      perPage?: number;
    },
    access: CloudAccess,
  ): Promise<{ files: CloudEntry[]; total: number }> {
    const parent = this.resolve(params.parent);
    this.checkAccess(parent, access);
    if (typeof params.keywords !== "string" || params.keywords.trim() === "") {
      throw new CloudError(400, "invalid_input", "keywords is required");
    }
    const keywords = params.keywords.trim();
    if (keywords.length > 256) {
      throw new CloudError(400, "invalid_input", "keywords must not exceed 256 characters");
    }
    const scope = params.scope === 1 ? 1 : 0;
    const page = requireInteger(params.page ?? 1, "page", 1, Number.MAX_SAFE_INTEGER);
    const perPage = requireInteger(
      params.perPage ?? 30,
      "perPage",
      1,
      MAX_SEARCH_PER_PAGE,
    );

    const result = await this.storage.search(parent, keywords, { scope, page, perPage });

    const files: CloudEntry[] = [];
    for (const item of result.content) {
      const entry = this.searchEntry(parent, item, access);
      if (entry) files.push(entry);
    }
    return { files, total: result.total };
  }

  async makeDirectory(body: unknown): Promise<{ ok: true; path: string }> {
    const input = requireObject(body);
    const parent = this.resolve(optionalString(input.parent, "parent"));
    const name = requireEntryName(input.name);
    const full = joinStoragePath(parent, name);

    await this.storage.makeDirectory(full);
    return { ok: true, path: this.display(full) };
  }

  async rename(body: unknown, access: CloudAccess): Promise<{ ok: true; path: string }> {
    const input = requireObject(body);
    const full = this.resolve(optionalString(input.path, "path"));
    if (full === this.basePath) {
      throw new CloudError(400, "invalid_input", "the cloud root cannot be renamed");
    }
    await this.ensureFile(full, access);
    const name = requireEntryName(input.name);
    const overwrite = optionalBoolean(input.overwrite, "overwrite", false);

    await this.storage.rename(full, name, overwrite);
    const nextFull = joinStoragePath(parentStoragePath(full), name);
    this.chartTracker?.renamePath(this.display(full), this.display(nextFull));
    return { ok: true, path: this.display(nextFull) };
  }

  async move(body: unknown, access: CloudAccess): Promise<{ ok: true; count: number }> {
    return this.transfer("move", body, access);
  }

  async copy(body: unknown, access: CloudAccess): Promise<{ ok: true; count: number }> {
    if (access.reviewer) {
      throw new CloudError(403, "forbidden", "reviewers cannot copy files");
    }
    return this.transfer("copy", body, access);
  }

  async remove(body: unknown, access: CloudAccess): Promise<{ ok: true; count: number }> {
    const input = requireObject(body);
    const dir = this.resolve(optionalString(input.dir, "dir"));
    const names = requireNames(input.names);
    this.checkAccess(dir, access);
    if (access.reviewer) {
      for (const name of names) {
        await this.ensureFile(joinStoragePath(dir, name), access);
      }
    }

    await this.storage.remove(dir, names);
    for (const name of names) {
      this.chartTracker?.removeTree(this.display(joinStoragePath(dir, name)));
    }
    return { ok: true, count: names.length };
  }

  async upload(params: {
    path?: string;
    overwrite?: boolean;
    length?: number;
    sha256?: string;
    signal?: AbortSignal;
    source: Readable;
  }): Promise<{ ok: true; path: string; size: number }> {
    const full = this.resolve(params.path);
    if (full === this.basePath) {
      throw new CloudError(400, "invalid_input", "upload path must point to a file");
    }
    const name = full.slice(full.lastIndexOf("/") + 1);
    if (!isValidEntryName(name)) {
      throw new CloudError(400, "invalid_input", "upload path must end with a valid file name");
    }

    const length = params.length;
    if (length === undefined || !Number.isSafeInteger(length) || length < 0) {
      throw new CloudError(411, "length_required", "Content-Length header is required");
    }
    if (length > this.uploadMaxBytes) {
      throw uploadTooLarge(this.uploadMaxBytes);
    }

    const controller = new AbortController();
    const maxBytes = this.uploadMaxBytes;
    let received = 0;
    let exceeded = false;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > maxBytes) {
          exceeded = true;
          controller.abort();
          callback(uploadTooLarge(maxBytes));
          return;
        }
        callback(null, chunk);
      },
    });
    params.source.once("error", (error) => limiter.destroy(error));
    params.source.pipe(limiter);

    const signal = params.signal
      ? AbortSignal.any([params.signal, controller.signal])
      : controller.signal;

    try {
      await this.storage.upload(full, limiter, {
        length,
        overwrite: params.overwrite ?? false,
        sha256: params.sha256,
        signal,
      });
    } catch (error) {
      limiter.destroy();
      params.source.destroy();
      if (exceeded) throw uploadTooLarge(this.uploadMaxBytes);
      throw error;
    }
    if (exceeded) throw uploadTooLarge(this.uploadMaxBytes);

    return { ok: true, path: this.display(full), size: length };
  }

  private async transfer(
    kind: "move" | "copy",
    body: unknown,
    access: CloudAccess,
  ): Promise<{ ok: true; count: number }> {
    const input = requireObject(body);
    const srcDir = this.resolve(optionalString(input.srcDir, "srcDir"));
    const dstDir = this.resolve(optionalString(input.dstDir, "dstDir"));
    const names = requireNames(input.names);
    const options = this.transferOptions(input);
    this.checkAccess(srcDir, access);
    this.checkAccess(dstDir, access);

    if (dstDir === srcDir) {
      throw new CloudError(
        400,
        "invalid_input",
        "destination directory must differ from the source directory",
      );
    }
    for (const name of names) {
      const source = joinStoragePath(srcDir, name);
      if (dstDir === source || dstDir.startsWith(`${source}/`)) {
        throw new CloudError(400, "invalid_input", `cannot ${kind} '${name}' into itself`);
      }
      if (access.reviewer) await this.ensureFile(source, access);
    }

    if (kind === "move") {
      await this.storage.move(srcDir, dstDir, names, options);
    } else {
      await this.storage.copy(srcDir, dstDir, names, options);
    }

    for (const name of names) {
      const from = this.display(joinStoragePath(srcDir, name));
      const to = this.display(joinStoragePath(dstDir, name));
      if (kind === "move") this.chartTracker?.renamePath(from, to);
      else this.chartTracker?.copyPath(from, to);
    }
    return { ok: true, count: names.length };
  }

  private transferOptions(input: Record<string, unknown>): StorageTransferOptions {
    const overwrite = optionalBoolean(input.overwrite, "overwrite", false);
    const skipExisting = optionalBoolean(input.skipExisting, "skipExisting", false);
    if (overwrite && skipExisting) {
      throw new CloudError(
        400,
        "invalid_input",
        "overwrite and skipExisting cannot both be true",
      );
    }
    return {
      overwrite,
      skipExisting,
      merge: optionalBoolean(input.merge, "merge", false),
    };
  }

  private resolveSiteUrl(siteUrl?: string): Promise<string> {
    return siteUrl ? Promise.resolve(siteUrl) : this.storage.getSiteUrl();
  }

  private checkAccess(fullPath: string, access: CloudAccess): void {
    if (!access.reviewer) return;
    if (!this.isAccessible(fullPath, access)) {
      throw new CloudError(
        403,
        "forbidden",
        "reviewers may only access the /SongPackages directory",
      );
    }
  }

  private isAccessible(fullPath: string, access: CloudAccess): boolean {
    if (!access.reviewer) return true;
    return (
      fullPath === this.reviewerRoot || fullPath.startsWith(`${this.reviewerRoot}/`)
    );
  }

  private async ensureFile(fullPath: string, access: CloudAccess): Promise<void> {
    if (!access.reviewer) return;
    this.checkAccess(fullPath, access);
    const info = await this.storage.getInfo(fullPath);
    if (info.is_dir) {
      throw new CloudError(
        403,
        "forbidden",
        "reviewers cannot rename, move or delete directories",
      );
    }
  }

  private resolve(raw: unknown): string {
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      throw new CloudError(400, "invalid_path", "path must be a string");
    }
    if (typeof raw === "string" && raw.length > MAX_PATH_LENGTH) {
      throw new CloudError(400, "invalid_path", "path is too long");
    }
    try {
      return resolveCloudStoragePath(this.basePath, raw);
    } catch {
      throw new CloudError(400, "invalid_path", "path is invalid");
    }
  }

  private display(fullPath: string): string {
    try {
      return cloudDisplayPath(this.basePath, fullPath);
    } catch {
      throw new CloudError(404, "not_found", "path is outside the cloud root");
    }
  }

  private toEntryAt(fullPath: string, file: StorageFileObject, siteUrl: string): CloudEntry {
    return {
      name: file.name || fullPath.slice(fullPath.lastIndexOf("/") + 1),
      path: this.display(fullPath),
      isDir: file.is_dir,
      size: file.size,
      modified: file.modified ?? "",
      created: file.created ?? "",
      type: typeof file.type === "number" ? file.type : file.is_dir ? 1 : 0,
      hashInfo: null,
      url: file.is_dir ? null : buildDownloadUrl(siteUrl, fullPath),
    };
  }

  private searchEntry(
    parent: string,
    item: StorageSearchEntry,
    access: CloudAccess,
  ): CloudEntry | null {
    let itemParent = parent;
    if (typeof item.parent === "string" && item.parent !== "") {
      try {
        itemParent = normalizeStoragePath(item.parent);
        this.display(itemParent);
      } catch {
        return null;
      }
    }
    const full = joinStoragePath(itemParent, item.name);
    try {
      this.display(full);
      this.checkAccess(full, access);
    } catch {
      return null;
    }
    return {
      name: item.name,
      path: this.display(full),
      isDir: item.is_dir,
      size: typeof item.size === "number" ? item.size : 0,
      modified: "",
      created: "",
      type: typeof item.type === "number" ? item.type : item.is_dir ? 1 : 0,
      hashInfo: null,
      url: null,
    };
  }

  private directoryItemPath(defaultParent: string, item: StorageDirectoryEntry): string | null {
    const candidates: string[] = [];
    if (typeof item.path === "string" && item.path !== "") candidates.push(item.path);
    if (typeof item.parent === "string" && item.parent !== "") {
      candidates.push(joinStoragePath(item.parent, item.name));
    }
    if (candidates.length === 0) {
      candidates.push(joinStoragePath(defaultParent, item.name));
    }

    for (const candidate of candidates) {
      try {
        const full = normalizeStoragePath(candidate);
        this.display(full);
        return full;
      } catch {
        continue;
      }
    }
    return null;
  }
}

function uploadTooLarge(maxBytes: number): CloudError {
  return new CloudError(413, "upload_too_large", `upload must not exceed ${maxBytes} bytes`);
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CloudError(400, "invalid_input", "request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new CloudError(400, "invalid_input", `${field} must be a string`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    throw new CloudError(400, "invalid_input", `${field} must be a boolean`);
  }
  return value;
}

function requireEntryName(value: unknown): string {
  if (typeof value !== "string") {
    throw new CloudError(400, "invalid_input", "name is required");
  }
  const name = value.trim();
  if (!isValidEntryName(name)) {
    throw new CloudError(
      400,
      "invalid_input",
      "name must be a single path segment without slashes and at most 255 bytes",
    );
  }
  return name;
}

function requireNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CloudError(400, "invalid_input", "names must be a non-empty array");
  }
  if (value.length > MAX_NAMES) {
    throw new CloudError(400, "invalid_input", `names must not contain more than ${MAX_NAMES} entries`);
  }

  const names = new Set<string>();
  for (const entry of value) {
    names.add(requireEntryName(entry));
  }
  return [...names];
}

function requireInteger(
  value: number,
  field: string,
  min: number,
  max: number,
): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CloudError(
      400,
      "invalid_input",
      `${field} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}
