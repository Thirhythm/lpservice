process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { AccountService } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { ChartRegistry } from "../src/chart-registry.js";
import { ChartService } from "../src/charts.js";
import { CloudJobService } from "../src/cloud-jobs.js";
import { CloudError, CloudService, FULL_CLOUD_ACCESS } from "../src/cloud.js";
import type { Config } from "../src/config.js";
import { openDatabase } from "../src/database.js";
import { HashCache } from "../src/hash.js";
import { MailService } from "../src/mails.js";
import { ServiceStateStore } from "../src/service-state.js";
import { Sha256Service } from "../src/sha256.js";
import {
  StorageError,
  type StorageBackend,
  type StorageDirectoryEntry,
  type StorageDirectoryListing,
  type StorageDownload,
  type StorageFileInfo,
  type StorageFileObject,
  type StorageListOptions,
  type StorageSearchEntry,
  type StorageSearchOptions,
  type StorageSearchResult,
  type StorageTransferOptions,
  type StorageUploadOptions,
} from "../src/storage.js";
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import { VerificationService } from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";
import { installDefaultApiKey } from "./test-api-key.js";

const PASSWORD = "password123";
const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const BASE_PATH = "/data";

class FakeCloudStorage implements StorageBackend {
  files: StorageFileObject[] = [];
  info: StorageFileInfo | null = null;
  infos = new Map<string, StorageFileInfo>();
  filePaths = new Map<string, string[]>();
  dirItems: StorageDirectoryEntry[] = [];
  searchItems: StorageSearchEntry[] = [];
  nextCursor: string | null = null;
  lastList: { path: string; options?: StorageListOptions } | null = null;
  lastSearch: { parent: string; keywords: string; options?: StorageSearchOptions } | null = null;
  calls: Array<{ name: string; args: unknown[] }> = [];
  uploads: Array<{ path: string; body: string; options: StorageUploadOptions }> = [];
  removeResult: number | null = null;
  error: Error | null = null;

  async listFiles(): Promise<StorageFileObject[]> {
    return this.files;
  }

  async getSiteUrl(): Promise<string> {
    return "https://pan.example.com";
  }

  async listDirectory(
    storagePath: string,
    options?: StorageListOptions,
  ): Promise<StorageDirectoryListing> {
    this.throwIfConfigured();
    this.lastList = { path: storagePath, options };
    const result: StorageDirectoryListing = {
      content: this.files,
      write: true,
      provider: "huggingface",
    };
    if (this.nextCursor) result.nextCursor = this.nextCursor;
    return result;
  }

  async getInfo(storagePath: string): Promise<StorageFileInfo> {
    this.throwIfConfigured();
    this.calls.push({ name: "getInfo", args: [storagePath] });
    const known = this.infos.get(storagePath);
    if (known) return known;
    if (!this.info) throw new StorageError("storage path not found", 404);
    return this.info;
  }

  async listFilePaths(storagePath: string): Promise<string[]> {
    this.throwIfConfigured();
    this.calls.push({ name: "listFilePaths", args: [storagePath] });
    return this.filePaths.get(storagePath) ?? [];
  }

  async copyFile(
    sourcePath: string,
    destPath: string,
    options: { overwrite?: boolean } = {},
  ): Promise<void> {
    this.throwIfConfigured();
    this.calls.push({ name: "copyFile", args: [sourcePath, destPath, options] });
    if (!(options.overwrite ?? false) && this.infos.has(destPath)) {
      throw new StorageError(`destination already exists: ${destPath}`, 409);
    }
    const source = this.infos.get(sourcePath);
    if (!source) throw new StorageError(`storage path not found: ${sourcePath}`, 404);
    this.infos.set(destPath, {
      ...source,
      name: destPath.slice(destPath.lastIndexOf("/") + 1),
    });
  }

  async deleteFile(storagePath: string): Promise<void> {
    this.throwIfConfigured();
    this.calls.push({ name: "deleteFile", args: [storagePath] });
    this.infos.delete(storagePath);
  }

  async listDirectories(storagePath: string): Promise<StorageDirectoryEntry[]> {
    this.throwIfConfigured();
    this.calls.push({ name: "listDirectories", args: [storagePath] });
    return this.dirItems;
  }

  async search(
    parentPath: string,
    keywords: string,
    options?: StorageSearchOptions,
  ): Promise<StorageSearchResult> {
    this.throwIfConfigured();
    this.lastSearch = { parent: parentPath, keywords, options };
    return { content: this.searchItems, total: this.searchItems.length };
  }

  async rename(storagePath: string, name: string, overwrite = false): Promise<void> {
    this.throwIfConfigured();
    this.calls.push({ name: "rename", args: [storagePath, name, overwrite] });
  }

  async move(
    srcDir: string,
    dstDir: string,
    names: string[],
    options?: StorageTransferOptions,
  ): Promise<void> {
    this.throwIfConfigured();
    this.calls.push({ name: "move", args: [srcDir, dstDir, names, options] });
  }

  async copy(
    srcDir: string,
    dstDir: string,
    names: string[],
    options?: StorageTransferOptions,
  ): Promise<void> {
    this.throwIfConfigured();
    this.calls.push({ name: "copy", args: [srcDir, dstDir, names, options] });
  }

  async remove(dir: string, names: string[]): Promise<number> {
    this.throwIfConfigured();
    this.calls.push({ name: "remove", args: [dir, names] });
    return this.removeResult ?? names.length;
  }

  async upload(
    storagePath: string,
    source: Readable,
    options: StorageUploadOptions,
  ): Promise<void> {
    this.throwIfConfigured();
    const chunks: Buffer[] = [];
    for await (const chunk of source) chunks.push(Buffer.from(chunk as Buffer));
    this.uploads.push({ path: storagePath, body: Buffer.concat(chunks).toString("utf8"), options });
  }

  async readRange(): Promise<Buffer> {
    throw new Error("not implemented");
  }

  async download(): Promise<StorageDownload> {
    throw new Error("not implemented");
  }

  private throwIfConfigured(): void {
    if (this.error) throw this.error;
  }
}

interface HarnessOptions {
  uploadMaxBytes?: number;
  reviewerEmails?: string[];
  superAdminEmails?: string[];
}

async function createHarness(options: HarnessOptions = {}) {
  const db = openDatabase(":memory:");
  const cachePath = path.join(tmpdir(), `lpservice-cloud-cache-${process.pid}-${Math.random()}.json`);
  const config: Config = {
    port: 3000,
    host: "127.0.0.1",
    apiKey: API_KEY,
    trustProxy: "127.0.0.1",
    storage: {
      namespace: "tester",
      bucket: "lpservice",
      accessKeyId: "HFAK-test",
      secretAccessKey: "secret",
      endpoint: "https://tester.s3.hf.co",
      region: "us-east-1",
      basePath: BASE_PATH,
      timeoutMs: 5000,
    },
    accounts: {
      dbPath: ":memory:",
      superAdminEmails: new Set(options.superAdminEmails ?? []),
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: options.uploadMaxBytes ?? 1024,
    },
    hashCachePath: cachePath,
    sha256Concurrency: 1,
    metricsDiskRoot: tmpdir(),
    streamIdleTimeoutMs: 60_000,
    listCacheTtlMs: 10_000,
    authRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
    codeRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
  };

  const storage = new FakeCloudStorage();
  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, storage, concurrency: 1 });
  const accounts = new AccountService({
    db,
    superAdminEmails: config.accounts.superAdminEmails,
    tokenTtlDays: config.accounts.tokenTtlDays,
    allowedEmailDomains: new Set([...ALLOWED_EMAIL_DOMAINS, "example.com"]),
  });
  const verification = new VerificationService({
    db,
    mail: fakeMail,
    emailExists: (email) => accounts.emailExists(email),
    allowedDomains: new Set([...ALLOWED_EMAIL_DOMAINS, "example.com"]),
  });
  const mails = new MailService({ db });
  const registry = new ChartRegistry({ db });
  const jobs = new CloudJobService({
    db,
    storage,
    basePath: BASE_PATH,
    chartTracker: registry,
  });
  const cloud = new CloudService({
    storage,
    basePath: BASE_PATH,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
    jobs,
  });
  const charts = new ChartService({
    storage,
    registry,
    basePath: BASE_PATH,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
  });
  const serviceState = new ServiceStateStore({ db });
  const app = await buildApp({
    config,
    storage,
    sha256,
    accounts,
    verification,
    mails,
    cloud,
    charts,
    serviceState,
  });
  const rawInject = installDefaultApiKey(app, API_KEY);

  const admin = await register(app, "boss", "admin@example.com");
  accounts.setRole(admin.user.id, { role: "admin" });
  const user = await register(app, "alice", "alice@example.com");
  const reviewer = options.reviewerEmails
    ? await register(app, "reviewer", options.reviewerEmails[0] as string)
    : undefined;
  if (reviewer) {
    accounts.setRole(reviewer.user.id, { role: "reviewer" });
  }
  const superAdmin = options.superAdminEmails
    ? await register(app, "superboss", options.superAdminEmails[0] as string)
    : undefined;

  return {
    app,
    rawInject,
    storage,
    cloud,
    jobs,
    serviceState,
    admin,
    user,
    reviewer,
    superAdmin,
    async close() {
      await jobs.whenIdle();
      await app.close();
      db.close();
    },
  };
}

function createServiceHarness(
  storage: StorageBackend,
  options: {
    basePath?: string;
    uploadMaxBytes?: number;
    streamIdleTimeoutMs?: number;
  } = {},
) {
  const db = openDatabase(":memory:");
  const basePath = options.basePath ?? "/";
  const jobs = new CloudJobService({
    db,
    storage,
    basePath,
    chartTracker: new ChartRegistry({ db }),
    autoStart: false,
  });
  const service = new CloudService({
    storage,
    basePath,
    uploadMaxBytes: options.uploadMaxBytes ?? 1024,
    streamIdleTimeoutMs: options.streamIdleTimeoutMs,
    jobs,
  });
  return { service, jobs, db };
}

async function register(
  app: FastifyInstance,
  username: string,
  email: string,
): Promise<{ token: string; user: { id: string; role: string } }> {
  const codeResponse = await app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email },
  });
  assert.equal(codeResponse.statusCode, 200, codeResponse.body);

  const response = await app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username, email, password: PASSWORD, code: fakeMail.lastCode(email) },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json() as { token: string; user: { id: string; role: string } };
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

test("cloud endpoints require an administrator account", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const anonymous = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list",
  });
  assert.equal(anonymous.statusCode, 401);

  const withApiKey = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(withApiKey.statusCode, 401);

  const normalUser = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list",
    headers: auth(harness.user.token),
  });
  assert.equal(normalUser.statusCode, 403);
  assert.equal((normalUser.json() as { error: string }).error, "forbidden");

  const userWithoutKey = await harness.rawInject({
    method: "GET",
    url: "/api/admin/cloud/list",
    headers: { authorization: `Bearer ${harness.user.token}` },
  });
  assert.equal(userWithoutKey.statusCode, 401);
  assert.equal((userWithoutKey.json() as { error: string }).error, "unauthorized");

  const admin = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list",
    headers: auth(harness.admin.token),
  });
  assert.equal(admin.statusCode, 200, admin.body);
});

test("list rejects perPage=0 and the removed mkdir route is no longer registered", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);

  const zeroPerPage = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music&perPage=0",
    headers,
  });
  assert.equal(zeroPerPage.statusCode, 400, zeroPerPage.body);
  const zeroPerPageBody = zeroPerPage.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(zeroPerPageBody.statusCode, 400);
  assert.equal(zeroPerPageBody.error, "Bad Request");
  assert.match(zeroPerPageBody.message, /perPage/);

  const callsBefore = harness.storage.calls.length;
  const mkdir = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/mkdir",
    headers,
    payload: { parent: "/music", name: "new" },
  });
  assert.equal(mkdir.statusCode, 401, mkdir.body);
  assert.equal(harness.storage.calls.length, callsBefore);
});

test("list and info map storage paths onto the cloud root", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.files = [
    {
      name: "a.zip",
      size: 3,
      is_dir: false,
      modified: "2026-01-01T00:00:00Z",
    },
    { name: "sub", size: 0, is_dir: true },
  ];

  const listed = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music&cursor=abc123&perPage=10&refresh=true",
    headers: {
      ...auth(harness.admin.token),
      host: "api.example.com",
      "x-forwarded-proto": "https",
    },
  });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.deepEqual(harness.storage.lastList, {
    path: "/data/music",
    options: { cursor: "abc123", perPage: 10, refresh: true },
  });

  const body = listed.json() as {
    path: string;
    files: Array<{ path: string; url: string | null; isDir: boolean }>;
    nextCursor: string | null;
    write: boolean;
    provider: string | null;
  };
  assert.equal(body.path, "/music");
  assert.equal(body.nextCursor, null);
  assert.equal("total" in body, false);
  assert.equal(body.write, true);
  assert.equal(body.provider, "huggingface");
  assert.equal(body.files[0]?.path, "/music/a.zip");
  assert.equal(
    body.files[0]?.url,
    "https://api.example.com/d/data/music/a.zip",
  );
  assert.equal(body.files[1]?.path, "/music/sub");
  assert.equal(body.files[1]?.url, null);

  harness.storage.info = {
    name: "a.zip",
    size: 3,
    is_dir: false,
    modified: "2026-01-01T00:00:00Z",
  };
  const info = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/info?path=/music/a.zip",
    headers: auth(harness.admin.token),
  });
  assert.equal(info.statusCode, 200, info.body);
  assert.equal((info.json() as { file: { path: string } }).file.path, "/music/a.zip");
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "getInfo",
    args: ["/data/music/a.zip"],
  });
});

test("lazy directory listing and search results are rebased and filtered", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.dirItems = [
    { name: "sub", parent: "/data/music", modified: "2026-01-01T00:00:00Z" },
    { name: "outside", parent: "/other" },
  ];
  harness.storage.searchItems = [
    { parent: "/data/music", name: "a.zip", is_dir: false, size: 3, type: 0 },
    { parent: "/elsewhere", name: "hidden.zip", is_dir: false, size: 1 },
  ];

  const dirs = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/dirs?path=/music",
    headers: auth(harness.admin.token),
  });
  assert.equal(dirs.statusCode, 200, dirs.body);
  assert.deepEqual(dirs.json(), {
    path: "/music",
    dirs: [{ name: "sub", path: "/music/sub", modified: "2026-01-01T00:00:00Z" }],
  });
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "listDirectories",
    args: ["/data/music"],
  });

  const search = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/search?parent=/music&q=zip&scope=recursive",
    headers: auth(harness.admin.token),
  });
  assert.equal(search.statusCode, 200, search.body);
  assert.deepEqual(harness.storage.lastSearch, {
    parent: "/data/music",
    keywords: "zip",
    options: { scope: 1, page: 1, perPage: 30 },
  });
  const searchBody = search.json() as { files: Array<{ path: string }>; total: number };
  assert.equal(searchBody.total, 2);
  assert.deepEqual(
    searchBody.files.map((file) => file.path),
    ["/music/a.zip"],
  );
});

test("mutations enqueue jobs with validated cloud-relative paths", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);
  const fileInfo = { name: "a.zip", size: 3, is_dir: false };

  harness.storage.infos.set("/data/music/a.zip", fileInfo);
  const rename = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/music/a.zip", name: "b.zip", overwrite: true },
  });
  assert.equal(rename.statusCode, 202, rename.body);
  assert.equal(rename.headers["cache-control"], "no-store");
  const renameJob = (rename.json() as { job: Record<string, unknown> }).job;
  assert.equal(renameJob.type, "rename");
  assert.equal(renameJob.status, "pending");
  assert.equal(renameJob.createdBy, harness.admin.user.id);
  assert.deepEqual(renameJob.payload, {
    path: "/music/a.zip",
    name: "b.zip",
    overwrite: true,
  });
  await harness.jobs.whenIdle();
  const renameStatus = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${renameJob.id as string}`,
    headers,
  });
  assert.equal(renameStatus.statusCode, 200, renameStatus.body);
  const renameView = (renameStatus.json() as { job: Record<string, unknown> }).job;
  assert.equal(renameView.status, "completed");
  assert.equal(renameView.processed, 2);
  assert.equal(renameView.total, 2);
  assert.deepEqual(
    harness.storage.calls.filter((call) => call.name === "copyFile"),
    [
      {
        name: "copyFile",
        args: ["/data/music/a.zip", "/data/music/b.zip", { overwrite: true }],
      },
    ],
  );
  assert.deepEqual(
    harness.storage.calls.filter((call) => call.name === "deleteFile"),
    [{ name: "deleteFile", args: ["/data/music/a.zip"] }],
  );

  harness.storage.infos.set("/data/music/a.zip", fileInfo);
  const move = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers,
    payload: { srcDir: "/music", dstDir: "/archive", names: ["a.zip", "a.zip"] },
  });
  assert.equal(move.statusCode, 202, move.body);
  const moveJob = (move.json() as { job: { id: string; payload: Record<string, unknown> } }).job;
  assert.deepEqual(moveJob.payload, {
    srcDir: "/music",
    dstDir: "/archive",
    names: ["a.zip"],
    overwrite: false,
    skipExisting: false,
    merge: false,
  });
  await harness.jobs.whenIdle();
  const moved = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${moveJob.id}`,
    headers,
  });
  assert.equal((moved.json() as { job: { status: string } }).job.status, "completed");
  assert.ok(harness.storage.infos.has("/data/archive/a.zip"));
  assert.equal(harness.storage.infos.has("/data/music/a.zip"), false);

  const copy = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/copy",
    headers,
    payload: { srcDir: "/music", dstDir: "/archive", names: ["sub"], merge: true },
  });
  assert.equal(copy.statusCode, 202, copy.body);
  const copyJob = copy.json() as { job: { id: string; payload: Record<string, unknown> } };
  assert.deepEqual(copyJob.job.payload, {
    srcDir: "/music",
    dstDir: "/archive",
    names: ["sub"],
    overwrite: false,
    skipExisting: false,
    merge: true,
  });
  await harness.jobs.whenIdle();

  harness.storage.infos.set("/data/music/a.zip", fileInfo);
  const remove = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/music", names: ["a.zip"] },
  });
  assert.equal(remove.statusCode, 202, remove.body);
  const removeJob = remove.json() as { job: { id: string } };
  await harness.jobs.whenIdle();
  const removed = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${removeJob.job.id}`,
    headers,
  });
  assert.equal((removed.json() as { job: { status: string } }).job.status, "completed");
  assert.equal(harness.storage.infos.has("/data/music/a.zip"), false);

  const missing = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/music", names: ["missing.zip"] },
  });
  assert.equal(missing.statusCode, 202, missing.body);
  const missingJob = missing.json() as { job: { id: string } };
  await harness.jobs.whenIdle();
  const missingView = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${missingJob.job.id}`,
    headers,
  });
  const missingBody = (missingView.json() as {
    job: { status: string; processed: number; total: number };
  }).job;
  assert.equal(missingBody.status, "completed");
  assert.equal(missingBody.processed, 0);
  assert.equal(missingBody.total, 0);
});

test("cloud mutations reject traversal, root rename and self moves", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);

  const traversal = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/../secret",
    headers,
  });
  assert.equal(traversal.statusCode, 400);
  assert.equal((traversal.json() as { error: string }).error, "invalid_path");

  const nameWithSlash = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/music/a.zip", name: "a/b" },
  });
  assert.equal(nameWithSlash.statusCode, 400);
  assert.equal((nameWithSlash.json() as { error: string }).error, "invalid_input");

  const rootRename = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/", name: "renamed" },
  });
  assert.equal(rootRename.statusCode, 400);

  const moveIntoSelf = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers,
    payload: { srcDir: "/music", dstDir: "/music/sub", names: ["sub"] },
  });
  assert.equal(moveIntoSelf.statusCode, 400);
  assert.match((moveIntoSelf.json() as { message: string }).message, /into itself/);

  const sameDirectory = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/copy",
    headers,
    payload: { srcDir: "/music", dstDir: "/music", names: ["a.zip"] },
  });
  assert.equal(sameDirectory.statusCode, 400);

  const conflictingFlags = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/copy",
    headers,
    payload: {
      srcDir: "/music",
      dstDir: "/archive",
      names: ["a.zip"],
      overwrite: true,
      skipExisting: true,
    },
  });
  assert.equal(conflictingFlags.statusCode, 400);
});

test("upload streams raw bodies to storage", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);

  const uploaded = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/incoming/a.bin",
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: Buffer.from("hello"),
  });
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  assert.deepEqual(uploaded.json(), { ok: true, path: "/incoming/a.bin", size: 5 });

  const upload = harness.storage.uploads[0];
  assert.ok(upload);
  assert.equal(upload.path, "/data/incoming/a.bin");
  assert.equal(upload.body, "hello");
  assert.equal(upload.options.length, 5);
  assert.equal(upload.options.overwrite, false);

  const overwritten = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/incoming/a.bin&overwrite=true",
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: Buffer.from("bye"),
  });
  assert.equal(overwritten.statusCode, 200, overwritten.body);
  assert.equal(harness.storage.uploads[1]?.options.overwrite, true);

  const rootUpload = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/",
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: Buffer.from("x"),
  });
  assert.equal(rootUpload.statusCode, 400);

  const jsonBody = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/incoming/a.bin",
    headers: { ...headers, "content-type": "application/json" },
    payload: { hello: "world" },
  });
  assert.equal(jsonBody.statusCode, 415);
  assert.equal((jsonBody.json() as { error: string }).error, "unsupported_media_type");
  assert.equal(harness.storage.uploads.length, 2);

  const missingType = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/incoming/a.bin",
    headers,
    payload: Buffer.from("hello"),
  });
  assert.equal(missingType.statusCode, 415);
  assert.equal((missingType.json() as { error: string }).error, "unsupported_media_type");
  assert.equal(harness.storage.uploads.length, 2);
});

test("upload enforces the configured size limit", async (t) => {
  const harness = await createHarness({ uploadMaxBytes: 4 });
  t.after(() => harness.close());

  const response = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/a.bin",
    headers: {
      ...auth(harness.admin.token),
      "content-type": "application/octet-stream",
    },
    payload: Buffer.from("hello"),
  });
  assert.equal(response.statusCode, 413);
  assert.equal((response.json() as { error: string }).error, "upload_too_large");
});

test("service rejects bodies that exceed the limit despite Content-Length", async (t) => {
  const { service, db } = createServiceHarness(new FakeCloudStorage(), {
    basePath: "/",
    uploadMaxBytes: 4,
  });
  t.after(() => db.close());
  await assert.rejects(
    () =>
      service.upload({
        path: "/a.bin",
        length: 4,
        source: Readable.from([Buffer.from("hello")]),
      }),
    (error: unknown) => error instanceof CloudError && error.statusCode === 413,
  );
});

test("service upload times out when the request stream stalls", async (t) => {
  const storage = new FakeCloudStorage();
  const { service, db } = createServiceHarness(storage, {
    basePath: "/",
    uploadMaxBytes: 1024,
    streamIdleTimeoutMs: 30,
  });
  t.after(() => db.close());
  const stalled = new Readable({ read() {} });
  stalled.push(Buffer.from("x"));

  await assert.rejects(
    () =>
      service.upload({
        path: "/a.bin",
        length: 10,
        source: stalled,
      }),
    (error: unknown) =>
      error instanceof CloudError &&
      error.statusCode === 408 &&
      error.code === "transfer_timeout",
  );
  assert.equal(storage.uploads.length, 0);
});

test("service rejects uploads whose stream length differs from Content-Length", async (t) => {
  const { service, db } = createServiceHarness(new FakeCloudStorage(), {
    basePath: "/",
    uploadMaxBytes: 1024,
  });
  t.after(() => db.close());
  await assert.rejects(
    () =>
      service.upload({
        path: "/a.bin",
        length: 10,
        source: Readable.from([Buffer.from("hello")]),
      }),
    (error: unknown) =>
      error instanceof CloudError &&
      error.statusCode === 400 &&
      error.code === "length_mismatch",
  );
});

test("reviewers may only browse and modify files inside /SongPackages", async (t) => {
  const harness = await createHarness({
    reviewerEmails: ["reviewer@example.com"],
    superAdminEmails: ["root@example.com"],
  });
  t.after(() => harness.close());
  assert.ok(harness.reviewer);
  assert.ok(harness.superAdmin);
  const headers = auth(harness.reviewer.token);

  const outsideList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music",
    headers,
  });
  assert.equal(outsideList.statusCode, 403);
  assert.equal((outsideList.json() as { error: string }).error, "forbidden");

  const insideList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/SongPackages",
    headers,
  });
  assert.equal(insideList.statusCode, 200, insideList.body);
  assert.equal(harness.storage.lastList?.path, "/data/SongPackages");

  const outsideInfo = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/info?path=/music/a.zip",
    headers,
  });
  assert.equal(outsideInfo.statusCode, 403);

  const outsideDirs = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/dirs?path=/music",
    headers,
  });
  assert.equal(outsideDirs.statusCode, 403);

  const outsideSearch = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/search?parent=/music&q=zip",
    headers,
  });
  assert.equal(outsideSearch.statusCode, 403);

  harness.storage.searchItems = [
    { parent: "/data/SongPackages", name: "inside.zip", is_dir: false, size: 3 },
    { parent: "/data/other", name: "outside.zip", is_dir: false, size: 3 },
  ];
  const insideSearch = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/search?parent=/SongPackages&q=zip&scope=recursive",
    headers,
  });
  assert.equal(insideSearch.statusCode, 200, insideSearch.body);
  assert.deepEqual(
    (insideSearch.json() as { files: Array<{ name: string }> }).files.map((file) => file.name),
    ["inside.zip"],
  );

  for (const [url, payload] of [
    ["/api/admin/cloud/copy", { srcDir: "/SongPackages", dstDir: "/SongPackages/sub", names: ["a.zip"] }],
  ] as const) {
    const response = await harness.app.inject({ method: "POST", url, headers, payload });
    assert.equal(response.statusCode, 403, `${url}: ${response.body}`);
  }
  const upload = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/SongPackages/a.zip",
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: Buffer.from("hello"),
  });
  assert.equal(upload.statusCode, 403);

  harness.storage.infos.set("/data/SongPackages/sub", {
    name: "sub",
    size: 0,
    is_dir: true,
  });
  const renameDirectory = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/SongPackages/sub", name: "renamed" },
  });
  assert.equal(renameDirectory.statusCode, 403);

  harness.storage.infos.set("/data/SongPackages/a.zip", {
    name: "a.zip",
    size: 3,
    is_dir: false,
  });
  const renameFile = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/SongPackages/a.zip", name: "b.zip" },
  });
  assert.equal(renameFile.statusCode, 202, renameFile.body);
  const reviewerRenameJob = (renameFile.json() as { job: { id: string } }).job;
  await harness.jobs.whenIdle();
  const reviewerRenameStatus = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${reviewerRenameJob.id}`,
    headers,
  });
  assert.equal(reviewerRenameStatus.statusCode, 200, reviewerRenameStatus.body);
  assert.equal(
    (reviewerRenameStatus.json() as { job: { status: string } }).job.status,
    "completed",
  );
  assert.ok(harness.storage.infos.has("/data/SongPackages/b.zip"));
  assert.equal(harness.storage.infos.has("/data/SongPackages/a.zip"), false);

  const moveOutside = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers,
    payload: { srcDir: "/SongPackages", dstDir: "/archive", names: ["a.zip"] },
  });
  assert.equal(moveOutside.statusCode, 403);

  harness.storage.infos.set("/data/SongPackages/a.zip", {
    name: "a.zip",
    size: 3,
    is_dir: false,
  });
  const moveInside = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers,
    payload: { srcDir: "/SongPackages", dstDir: "/SongPackages/sub", names: ["a.zip"] },
  });
  assert.equal(moveInside.statusCode, 202, moveInside.body);
  const reviewerMoveJob = (moveInside.json() as { job: { id: string } }).job;
  await harness.jobs.whenIdle();
  const reviewerMoveStatus = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${reviewerMoveJob.id}`,
    headers,
  });
  assert.equal(
    (reviewerMoveStatus.json() as { job: { status: string } }).job.status,
    "completed",
  );
  assert.ok(harness.storage.infos.has("/data/SongPackages/sub/a.zip"));
  assert.equal(harness.storage.infos.has("/data/SongPackages/a.zip"), false);

  harness.storage.infos.set("/data/SongPackages/sub", {
    name: "sub",
    size: 0,
    is_dir: true,
  });
  const removeDirectory = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/SongPackages", names: ["sub"] },
  });
  assert.equal(removeDirectory.statusCode, 403);

  harness.storage.infos.set("/data/SongPackages/a.zip", {
    name: "a.zip",
    size: 3,
    is_dir: false,
  });
  const removeFile = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/SongPackages", names: ["a.zip"] },
  });
  assert.equal(removeFile.statusCode, 202, removeFile.body);
  const reviewerRemoveJob = (removeFile.json() as { job: { id: string } }).job;
  await harness.jobs.whenIdle();
  const reviewerRemoveStatus = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${reviewerRemoveJob.id}`,
    headers,
  });
  assert.equal(
    (reviewerRemoveStatus.json() as { job: { status: string } }).job.status,
    "completed",
  );
  assert.equal(harness.storage.infos.has("/data/SongPackages/a.zip"), false);

  const superAdminList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music",
    headers: auth(harness.superAdmin.token),
  });
  assert.equal(superAdminList.statusCode, 200, superAdminList.body);
});

test("service list validates cursor and perPage bounds", async (t) => {
  const storage = new FakeCloudStorage();
  storage.files = [{ name: "a.zip", size: 1, is_dir: false }];
  const { service, db } = createServiceHarness(storage, { basePath: "/" });
  t.after(() => db.close());

  const defaulted = await service.list({}, FULL_CLOUD_ACCESS);
  assert.equal(storage.lastList?.options?.perPage, 100);
  assert.equal(storage.lastList?.options?.cursor, undefined);
  assert.equal(storage.lastList?.options?.refresh, false);
  assert.equal(defaulted.nextCursor, null);

  storage.nextCursor = "next-token_1";
  const paged = await service.list(
    { cursor: "next-token_1", perPage: 1000, refresh: true },
    FULL_CLOUD_ACCESS,
  );
  assert.deepEqual(storage.lastList?.options, {
    cursor: "next-token_1",
    perPage: 1000,
    refresh: true,
  });
  assert.equal(paged.nextCursor, "next-token_1");

  for (const cursor of ["", "bad cursor", "a".repeat(2049), "token/with?chars"]) {
    await assert.rejects(
      () => service.list({ cursor }, FULL_CLOUD_ACCESS),
      (error: unknown) =>
        error instanceof CloudError &&
        error.statusCode === 400 &&
        error.code === "invalid_input" &&
        error.message === "cursor is invalid",
    );
  }
  for (const perPage of [0, -1, 1001, 1.5]) {
    await assert.rejects(
      () => service.list({ perPage }, FULL_CLOUD_ACCESS),
      (error: unknown) => error instanceof CloudError && error.statusCode === 400,
    );
  }
});

test("list route returns and forwards opaque cursors", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);
  harness.storage.files = [{ name: "a.zip", size: 1, is_dir: false }];
  harness.storage.nextCursor = "tok_+1/=";

  const first = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music&perPage=1",
    headers,
  });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal((first.json() as { nextCursor: string | null }).nextCursor, "tok_+1/=");

  harness.storage.nextCursor = null;
  const second = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music&perPage=1&cursor=tok_%2B1%2F%3D",
    headers,
  });
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(harness.storage.lastList?.options?.cursor, "tok_+1/=");
  assert.equal((second.json() as { nextCursor: string | null }).nextCursor, null);

  const invalid = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music&cursor=bad%20cursor",
    headers,
  });
  assert.equal(invalid.statusCode, 400, invalid.body);
  assert.equal((invalid.json() as { error: string }).error, "invalid_input");
});

test("storage errors keep their upstream status", async (t) => {
  const harness = await createHarness({ reviewerEmails: ["reviewer@example.com"] });
  t.after(() => harness.close());
  assert.ok(harness.reviewer);
  const headers = auth(harness.reviewer.token);

  harness.storage.error = new StorageError("storage rejected rename: no permission", 403);
  const forbidden = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/SongPackages/a.zip", name: "b.zip" },
  });
  assert.equal(forbidden.statusCode, 403);
  assert.equal((forbidden.json() as { error: string }).error, "storage_error");

  harness.storage.error = null;
  harness.storage.info = null;
  const missing = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/info?path=/music/missing.zip",
    headers: auth(harness.admin.token),
  });
  assert.equal(missing.statusCode, 404);
  assert.equal((missing.json() as { error: string }).error, "not_found");
});

test("cloud routes return Fastify validation errors for structural input", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);

  const cases: Array<{
    url: string;
    method?: "GET" | "POST";
    payload?: Record<string, unknown>;
    match: RegExp;
  }> = [
    { url: "/api/admin/cloud/list?perPage=abc", match: /perPage/ },
    { url: "/api/admin/cloud/search?page=0", match: /page/ },
    { url: "/api/admin/cloud/search?q=zip&scope=everything", match: /scope/ },
    { url: "/api/admin/cloud/jobs?limit=0", match: /limit/ },
    {
      url: "/api/admin/cloud/rename",
      method: "POST",
      payload: { path: "/music/a.zip" },
      match: /name/,
    },
    {
      url: "/api/admin/cloud/move",
      method: "POST",
      payload: { srcDir: "/music", dstDir: "/archive" },
      match: /names/,
    },
    {
      url: "/api/admin/cloud/copy",
      method: "POST",
      payload: {
        srcDir: "/music",
        dstDir: "/archive",
        names: ["a.zip"],
        overwrite: "maybe",
      },
      match: /overwrite/,
    },
    {
      url: "/api/admin/cloud/remove",
      method: "POST",
      payload: { dir: "/music" },
      match: /names/,
    },
  ];

  for (const entry of cases) {
    const response = await harness.app.inject({
      method: entry.method ?? "GET",
      url: entry.url,
      headers,
      ...(entry.payload === undefined ? {} : { payload: entry.payload }),
    });
    assert.equal(response.statusCode, 400, `${entry.url}: ${response.body}`);
    const body = response.json() as {
      statusCode: number;
      error: string;
      message: string;
    };
    assert.equal(body.statusCode, 400);
    assert.equal(body.error, "Bad Request");
    assert.match(body.message, entry.match);
  }

  const emptyNames = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/music", names: [] },
  });
  assert.equal(emptyNames.statusCode, 400, emptyNames.body);
  assert.equal((emptyNames.json() as { error: string }).error, "invalid_input");

  const missingKeyword = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/search?parent=/music",
    headers,
  });
  assert.equal(missingKeyword.statusCode, 400, missingKeyword.body);
  assert.equal((missingKeyword.json() as { error: string }).error, "invalid_input");
});

test("cloud responses retain every serialized entry and job field", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);

  harness.storage.files = [
    {
      name: "a.zip",
      size: 3,
      is_dir: false,
      modified: "2026-01-01T00:00:00Z",
      created: "2025-12-31T00:00:00Z",
      type: 0,
    },
    { name: "sub", size: 0, is_dir: true },
  ];
  harness.storage.nextCursor = "next-token_1";

  const listed = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music",
    headers,
  });
  assert.equal(listed.statusCode, 200, listed.body);
  const listBody = listed.json() as {
    path: string;
    files: Array<Record<string, unknown>>;
    nextCursor: string | null;
    write: boolean;
    provider: string | null;
  };
  assert.equal(listBody.nextCursor, "next-token_1");
  assert.equal(listBody.provider, "huggingface");
  assert.equal(listBody.write, true);
  assert.equal("total" in listBody, false);
  assert.deepEqual(Object.keys(listBody.files[0] ?? {}).sort(), [
    "created",
    "hashInfo",
    "isDir",
    "modified",
    "name",
    "path",
    "size",
    "type",
    "url",
  ]);
  assert.deepEqual(listBody.files[0], {
    name: "a.zip",
    path: "/music/a.zip",
    isDir: false,
    size: 3,
    modified: "2026-01-01T00:00:00Z",
    created: "2025-12-31T00:00:00Z",
    type: 0,
    hashInfo: null,
    url: "http://localhost/d/data/music/a.zip",
  });
  assert.equal(listBody.files[1]?.url, null);
  assert.equal(listBody.files[1]?.hashInfo, null);

  harness.storage.searchItems = [
    { parent: "/data/music", name: "a.zip", is_dir: false, size: 3, type: 0 },
  ];
  const searched = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/search?parent=/music&q=zip",
    headers,
  });
  assert.equal(searched.statusCode, 200, searched.body);
  assert.deepEqual(searched.json(), {
    files: [
      {
        name: "a.zip",
        path: "/music/a.zip",
        isDir: false,
        size: 3,
        modified: "",
        created: "",
        type: 0,
        hashInfo: null,
        url: null,
      },
    ],
    total: 1,
  });

  harness.storage.infos.set("/data/music/a.zip", {
    name: "a.zip",
    size: 3,
    is_dir: false,
  });
  const renamed = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/music/a.zip", name: "b.zip" },
  });
  assert.equal(renamed.statusCode, 202, renamed.body);
  const job = (renamed.json() as { job: Record<string, unknown> }).job;
  assert.deepEqual(Object.keys(job).sort(), [
    "createdAt",
    "createdBy",
    "error",
    "finishedAt",
    "id",
    "payload",
    "processed",
    "startedAt",
    "status",
    "summary",
    "total",
    "type",
    "updatedAt",
  ]);
  assert.equal(job.error, null);
  assert.equal(job.summary, null);
  assert.equal(job.startedAt, null);
  assert.equal(job.finishedAt, null);
  assert.equal(job.createdBy, harness.admin.user.id);
  assert.deepEqual(job.payload, {
    path: "/music/a.zip",
    name: "b.zip",
    overwrite: false,
  });
  await harness.jobs.whenIdle();

  const jobs = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/jobs?limit=1",
    headers,
  });
  assert.equal(jobs.statusCode, 200, jobs.body);
  const listedJobs = (jobs.json() as { jobs: Array<Record<string, unknown>> }).jobs;
  assert.equal(listedJobs.length, 1);
  assert.equal(listedJobs[0]?.status, "completed");
  assert.equal(typeof listedJobs[0]?.startedAt, "string");
  assert.equal(typeof listedJobs[0]?.finishedAt, "string");
  assert.equal(listedJobs[0]?.error, null);
});

test("cloud query flags accept booleans, 0/1 and every scope alias", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);
  harness.storage.files = [{ name: "a.zip", size: 1, is_dir: false }];

  const refreshed = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music&refresh=1",
    headers,
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  assert.equal(harness.storage.lastList?.options?.refresh, true);

  const cached = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music&refresh=0",
    headers,
  });
  assert.equal(cached.statusCode, 200, cached.body);
  assert.equal(harness.storage.lastList?.options?.refresh, false);

  const badRefresh = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music&refresh=yes",
    headers,
  });
  assert.equal(badRefresh.statusCode, 400, badRefresh.body);
  assert.equal((badRefresh.json() as { error: string }).error, "Bad Request");

  for (const [scope, expected] of [
    ["0", 0],
    ["1", 1],
    ["folder", 0],
    ["recursive", 1],
  ] as const) {
    const response = await harness.app.inject({
      method: "GET",
      url: `/api/admin/cloud/search?parent=/music&q=zip&scope=${scope}`,
      headers,
    });
    assert.equal(response.statusCode, 200, `${scope}: ${response.body}`);
    assert.equal(harness.storage.lastSearch?.options?.scope, expected);
  }

  for (const [flag, expected] of [
    ["1", true],
    ["0", false],
    ["true", true],
    ["false", false],
  ] as const) {
    const response = await harness.app.inject({
      method: "PUT",
      url: `/api/admin/cloud/upload?path=/incoming/a.bin&overwrite=${flag}`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload: Buffer.from("x"),
    });
    assert.equal(response.statusCode, 200, `${flag}: ${response.body}`);
    assert.equal(harness.storage.uploads.at(-1)?.options.overwrite, expected);
  }

  const badOverwrite = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/incoming/a.bin&overwrite=maybe",
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: Buffer.from("x"),
  });
  assert.equal(badOverwrite.statusCode, 400, badOverwrite.body);
  assert.equal((badOverwrite.json() as { error: string }).error, "Bad Request");
});
