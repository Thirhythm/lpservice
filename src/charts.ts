import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import type { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChartPackageError, readChartMetadata, readChartMetadataFromReader } from "./chart-package.js";
import type { ChartRegistry, ChartStatus } from "./chart-registry.js";
import { AppError } from "./errors.js";
import {
  buildDownloadUrl,
  cloudDisplayPath,
  ENTRY_NAME_MAX_BYTES,
  isValidEntryName,
  joinStoragePath,
  parentStoragePath,
  resolveCloudStoragePath,
} from "./paths.js";
import { StorageError, type StorageBackend } from "./storage.js";
import { withIdleTimeout } from "./stream-watchdog.js";
import { normalizeUsername } from "./validation.js";

const CHART_ROOT_STATUS = {
  Pending: "pending",
  Sympathy: "published",
  Album: "published",
} as const;

export interface ChartRecord {
  name: string;
  path: string;
  title: string;
  creator: string;
  size: number;
  modified: string;
  status: ChartStatus;
  url: string;
}

export interface ChartServiceOptions {
  storage: StorageBackend;
  registry: ChartRegistry;
  basePath: string;
  uploadMaxBytes: number;
  streamIdleTimeoutMs?: number;
  now?: () => Date;
}

export interface ChartAccount {
  id: string;
  username: string;
}

export interface ChartUploadParams {
  userId: string;
  username: string;
  name?: unknown;
  length?: number;
  source: Readable;
}

export class ChartError extends AppError {
  constructor(
    statusCode: number,
    code: string,
    message: string,
  ) {
    super(statusCode, code, message);
    this.name = "ChartError";
  }
}

interface ChartRoot {
  name: keyof typeof CHART_ROOT_STATUS;
  path: string;
  status: ChartStatus;
}

export class ChartService {
  private readonly storage: StorageBackend;
  private readonly registry: ChartRegistry;
  private readonly basePath: string;
  private readonly uploadMaxBytes: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly now: () => Date;
  private readonly roots: ChartRoot[];

  constructor(options: ChartServiceOptions) {
    this.storage = options.storage;
    this.registry = options.registry;
    this.basePath = options.basePath;
    this.uploadMaxBytes = options.uploadMaxBytes;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 60_000;
    this.now = options.now ?? (() => new Date());
    this.roots = (Object.keys(CHART_ROOT_STATUS) as ChartRoot["name"][]).map((name) => ({
      name,
      path: joinStoragePath(this.basePath, `/SongPackages/${name}`),
      status: CHART_ROOT_STATUS[name],
    }));
  }

  async listMine(
    user: Pick<ChartAccount, "id">,
    siteUrlOverride?: string,
  ): Promise<{ charts: ChartRecord[]; skipped: number }> {
    const records = this.registry.listByOwner(user.id);
    const siteUrl = siteUrlOverride ?? (await this.storage.getSiteUrl());

    const charts: ChartRecord[] = records.map((record) => ({
      name: record.name,
      path: record.path,
      title: record.title,
      creator: record.creator,
      size: record.size,
      modified: record.modified,
      status: record.status,
      url: buildDownloadUrl(siteUrl, joinStoragePath(this.basePath, record.path)),
    }));

    charts.sort(
      (left, right) =>
        right.modified.localeCompare(left.modified) || left.name.localeCompare(right.name, "zh-CN"),
    );

    return { charts, skipped: 0 };
  }

  async upload(params: ChartUploadParams): Promise<{
    ok: true;
    name: string;
    path: string;
    title: string;
    renamed: boolean;
  }> {
    const originalName = requirePackageName(params.name);
    const length = params.length;
    if (length === undefined || !Number.isSafeInteger(length) || length < 0) {
      throw new ChartError(411, "length_required", "缺少 Content-Length 请求头");
    }
    if (length > this.uploadMaxBytes) {
      throw uploadTooLarge(this.uploadMaxBytes);
    }

    const pending = this.rootByName("Pending");
    let tempDirectory: string | undefined;
    try {
      tempDirectory = await mkdtemp(path.join(tmpdir(), "lpservice-chart-"));
      const tempFile = path.join(tempDirectory, "package.lpz");
      const received = await writeUpload(
        params.source,
        tempFile,
        this.uploadMaxBytes,
        this.streamIdleTimeoutMs,
      );
      if (received !== length) {
        throw new ChartError(400, "length_mismatch", "上传的数据长度与 Content-Length 不一致");
      }

      const metadata = await readMetadata(tempFile);
      if (metadata.creator === "" || normalizeUsername(metadata.creator) !== normalizeUsername(params.username)) {
        throw new ChartError(
          403,
          "creator_mismatch",
          "chart.lp 中的 Creator 与当前账户用户名不一致",
        );
      }

      const existing = await this.listPackageNames(pending.path);
      const targetName = resolveUniqueName(originalName, existing);
      const targetPath = joinStoragePath(pending.path, targetName);
      await this.storage.upload(targetPath, createReadStream(tempFile), {
        length: received,
        overwrite: false,
      });

      const displayPath = this.display(targetPath);
      const title = metadata.title || targetName;
      this.registry.add({
        path: displayPath,
        name: targetName,
        title,
        creator: metadata.creator,
        ownerId: params.userId,
        size: received,
        modified: this.now().toISOString(),
        status: "pending",
      });

      return {
        ok: true,
        name: targetName,
        path: displayPath,
        title,
        renamed: targetName !== originalName,
      };
    } finally {
      if (tempDirectory) {
        await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async remove(user: ChartAccount, body: unknown): Promise<{ ok: true; path: string }> {
    const input = requireObject(body);
    if (typeof input.path !== "string" || input.path.trim() === "") {
      throw new ChartError(400, "invalid_input", "缺少谱面路径");
    }
    let full: string;
    try {
      full = resolveCloudStoragePath(this.basePath, input.path);
    } catch {
      throw new ChartError(400, "invalid_input", "谱面路径无效");
    }
    const name = full.slice(full.lastIndexOf("/") + 1);
    if (!isLpzName(name)) {
      throw new ChartError(400, "invalid_input", "只能删除 .lpz 文件");
    }
    if (!this.rootFor(full)) {
      throw new ChartError(403, "forbidden", "只能删除谱面目录中的文件");
    }

    const displayPath = this.display(full);
    const record = this.registry.findByPath(displayPath);
    if (record) {
      const owned = record.ownerId !== null
        ? record.ownerId === user.id
        : normalizeUsername(record.creator) === normalizeUsername(user.username);
      if (!owned) {
        throw new ChartError(403, "forbidden", "只能删除自己上传的谱面");
      }
      await this.storage.remove(parentStoragePath(full), [name]);
      this.registry.remove(displayPath);
      return { ok: true, path: displayPath };
    }

    let creator: string;
    try {
      const info = await this.storage.getInfo(full);
      if (info.is_dir) throw new ChartError(404, "chart_not_found", "谱面文件不存在");
      const metadata = await readChartMetadataFromReader({
        size: info.size,
        read: (position, length) => this.storage.readRange(full, position, length),
      });
      creator = metadata.creator;
    } catch (error) {
      if (error instanceof ChartError) throw error;
      if (error instanceof StorageError && error.status === 404) {
        throw new ChartError(404, "chart_not_found", "谱面文件不存在");
      }
      throw new ChartError(403, "forbidden", "无法验证谱面作者，不能删除");
    }
    if (creator === "" || normalizeUsername(creator) !== normalizeUsername(user.username)) {
      throw new ChartError(403, "forbidden", "只能删除自己上传的谱面");
    }

    await this.storage.remove(parentStoragePath(full), [name]);
    this.registry.remove(displayPath);
    return { ok: true, path: displayPath };
  }

  private async listPackageNames(directory: string): Promise<Set<string>> {
    let files;
    try {
      files = await this.storage.listFiles(directory);
    } catch (error) {
      if (error instanceof StorageError && error.status === 404) return new Set();
      throw error;
    }
    return new Set(files.map((file) => file.name.toLowerCase()));
  }

  private rootFor(fullPath: string): ChartRoot | undefined {
    return this.roots.find((root) => fullPath.startsWith(`${root.path}/`));
  }

  private rootByName(name: ChartRoot["name"]): ChartRoot {
    const root = this.roots.find((item) => item.name === name);
    if (!root) throw new Error(`chart root ${name} is not configured`);
    return root;
  }

  private display(fullPath: string): string {
    return cloudDisplayPath(this.basePath, fullPath);
  }
}

async function readMetadata(filePath: string) {
  try {
    return await readChartMetadata(filePath);
  } catch (error) {
    if (error instanceof ChartPackageError) {
      throw new ChartError(400, "invalid_chart_package", `无法读取 chart.lp：${error.message}`);
    }
    if (isMissingFile(error)) {
      throw new ChartError(500, "internal_error", "上传的谱面文件不可用");
    }
    throw error;
  }
}

async function writeUpload(
  source: Readable,
  filePath: string,
  maxBytes: number,
  streamIdleTimeoutMs: number,
): Promise<number> {
  const handle = await open(filePath, "w");
  let received = 0;
  const watched = withIdleTimeout(source, {
    timeoutMs: streamIdleTimeoutMs,
    createError: () => new ChartError(408, "transfer_timeout", "上传超时"),
  });
  try {
    for await (const chunk of watched) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      received += buffer.length;
      if (received > maxBytes) throw uploadTooLarge(maxBytes);
      await handle.write(buffer);
    }
  } finally {
    if (watched !== source) watched.destroy();
    await handle.close();
  }
  return received;
}

function requirePackageName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ChartError(400, "invalid_name", "缺少文件名");
  }
  const name = value.trim();
  if (!isValidEntryName(name)) {
    throw new ChartError(400, "invalid_name", "文件名无效");
  }
  if (!isLpzName(name)) {
    throw new ChartError(400, "invalid_name", "只能上传 .lpz 文件");
  }
  return name;
}

function resolveUniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name.toLowerCase())) return name;

  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let index = 1; index < 10000; index += 1) {
    const suffix = ` (${index})${extension}`;
    const available = ENTRY_NAME_MAX_BYTES - Buffer.byteLength(suffix, "utf8");
    if (available < 1) continue;
    const candidate = `${truncateUtf8(base, available)}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  throw new ChartError(409, "name_conflict", "无法生成可用的文件名");
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let result = "";
  for (const char of value) {
    if (Buffer.byteLength(result + char, "utf8") > maxBytes) break;
    result += char;
  }
  return result;
}

function isLpzName(name: string): boolean {
  return /\.lpz$/i.test(name);
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT";
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ChartError(400, "invalid_input", "请求体必须是 JSON 对象");
  }
  return value as Record<string, unknown>;
}

function uploadTooLarge(maxBytes: number): ChartError {
  return new ChartError(413, "upload_too_large", `谱面文件不能超过 ${maxBytes} 字节`);
}
