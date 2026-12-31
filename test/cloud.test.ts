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
import { CloudError, CloudService } from "../src/cloud.js";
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
  dirItems: StorageDirectoryEntry[] = [];
  searchItems: StorageSearchEntry[] = [];
  lastList: { path: string; options?: StorageListOptions } | null = null;
  lastSearch: { parent: string; keywords: string; options?: StorageSearchOptions } | null = null;
  calls: Array<{ name: string; args: unknown[] }> = [];
  uploads: Array<{ path: string; body: string; options: StorageUploadOptions }> = [];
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
    return { content: this.files, total: this.files.length, write: true, provider: "huggingface" };
  }

  async getInfo(storagePath: string): Promise<StorageFileInfo> {
    this.throwIfConfigured();
    this.calls.push({ name: "getInfo", args: [storagePath] });
    if (!this.info) throw new StorageError("storage path not found", 404);
    return this.info;
  }

  async getDirectories(storagePath: string): Promise<StorageDirectoryEntry[]> {
    this.throwIfConfigured();
    this.calls.push({ name: "getDirectories", args: [storagePath] });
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

  async makeDirectory(storagePath: string): Promise<void> {
    this.throwIfConfigured();
    this.calls.push({ name: "makeDirectory", args: [storagePath] });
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

  async remove(dir: string, names: string[]): Promise<void> {
    this.throwIfConfigured();
    this.calls.push({ name: "remove", args: [dir, names] });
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
      adminEmails: new Set(["admin@example.com"]),
      superAdminEmails: new Set(options.superAdminEmails ?? []),
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: options.uploadMaxBytes ?? 1024,
    },
    hashCachePath: cachePath,
    sha256Concurrency: 1,
    metricsDiskRoot: tmpdir(),
  };

  const storage = new FakeCloudStorage();
  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, storage, concurrency: 1 });
  const accounts = new AccountService({
    db,
    adminEmails: config.accounts.adminEmails,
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
  const cloud = new CloudService({
    storage,
    basePath: BASE_PATH,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
    chartTracker: registry,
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
    serviceState,
    admin,
    user,
    reviewer,
    superAdmin,
    async close() {
      await app.close();
      db.close();
    },
  };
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
    url: "/api/admin/cloud/list?path=/music&page=2&perPage=10&refresh=true",
    headers: {
      ...auth(harness.admin.token),
      host: "api.example.com",
      "x-forwarded-proto": "https",
    },
  });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.deepEqual(harness.storage.lastList, {
    path: "/data/music",
    options: { page: 2, perPage: 10, refresh: true },
  });

  const body = listed.json() as {
    path: string;
    files: Array<{ path: string; url: string | null; isDir: boolean }>;
    total: number;
    write: boolean;
    provider: string | null;
  };
  assert.equal(body.path, "/music");
  assert.equal(body.total, 2);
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

test("directory tree and search results are rebased and filtered", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.dirItems = [
    { name: "sub", parent: "/data/music", modified: "2026-01-01T00:00:00Z" },
    { name: "nested", parent: "/data/music/sub" },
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
    dirs: [
      { name: "sub", path: "/music/sub", modified: "2026-01-01T00:00:00Z" },
      { name: "nested", path: "/music/sub/nested", modified: "" },
    ],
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

test("mutations validate names and forward cloud-relative paths", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);

  const mkdir = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/mkdir",
    headers,
    payload: { parent: "/music", name: "new" },
  });
  assert.equal(mkdir.statusCode, 200, mkdir.body);
  assert.deepEqual(mkdir.json(), { ok: true, path: "/music/new" });
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "makeDirectory",
    args: ["/data/music/new"],
  });

  const rename = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/music/a.zip", name: "b.zip", overwrite: true },
  });
  assert.equal(rename.statusCode, 200, rename.body);
  assert.deepEqual(rename.json(), { ok: true, path: "/music/b.zip" });
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "rename",
    args: ["/data/music/a.zip", "b.zip", true],
  });

  const move = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers,
    payload: { srcDir: "/music", dstDir: "/archive", names: ["a.zip", "a.zip"] },
  });
  assert.equal(move.statusCode, 200, move.body);
  assert.deepEqual(move.json(), { ok: true, count: 1 });
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "move",
    args: [
      "/data/music",
      "/data/archive",
      ["a.zip"],
      { overwrite: false, skipExisting: false, merge: false },
    ],
  });

  const copy = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/copy",
    headers,
    payload: { srcDir: "/music", dstDir: "/archive", names: ["sub"], merge: true },
  });
  assert.equal(copy.statusCode, 200, copy.body);
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "copy",
    args: [
      "/data/music",
      "/data/archive",
      ["sub"],
      { overwrite: false, skipExisting: false, merge: true },
    ],
  });

  const remove = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/music", names: ["a.zip"] },
  });
  assert.equal(remove.statusCode, 200, remove.body);
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "remove",
    args: ["/data/music", ["a.zip"]],
  });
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
    url: "/api/admin/cloud/mkdir",
    headers,
    payload: { parent: "/music", name: "a/b" },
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

test("service rejects bodies that exceed the limit despite Content-Length", async () => {
  const service = new CloudService({
    storage: new FakeCloudStorage(),
    basePath: "/",
    uploadMaxBytes: 4,
  });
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
    ["/api/admin/cloud/mkdir", { parent: "/SongPackages", name: "new" }],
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

  harness.storage.info = { name: "sub", size: 0, is_dir: true };
  const renameDirectory = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/SongPackages/sub", name: "renamed" },
  });
  assert.equal(renameDirectory.statusCode, 403);

  harness.storage.info = { name: "a.zip", size: 3, is_dir: false };
  const renameFile = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/SongPackages/a.zip", name: "b.zip" },
  });
  assert.equal(renameFile.statusCode, 200, renameFile.body);
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "rename",
    args: ["/data/SongPackages/a.zip", "b.zip", false],
  });

  const moveOutside = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers,
    payload: { srcDir: "/SongPackages", dstDir: "/archive", names: ["a.zip"] },
  });
  assert.equal(moveOutside.statusCode, 403);

  const moveInside = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers,
    payload: { srcDir: "/SongPackages", dstDir: "/SongPackages/sub", names: ["a.zip"] },
  });
  assert.equal(moveInside.statusCode, 200, moveInside.body);
  assert.deepEqual(harness.storage.calls.at(-1), {
    name: "move",
    args: [
      "/data/SongPackages",
      "/data/SongPackages/sub",
      ["a.zip"],
      { overwrite: false, skipExisting: false, merge: false },
    ],
  });

  harness.storage.info = { name: "sub", size: 0, is_dir: true };
  const removeDirectory = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/SongPackages", names: ["sub"] },
  });
  assert.equal(removeDirectory.statusCode, 403);

  harness.storage.info = { name: "a.zip", size: 3, is_dir: false };
  const removeFile = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/SongPackages", names: ["a.zip"] },
  });
  assert.equal(removeFile.statusCode, 200, removeFile.body);

  const superAdminList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/list?path=/music",
    headers: auth(harness.superAdmin.token),
  });
  assert.equal(superAdminList.statusCode, 200, superAdminList.body);
});

test("storage errors keep their upstream status", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);

  harness.storage.error = new StorageError("storage rejected mkdir: no permission", 403);
  const forbidden = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/mkdir",
    headers,
    payload: { parent: "/music", name: "new" },
  });
  assert.equal(forbidden.statusCode, 403);
  assert.equal((forbidden.json() as { error: string }).error, "storage_error");

  harness.storage.error = null;
  harness.storage.info = null;
  const missing = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/info?path=/music/missing.zip",
    headers,
  });
  assert.equal(missing.statusCode, 404);
  assert.equal((missing.json() as { error: string }).error, "not_found");
});
