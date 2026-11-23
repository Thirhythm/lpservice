import { createReadStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import type { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChartPackageError, readChartMetadata } from "./chart-package.js";
import { OpenListError, type OpenListCloudApi, type OpenListFileObject } from "./openlist.js";
import {
  buildDownloadUrl,
  cloudDisplayPath,
  ENTRY_NAME_MAX_BYTES,
  isValidEntryName,
  joinOpenlistPath,
  parentOpenlistPath,
  resolveCloudOpenlistPath,
  resolveLocalPath,
} from "./paths.js";
import { normalizeUsername } from "./validation.js";

const CHART_ROOT_STATUS = {
  Pending: "pending",
  Sympathy: "published",
  Album: "published",
} as const;

const MAX_DEPTH = 8;
const MAX_FILES = 5000;
const METADATA_CONCURRENCY = 4;

export type ChartStatus = (typeof CHART_ROOT_STATUS)[keyof typeof CHART_ROOT_STATUS];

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
  openlist: OpenListCloudApi;
  localRoot: string;
  basePath: string;
  uploadMaxBytes: number;
  taskTimeoutMs: number;
}

export interface ChartUploadParams {
  username: string;
  name?: unknown;
  length?: number;
  source: Readable;
}

export class ChartError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ChartError";
  }
}

interface ChartRoot {
  name: keyof typeof CHART_ROOT_STATUS;
  path: string;
  status: ChartStatus;
}

interface ChartCandidate {
  path: string;
  file: OpenListFileObject;
  status: ChartStatus;
}

export class ChartService {
  private readonly openlist: OpenListCloudApi;
  private readonly localRoot: string;
  private readonly basePath: string;
  private readonly uploadMaxBytes: number;
  private readonly taskTimeoutMs: number;
  private readonly roots: ChartRoot[];

  constructor(options: ChartServiceOptions) {
    this.openlist = options.openlist;
    this.localRoot = options.localRoot;
    this.basePath = options.basePath;
    this.uploadMaxBytes = options.uploadMaxBytes;
    this.taskTimeoutMs = options.taskTimeoutMs;
    this.roots = (Object.keys(CHART_ROOT_STATUS) as ChartRoot["name"][]).map((name) => ({
      name,
      path: joinOpenlistPath(this.basePath, `/SongPackages/${name}`),
      status: CHART_ROOT_STATUS[name],
    }));
  }

  async listMine(
    username: string,
    siteUrlOverride?: string,
  ): Promise<{ charts: ChartRecord[]; skipped: number }> {
    const target = normalizeUsername(username);
    const candidates: ChartCandidate[] = [];

    for (const root of this.roots) {
      const found: Array<{ path: string; file: OpenListFileObject }> = [];
      await this.collectPackages(root.path, 0, found);
      for (const item of found) {
        candidates.push({ ...item, status: root.status });
      }
    }

    const [siteUrl, evaluated] = await Promise.all([
      siteUrlOverride ? Promise.resolve(siteUrlOverride) : this.openlist.getSiteUrl(),
      this.evaluateCandidates(candidates),
    ]);

    const charts: ChartRecord[] = [];
    for (const { candidate, metadata } of evaluated) {
      if (!metadata || metadata.creator === "") continue;
      if (normalizeUsername(metadata.creator) !== target) continue;
      charts.push({
        name: candidate.file.name,
        path: this.display(candidate.path),
        title: metadata.title || candidate.file.name,
        creator: metadata.creator,
        size: candidate.file.size,
        modified: candidate.file.modified ?? "",
        status: candidate.status,
        url: buildDownloadUrl(siteUrl, candidate.path, candidate.file.sign),
      });
    }

    charts.sort(
      (left, right) =>
        right.modified.localeCompare(left.modified) || left.name.localeCompare(right.name, "zh-CN"),
    );

    return {
      charts,
      skipped: evaluated.filter((item) => item.metadata === null).length,
    };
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
      tempDirectory = await mkdtemp(path.join(tmpdir(), "lpserver-chart-"));
      const tempFile = path.join(tempDirectory, "package.lpz");
      const received = await writeUpload(params.source, tempFile, this.uploadMaxBytes);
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
      const targetPath = joinOpenlistPath(pending.path, targetName);
      await this.openlist.upload(targetPath, createReadStream(tempFile), {
        length: received,
        overwrite: false,
        taskTimeoutMs: this.taskTimeoutMs,
      });

      return {
        ok: true,
        name: targetName,
        path: this.display(targetPath),
        title: metadata.title || targetName,
        renamed: targetName !== originalName,
      };
    } finally {
      if (tempDirectory) {
        await rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async remove(username: string, body: unknown): Promise<{ ok: true; path: string }> {
    const input = requireObject(body);
    if (typeof input.path !== "string" || input.path.trim() === "") {
      throw new ChartError(400, "invalid_input", "缺少谱面路径");
    }
    let full: string;
    try {
      full = resolveCloudOpenlistPath(this.basePath, input.path);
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

    let metadata;
    try {
      metadata = await readChartMetadata(
        resolveLocalPath(this.localRoot, this.basePath, full),
      );
    } catch (error) {
      if (isMissingFile(error)) {
        throw new ChartError(404, "chart_not_found", "谱面文件不存在");
      }
      throw new ChartError(403, "forbidden", "无法验证谱面作者，不能删除");
    }
    if (metadata.creator === "" || normalizeUsername(metadata.creator) !== normalizeUsername(username)) {
      throw new ChartError(403, "forbidden", "只能删除自己上传的谱面");
    }

    await this.openlist.remove(parentOpenlistPath(full), [name]);
    return { ok: true, path: this.display(full) };
  }

  private async collectPackages(
    directory: string,
    depth: number,
    out: Array<{ path: string; file: OpenListFileObject }>,
  ): Promise<void> {
    if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;

    let files: OpenListFileObject[];
    try {
      files = await this.openlist.listFiles(directory);
    } catch (error) {
      if (isMissingPath(error)) return;
      throw error;
    }

    for (const file of files) {
      if (out.length >= MAX_FILES) return;
      const full = joinOpenlistPath(directory, file.name);
      if (file.is_dir) {
        await this.collectPackages(full, depth + 1, out);
      } else if (isLpzName(file.name)) {
        out.push({ path: full, file });
      }
    }
  }

  private async evaluateCandidates(
    candidates: ChartCandidate[],
  ): Promise<Array<{ candidate: ChartCandidate; metadata: Awaited<ReturnType<typeof readChartMetadata>> | null }>> {
    return mapLimit(candidates, METADATA_CONCURRENCY, async (candidate) => {
      try {
        const metadata = await readChartMetadata(
          resolveLocalPath(this.localRoot, this.basePath, candidate.path),
        );
        return { candidate, metadata };
      } catch {
        return { candidate, metadata: null };
      }
    });
  }

  private async listPackageNames(directory: string): Promise<Set<string>> {
    let files: OpenListFileObject[];
    try {
      files = await this.openlist.listFiles(directory);
    } catch (error) {
      if (!isMissingPath(error)) throw error;
      await this.openlist.makeDirectory(directory);
      files = [];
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

async function writeUpload(source: Readable, filePath: string, maxBytes: number): Promise<number> {
  const handle = await open(filePath, "w");
  let received = 0;
  try {
    for await (const chunk of source) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      received += buffer.length;
      if (received > maxBytes) throw uploadTooLarge(maxBytes);
      await handle.write(buffer);
    }
  } finally {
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

function isMissingPath(error: unknown): boolean {
  return error instanceof OpenListError && error.status === 404;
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

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  operation: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await operation(items[index] as T);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
