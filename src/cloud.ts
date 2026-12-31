import { Transform, type Readable } from "node:stream";
import { AppError } from "./errors.js";
import { withIdleTimeout } from "./stream-watchdog.js";
import {
  buildDownloadUrl,
  cloudDisplayPath,
  isValidEntryName,
  joinStoragePath,
  normalizeStoragePath,
  resolveCloudStoragePath,
} from "./paths.js";
import type {
  CloudJobActor,
  CloudJobService,
  CloudJobView,
} from "./cloud-jobs.js";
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
const MAX_CURSOR_LENGTH = 2048;
const CURSOR_PATTERN = /^[A-Za-z0-9+/=_-]+$/;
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
  nextCursor: string | null;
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
  streamIdleTimeoutMs?: number;
  jobs: CloudJobService;
}

export class CloudError extends AppError {
  constructor(
    statusCode: number,
    code: string,
    message: string,
  ) {
    super(statusCode, code, message);
    this.name = "CloudError";
  }
}

export class CloudService {
  private readonly storage: StorageBackend;
  private readonly basePath: string;
  private readonly reviewerRoot: string;
  private readonly uploadMaxBytes: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly jobs: CloudJobService;

  constructor(options: CloudServiceOptions) {
    this.storage = options.storage;
    this.basePath = normalizeStoragePath(options.basePath);
    this.reviewerRoot = joinStoragePath(this.basePath, "/SongPackages");
    this.uploadMaxBytes = options.uploadMaxBytes;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 60_000;
    this.jobs = options.jobs;
  }

  async list(
    params: {
      path?: string;
      cursor?: string;
      perPage?: number;
      refresh?: boolean;
      siteUrl?: string;
    },
    access: CloudAccess,
  ): Promise<CloudListResult> {
    const full = this.resolve(params.path);
    this.checkAccess(full, access);
    const cursor = optionalCursor(params.cursor);
    const perPage = requireInteger(params.perPage ?? DEFAULT_PER_PAGE, "perPage", 1, MAX_PER_PAGE);

    const [listing, siteUrl] = await Promise.all([
      this.storage.listDirectory(full, { cursor, perPage, refresh: params.refresh ?? false }),
      this.resolveSiteUrl(params.siteUrl),
    ]);

    return {
      path: this.display(full),
      files: listing.content.map((file) =>
        this.toEntryAt(joinStoragePath(full, file.name), file, siteUrl),
      ),
      nextCursor: listing.nextCursor ?? null,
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
    const items = await this.storage.listDirectories(full);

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

  async submitRename(
    body: unknown,
    access: CloudAccess,
    actorId: string | null,
  ): Promise<CloudJobView> {
    const input = requireObject(body);
    const full = this.resolve(optionalString(input.path, "path"));
    if (full === this.basePath) {
      throw new CloudError(400, "invalid_input", "the cloud root cannot be renamed");
    }
    await this.ensureFile(full, access);
    const name = requireEntryName(input.name);
    const overwrite = optionalBoolean(input.overwrite, "overwrite", false);
    return this.jobs.create(
      "rename",
      { path: this.display(full), name, overwrite },
      actorId,
    );
  }

  async submitMove(
    body: unknown,
    access: CloudAccess,
    actorId: string | null,
  ): Promise<CloudJobView> {
    return this.submitTransfer("move", body, access, actorId);
  }

  async submitCopy(
    body: unknown,
    access: CloudAccess,
    actorId: string | null,
  ): Promise<CloudJobView> {
    if (access.reviewer) {
      throw new CloudError(403, "forbidden", "reviewers cannot copy files");
    }
    return this.submitTransfer("copy", body, access, actorId);
  }

  async submitRemove(
    body: unknown,
    access: CloudAccess,
    actorId: string | null,
  ): Promise<CloudJobView> {
    const input = requireObject(body);
    const dir = this.resolve(optionalString(input.dir, "dir"));
    const names = requireNames(input.names);
    this.checkAccess(dir, access);
    if (access.reviewer) {
      for (const name of names) {
        await this.ensureFile(joinStoragePath(dir, name), access);
      }
    }
    return this.jobs.create("remove", { dir: this.display(dir), names }, actorId);
  }

  getJob(id: string, actor: CloudJobActor): CloudJobView {
    return this.jobs.get(id, actor);
  }

  listJobs(actor: CloudJobActor, options?: { limit?: number }): CloudJobView[] {
    return this.jobs.list(actor, options);
  }

  retryJob(id: string, actor: CloudJobActor): Promise<CloudJobView> {
    return this.jobs.retry(id, actor);
  }

  rollbackJob(id: string, actor: CloudJobActor): Promise<CloudJobView> {
    return this.jobs.rollback(id, actor);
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
    let timedOut = false;
    const timeoutError = () =>
      new CloudError(408, "transfer_timeout", "upload stalled while receiving data");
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
    const watched = withIdleTimeout(params.source, {
      timeoutMs: this.streamIdleTimeoutMs,
      onTimeout: () => {
        timedOut = true;
        controller.abort();
      },
      createError: timeoutError,
    });
    watched.once("error", (error) => limiter.destroy(error));
    watched.pipe(limiter);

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
      watched.destroy();
      params.source.destroy();
      if (exceeded) throw uploadTooLarge(this.uploadMaxBytes);
      if (timedOut) throw timeoutError();
      throw error;
    }
    if (exceeded) throw uploadTooLarge(this.uploadMaxBytes);
    if (received !== length) {
      limiter.destroy();
      watched.destroy();
      params.source.destroy();
      throw new CloudError(400, "length_mismatch", "upload length does not match Content-Length");
    }

    return { ok: true, path: this.display(full), size: length };
  }

  private async submitTransfer(
    kind: "move" | "copy",
    body: unknown,
    access: CloudAccess,
    actorId: string | null,
  ): Promise<CloudJobView> {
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

    return this.jobs.create(
      kind,
      {
        srcDir: this.display(srcDir),
        dstDir: this.display(dstDir),
        names,
        overwrite: options.overwrite ?? false,
        skipExisting: options.skipExisting ?? false,
        merge: options.merge ?? false,
      },
      actorId,
    );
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

function optionalCursor(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_CURSOR_LENGTH ||
    !CURSOR_PATTERN.test(value)
  ) {
    throw new CloudError(400, "invalid_input", "cursor is invalid");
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
