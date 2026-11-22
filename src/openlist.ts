import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { encodeOpenlistPath } from "./paths.js";

export interface OpenListFileObject {
  name: string;
  size: number;
  is_dir: boolean;
  modified?: string;
  created?: string;
  sign?: string;
  type?: number;
  hash_info?: Record<string, string> | null;
  hashinfo?: string | null;
}

export interface OpenListFileInfo extends OpenListFileObject {
  raw_url?: string;
  provider?: string;
}

export interface OpenListDirectoryListing {
  content: OpenListFileObject[];
  total: number;
  write: boolean;
  provider?: string;
}

export interface OpenListSearchEntry {
  parent?: string;
  name: string;
  is_dir: boolean;
  size?: number;
  type?: number;
}

export interface OpenListSearchResult {
  content: OpenListSearchEntry[];
  total: number;
}

export interface OpenListDirectoryEntry {
  name: string;
  parent?: string;
  path?: string;
  modified?: string;
}

export interface OpenListListOptions {
  page?: number;
  perPage?: number;
  refresh?: boolean;
}

export interface OpenListSearchOptions {
  scope?: 0 | 1;
  page?: number;
  perPage?: number;
}

export interface OpenListTransferOptions {
  overwrite?: boolean;
  skipExisting?: boolean;
  merge?: boolean;
  taskTimeoutMs?: number;
}

export interface OpenListUploadOptions {
  length: number;
  overwrite?: boolean;
  sha256?: string;
  signal?: AbortSignal;
  taskTimeoutMs?: number;
}

export interface OpenListTaskInfo {
  id: string;
  name?: string;
  state: number;
  status?: string;
  progress?: number;
  error?: string;
}

export type OpenListTaskType = "copy" | "move" | "upload";

export interface OpenListApi {
  listFiles(openlistPath: string): Promise<OpenListFileObject[]>;
  getSiteUrl(): Promise<string>;
}

export interface OpenListCloudApi extends OpenListApi {
  listDirectory(openlistPath: string, options?: OpenListListOptions): Promise<OpenListDirectoryListing>;
  getInfo(openlistPath: string): Promise<OpenListFileInfo>;
  getDirectories(openlistPath: string): Promise<OpenListDirectoryEntry[]>;
  search(
    parentPath: string,
    keywords: string,
    options?: OpenListSearchOptions,
  ): Promise<OpenListSearchResult>;
  makeDirectory(openlistPath: string): Promise<void>;
  rename(openlistPath: string, name: string, overwrite?: boolean): Promise<void>;
  move(
    srcDir: string,
    dstDir: string,
    names: string[],
    options?: OpenListTransferOptions,
  ): Promise<void>;
  copy(
    srcDir: string,
    dstDir: string,
    names: string[],
    options?: OpenListTransferOptions,
  ): Promise<void>;
  remove(dir: string, names: string[]): Promise<void>;
  upload(openlistPath: string, source: Readable, options: OpenListUploadOptions): Promise<void>;
  waitForTask(type: OpenListTaskType, id: string, timeoutMs?: number): Promise<OpenListTaskInfo>;
}

export class OpenListError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly upstreamCode?: number,
  ) {
    super(message);
    this.name = "OpenListError";
  }
}

export interface OpenListClientOptions {
  baseUrl: string;
  username?: string;
  password?: string;
  token?: string;
  timeoutMs: number;
  publicUrl?: string;
}

interface Envelope<T> {
  code?: number;
  message?: string;
  data?: T;
}

interface SendOptions {
  path: string;
  method: "GET" | "POST" | "PUT";
  json?: unknown;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: RequestInit["body"];
  duplex?: "half";
  auth?: boolean;
  retry?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const TASK_POLL_INTERVAL_MS = 500;
const TASK_STATE_SUCCEEDED = 2;
const TASK_STATE_CANCELED = 4;
const TASK_STATE_FAILED = 7;

export class OpenListClient implements OpenListCloudApi {
  private token?: string;
  private loginPromise?: Promise<string>;
  private siteUrlCache?: { value: string; expiresAt: number };

  constructor(
    private readonly options: OpenListClientOptions,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.token = options.token;
  }

  async listFiles(openlistPath: string): Promise<OpenListFileObject[]> {
    const files: OpenListFileObject[] = [];
    const perPage = 100;
    for (let page = 1; page <= 1000; page += 1) {
      const listing = await this.listDirectory(openlistPath, { page, perPage });
      files.push(...listing.content);
      if (listing.content.length < perPage || files.length >= listing.total) break;
    }
    return files;
  }

  async listDirectory(
    openlistPath: string,
    options: OpenListListOptions = {},
  ): Promise<OpenListDirectoryListing> {
    const data = await this.request<{
      content?: OpenListFileObject[];
      total?: number;
      write?: boolean;
      provider?: string;
    }>("/api/fs/list", {
      path: openlistPath,
      password: "",
      page: options.page ?? 1,
      per_page: options.perPage ?? 0,
      refresh: options.refresh ?? false,
    });
    const content = Array.isArray(data?.content) ? data.content : [];
    return {
      content,
      total: typeof data?.total === "number" ? data.total : content.length,
      write: data?.write === true,
      provider: typeof data?.provider === "string" ? data.provider : undefined,
    };
  }

  async getInfo(openlistPath: string): Promise<OpenListFileInfo> {
    return this.request<OpenListFileInfo>("/api/fs/get", {
      path: openlistPath,
      password: "",
    });
  }

  async getDirectories(openlistPath: string): Promise<OpenListDirectoryEntry[]> {
    const data = await this.request<OpenListDirectoryEntry[]>("/api/fs/dirs", {
      path: openlistPath,
      password: "",
      force_root: false,
    });
    return Array.isArray(data) ? data : [];
  }

  async search(
    parentPath: string,
    keywords: string,
    options: OpenListSearchOptions = {},
  ): Promise<OpenListSearchResult> {
    const data = await this.request<{ content?: OpenListSearchEntry[]; total?: number }>(
      "/api/fs/search",
      {
        parent: parentPath,
        keywords,
        scope: options.scope ?? 0,
        page: options.page ?? 1,
        per_page: options.perPage ?? 30,
      },
    );
    const content = Array.isArray(data?.content) ? data.content : [];
    return {
      content,
      total: typeof data?.total === "number" ? data.total : content.length,
    };
  }

  async makeDirectory(openlistPath: string): Promise<void> {
    await this.request<unknown>("/api/fs/mkdir", { path: openlistPath });
  }

  async rename(openlistPath: string, name: string, overwrite = false): Promise<void> {
    await this.request<unknown>("/api/fs/rename", {
      path: openlistPath,
      name,
      overwrite,
    });
  }

  async move(
    srcDir: string,
    dstDir: string,
    names: string[],
    options: OpenListTransferOptions = {},
  ): Promise<void> {
    const data = await this.request<unknown>("/api/fs/move", {
      src_dir: srcDir,
      dst_dir: dstDir,
      names,
      overwrite: options.overwrite ?? false,
      skip_existing: options.skipExisting ?? false,
      merge: options.merge ?? false,
    });
    await this.awaitTask(data, "move", options.taskTimeoutMs);
  }

  async copy(
    srcDir: string,
    dstDir: string,
    names: string[],
    options: OpenListTransferOptions = {},
  ): Promise<void> {
    const data = await this.request<unknown>("/api/fs/copy", {
      src_dir: srcDir,
      dst_dir: dstDir,
      names,
      overwrite: options.overwrite ?? false,
      skip_existing: options.skipExisting ?? false,
      merge: options.merge ?? false,
    });
    await this.awaitTask(data, "copy", options.taskTimeoutMs);
  }

  async remove(dir: string, names: string[]): Promise<void> {
    await this.request<unknown>("/api/fs/remove", { dir, names });
  }

  async upload(
    openlistPath: string,
    source: Readable,
    options: OpenListUploadOptions,
  ): Promise<void> {
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(options.length),
      "File-Path": `/${encodeOpenlistPath(openlistPath)}`,
      Overwrite: options.overwrite ? "true" : "false",
    };
    if (options.sha256) headers["X-File-Sha256"] = options.sha256;

    const data = await this.send<unknown>({
      path: "/api/fs/put",
      method: "PUT",
      headers,
      body: Readable.toWeb(source) as ReadableStream,
      duplex: "half",
      retry: false,
      timeoutMs: 0,
      signal: options.signal,
    });
    await this.awaitTask(data, "upload", options.taskTimeoutMs);
  }

  async getTask(type: OpenListTaskType, id: string): Promise<OpenListTaskInfo> {
    return this.send<OpenListTaskInfo>({
      path: `/api/task/${type}/info`,
      method: "POST",
      query: { tid: id },
    });
  }

  async waitForTask(
    type: OpenListTaskType,
    id: string,
    timeoutMs = 10 * 60_000,
  ): Promise<OpenListTaskInfo> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const task = await this.getTask(type, id);
      if (task.state === TASK_STATE_SUCCEEDED) return task;
      if (task.state === TASK_STATE_CANCELED) {
        throw new OpenListError(`OpenList ${type} task ${id} was canceled`, 502);
      }
      if (task.state === TASK_STATE_FAILED) {
        const reason = task.error || task.status || "unknown error";
        throw new OpenListError(`OpenList ${type} task ${id} failed: ${reason}`, 502);
      }
      if (Date.now() >= deadline) {
        throw new OpenListError(`OpenList ${type} task ${id} did not finish in time`, 504);
      }
      await delay(TASK_POLL_INTERVAL_MS);
    }
  }

  async getSiteUrl(): Promise<string> {
    if (this.options.publicUrl) return this.options.publicUrl;
    const now = Date.now();
    if (this.siteUrlCache && this.siteUrlCache.expiresAt > now) {
      return this.siteUrlCache.value;
    }

    let value = this.options.baseUrl;
    try {
      const settings = await this.request<Record<string, unknown>>(
        "/api/public/settings",
        undefined,
        false,
      );
      const configured = settings?.site_url;
      if (typeof configured === "string" && configured.trim() !== "") {
        value = configured.trim().replace(/\/+$/, "");
      }
    } catch {
      value = this.options.baseUrl;
    }

    this.siteUrlCache = { value, expiresAt: now + 5 * 60_000 };
    return value;
  }

  private async awaitTask(
    data: unknown,
    type: OpenListTaskType,
    timeoutMs?: number,
  ): Promise<void> {
    const id = extractTaskId(data);
    if (id) await this.waitForTask(type, id, timeoutMs);
  }

  private canLogin(): boolean {
    return Boolean(this.options.username && this.options.password);
  }

  private async ensureToken(): Promise<string> {
    if (this.token) return this.token;
    return this.login();
  }

  private async login(): Promise<string> {
    if (this.loginPromise) return this.loginPromise;
    if (!this.canLogin()) {
      throw new OpenListError(
        "OpenList token is missing or invalid and no username/password is configured",
        502,
      );
    }

    this.loginPromise = (async () => {
      const data = await this.request<{ token?: string }>(
        "/api/auth/login",
        { username: this.options.username, password: this.options.password },
        false,
      );
      if (typeof data?.token !== "string" || data.token === "") {
        throw new OpenListError("OpenList login did not return a token", 502);
      }
      this.token = data.token;
      return data.token;
    })();

    try {
      return await this.loginPromise;
    } finally {
      this.loginPromise = undefined;
    }
  }

  private async request<T>(
    path: string,
    body?: unknown,
    auth = true,
    retry = true,
  ): Promise<T> {
    return this.send<T>({
      path,
      method: body === undefined ? "GET" : "POST",
      json: body,
      auth,
      retry,
    });
  }

  private async send<T>(options: SendOptions): Promise<T> {
    const auth = options.auth ?? true;
    const retry = options.retry ?? true;
    const headers: Record<string, string> = { Accept: "application/json", ...options.headers };
    if (options.json !== undefined) headers["Content-Type"] = "application/json";
    if (auth) headers.Authorization = await this.ensureToken();

    let url = `${this.options.baseUrl}${options.path}`;
    if (options.query) {
      const query = new URLSearchParams(options.query).toString();
      if (query !== "") url += `?${query}`;
    }

    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
    const init: RequestInit & { duplex?: "half" } = {
      method: options.method,
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
      signal: options.signal ?? (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined),
    };
    if (options.duplex) init.duplex = options.duplex;

    let response: Response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new OpenListError(`cannot reach OpenList: ${reason}`, 502);
    }

    const raw = await response.text();
    let payload: Envelope<T> | null = null;
    if (raw.trim() !== "") {
      try {
        payload = JSON.parse(raw) as Envelope<T>;
      } catch {
        throw new OpenListError(
          `OpenList returned invalid JSON (HTTP ${response.status})`,
          502,
        );
      }
    }

    const unauthorized = response.status === 401 || payload?.code === 401;
    const canReplay = options.body === undefined;
    if (auth && retry && unauthorized && canReplay && this.canLogin()) {
      this.token = undefined;
      await this.login();
      return this.send<T>({ ...options, retry: false });
    }

    const code = typeof payload?.code === "number" ? payload.code : response.status;
    if (!response.ok || code !== 200) {
      const message =
        typeof payload?.message === "string" && payload.message !== ""
          ? payload.message
          : `HTTP ${response.status}`;
      const upstream = response.status >= 400 ? response.status : code;
      let status = 502;
      if (upstream === 404 || upstream === 504) status = upstream;
      else if (upstream >= 400 && upstream < 500 && upstream !== 401) status = upstream;
      throw new OpenListError(`OpenList rejected ${options.path}: ${message}`, status, code);
    }

    return payload?.data as T;
  }
}

function extractTaskId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const task = (data as { task?: unknown }).task;
  if (typeof task === "string" && task !== "") return task;
  if (task && typeof task === "object") {
    const id = (task as { id?: unknown }).id;
    if (typeof id === "string" && id !== "") return id;
  }
  const direct = (data as { id?: unknown; state?: unknown }).id;
  if (typeof direct === "string" && direct !== "" && typeof (data as { state?: unknown }).state === "number") {
    return direct;
  }
  return undefined;
}
