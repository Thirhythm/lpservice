process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { AccountService } from "../src/accounts.js";
import { ChartRegistry } from "../src/chart-registry.js";
import { ChartService } from "../src/charts.js";
import { CloudJobService } from "../src/cloud-jobs.js";
import { CloudService } from "../src/cloud.js";
import type { Config } from "../src/config.js";
import { openDatabase } from "../src/database.js";
import { HashCache } from "../src/hash.js";
import { MailService } from "../src/mails.js";
import { ServiceStateStore } from "../src/service-state.js";
import { Sha256Service } from "../src/sha256.js";
import { Sha256JobService, type Sha256JobView } from "../src/sha256-jobs.js";
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import { VerificationService } from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";
import { FakeStorage } from "./fake-storage.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";
const HELLO_SHA256 = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

interface HarnessOptions {
  objects?: Array<{ path: string; data: string; modified?: string }>;
  publicUrl?: string;
  streamIdleTimeoutMs?: number;
}

async function createHarness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-app-"));
  const cachePath = path.join(directory, "data", "hash-cache.json");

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
      basePath: "/",
      timeoutMs: 5000,
      publicUrl: options.publicUrl,
    },
    accounts: {
      dbPath: path.join(directory, "data", "accounts.db"),
      superAdminEmails: new Set<string>(),
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: 1024 * 1024,
    },
    hashCachePath: cachePath,
    sha256Concurrency: 2,
    metricsDiskRoot: directory,
    streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? 60_000,
    listCacheTtlMs: 10_000,
    authRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
    codeRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
  };

  const storage = new FakeStorage("https://pan.example.com");
  for (const object of options.objects ?? []) {
    storage.put(object.path, object.data, object.modified ?? "2026-01-01T00:00:00.000Z");
  }
  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, storage, concurrency: 2 });
  const sha256Jobs = new Sha256JobService({
    storage,
    sha256,
    basePath: config.storage.basePath,
  });
  const db = openDatabase(config.accounts.dbPath);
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
    basePath: config.storage.basePath,
    chartTracker: registry,
  });
  const cloud = new CloudService({
    storage,
    basePath: config.storage.basePath,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
    jobs,
  });
  const charts = new ChartService({
    storage,
    registry,
    basePath: config.storage.basePath,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
  });
  const serviceState = new ServiceStateStore({ db });
  const app = await buildApp({
    config,
    storage,
    sha256,
    sha256Jobs,
    accounts,
    verification,
    mails,
    cloud,
    charts,
    serviceState,
  });

  return {
    app,
    storage,
    serviceState,
    cache,
    cachePath,
    sha256Jobs,
    async close() {
      await jobs.whenIdle();
      await sha256Jobs.whenIdle();
      await app.close();
      db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("health is public and API endpoints require the key", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const health = await harness.app.inject({ method: "GET", url: "/healthz" });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: "ok" });

  const missing = await harness.app.inject({
    method: "GET",
    url: "/api/download?module=sympathy",
  });
  assert.equal(missing.statusCode, 401);

  const wrong = await harness.app.inject({
    method: "GET",
    url: "/api/download?module=sympathy",
    headers: { "x-api-key": "wrong-key" },
  });
  assert.equal(wrong.statusCode, 401);
});

test("API routes without a declared access policy fail closed", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  harness.app.get("/api/unconfigured", async () => ({ ok: true }));

  const response = await harness.app.inject({
    method: "GET",
    url: "/api/unconfigured",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(response.statusCode, 401);
  assert.equal(response.headers["www-authenticate"], 'Bearer realm="lpservice"');
  assert.deepEqual(response.json(), {
    error: "unauthorized",
    message: "missing or invalid API key",
  });
});

test("account auth endpoints are public; other API endpoints require the key", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const missingCode = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username: "alice", email: "alice@example.com", password: PASSWORD },
  });
  assert.equal(missingCode.statusCode, 400);
  const missingCodeBody = missingCode.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(missingCodeBody.statusCode, 400);
  assert.equal(missingCodeBody.error, "Bad Request");
  assert.match(missingCodeBody.message, /code/);

  const loginWithoutKey = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "nobody@example.com", password: PASSWORD },
  });
  assert.equal(loginWithoutKey.statusCode, 401);
  assert.equal((loginWithoutKey.json() as { error: string }).error, "invalid_credentials");

  const codeResponse = await harness.app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email: "alice@example.com" },
  });
  assert.equal(codeResponse.statusCode, 200, codeResponse.body);

  const registered = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: {
      username: "alice",
      email: "alice@example.com",
      password: PASSWORD,
      code: fakeMail.lastCode("alice@example.com"),
    },
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const token = (registered.json() as { token: string }).token;

  const resetCode = await harness.app.inject({
    method: "POST",
    url: "/api/account/password-reset/code",
    payload: { email: "alice@example.com" },
  });
  assert.equal(resetCode.statusCode, 200, resetCode.body);

  const meWithoutKey = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(meWithoutKey.statusCode, 200, meWithoutKey.body);

  const profileWithoutKey = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${token}` },
    payload: { username: "alice" },
  });
  assert.equal(profileWithoutKey.statusCode, 200, profileWithoutKey.body);

  const mailsWithoutKey = await harness.app.inject({
    method: "GET",
    url: "/api/mails",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(mailsWithoutKey.statusCode, 401);

  const meWithKey = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${token}`, "x-api-key": API_KEY },
  });
  assert.equal(meWithKey.statusCode, 200);

  const reset = await harness.app.inject({
    method: "POST",
    url: "/api/account/password-reset",
    payload: {
      email: "alice@example.com",
      code: fakeMail.lastCode("alice@example.com"),
      newPassword: "newpassword123",
    },
  });
  assert.equal(reset.statusCode, 200, reset.body);

  const relogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "alice@example.com", password: "newpassword123" },
  });
  assert.equal(relogin.statusCode, 200, relogin.body);
});

test("download returns sorted storage links without signatures", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Sympathy/b.zip",
        data: "b".repeat(20),
        modified: "2026-01-02T00:00:00Z",
      },
      {
        path: "/SongPackages/Sympathy/a b#1.zip",
        data: "a".repeat(10),
        modified: "2026-01-01T00:00:00Z",
      },
      { path: "/SongPackages/Sympathy/subdir/placeholder", data: "x" },
    ],
  });
  t.after(() => harness.close());

  const response = await harness.app.inject({
    method: "GET",
    url: "/api/download?module=sympathy",
    headers: {
      "x-api-key": API_KEY,
      host: "api.example.com",
      "x-forwarded-proto": "https",
    },
  });

  assert.equal(response.statusCode, 200);
  const body = response.json() as {
    module: string;
    files: Array<{ name: string; path: string; size: number; modified: string; url: string }>;
  };
  assert.equal(body.module, "sympathy");
  assert.deepEqual(
    body.files.map((file) => file.name),
    ["a b#1.zip", "b.zip"],
  );
  assert.equal(body.files[0]?.path, "SongPackages/Sympathy/a b#1.zip");
  assert.equal(
    body.files[0]?.url,
    "https://api.example.com/d/SongPackages/Sympathy/a%20b%231.zip",
  );
  assert.equal(
    body.files[1]?.url,
    "https://api.example.com/d/SongPackages/Sympathy/b.zip",
  );
  assert.equal(harness.storage.lastPath, "/SongPackages/Sympathy");
});

test("STORAGE_PUBLIC_URL overrides the request origin in download links", async (t) => {
  const harness = await createHarness({
    objects: [{ path: "/SongPackages/Sympathy/a.zip", data: "x" }],
    publicUrl: "https://pan.example.com",
  });
  t.after(() => harness.close());

  const response = await harness.app.inject({
    method: "GET",
    url: "/api/download?module=sympathy",
    headers: {
      "x-api-key": API_KEY,
      host: "api.example.com",
      "x-forwarded-proto": "https",
    },
  });

  assert.equal(response.statusCode, 200);
  const body = response.json() as { files: Array<{ url: string }> };
  assert.equal(
    body.files[0]?.url,
    "https://pan.example.com/d/SongPackages/Sympathy/a.zip",
  );
});

test("download accepts Authorization: Bearer", async (t) => {
  const harness = await createHarness({ objects: [] });
  t.after(() => harness.close());

  const response = await harness.app.inject({
    method: "GET",
    url: "/api/download?module=sympathy",
    headers: { authorization: `Bearer ${API_KEY}` },
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { module: "sympathy", files: [] });
});

test("/d/ proxies object downloads and forwards ranges", async (t) => {
  const harness = await createHarness({
    objects: [{ path: "/SongPackages/Sympathy/hello.txt", data: "hello world" }],
  });
  t.after(() => harness.close());

  const full = await harness.app.inject({
    method: "GET",
    url: "/d/SongPackages/Sympathy/hello.txt",
  });
  assert.equal(full.statusCode, 200, full.body);
  assert.equal(full.body, "hello world");
  assert.equal(full.headers["content-length"], "11");
  assert.equal(full.headers["accept-ranges"], "bytes");

  const ranged = await harness.app.inject({
    method: "GET",
    url: "/d/SongPackages/Sympathy/hello.txt",
    headers: { range: "bytes=0-4" },
  });
  assert.equal(ranged.statusCode, 206, ranged.body);
  assert.equal(ranged.body, "hello");
  assert.equal(ranged.headers["content-range"], "bytes 0-4/11");

  const missing = await harness.app.inject({
    method: "GET",
    url: "/d/SongPackages/Sympathy/missing.txt",
  });
  assert.equal(missing.statusCode, 404);
});

test("/d/ terminates a download whose upstream stream stalls", async (t) => {
  const harness = await createHarness({
    objects: [{ path: "/SongPackages/Sympathy/hello.txt", data: "hello world" }],
    streamIdleTimeoutMs: 30,
  });
  t.after(() => harness.close());

  const stalled = new Readable({ read() {} });
  stalled.push(Buffer.from("hello"));
  harness.storage.download = async () => ({
    status: 200,
    contentLength: "11",
    contentType: "application/octet-stream",
    body: stalled,
  });

  let abortedSignal = false;
  const originalDownload = harness.storage.download;
  harness.storage.download = async (storagePath, options) => {
    options?.signal?.addEventListener("abort", () => {
      abortedSignal = true;
    });
    return originalDownload(storagePath, options);
  };

  const outcome = await Promise.race([
    harness.app
      .inject({ method: "GET", url: "/d/SongPackages/Sympathy/hello.txt" })
      .then(
        (response) => ({ kind: "response" as const, response }),
        (error: unknown) => ({ kind: "error" as const, error }),
      ),
    new Promise<{ kind: "timeout" }>((resolve) => {
      setTimeout(() => resolve({ kind: "timeout" }), 2000);
    }),
  ]);

  assert.notEqual(outcome.kind, "timeout");
  assert.equal(abortedSignal, true);
  if (outcome.kind === "response") {
    assert.notEqual(outcome.response.statusCode, 200);
  }
});

test("/d/ rejects dot segments with 400 instead of 500", async (t) => {
  const harness = await createHarness({
    objects: [{ path: "/SongPackages/Sympathy/hello.txt", data: "hello world" }],
  });
  t.after(() => harness.close());

  for (const url of ["/d/..%2Fetc", "/d/%2e%2e%2Fetc", "/d/foo/%2e%2e%2F..%2Fetc"]) {
    const response = await harness.app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 400, url);
    const body = response.json() as { error: string; message: string };
    assert.equal(body.error, "storage_error");
    assert.equal(body.message, "invalid download path");
  }
});

test("/d/ only serves objects under /SongPackages", async (t) => {
  const harness = await createHarness({
    objects: [
      { path: "/SongPackages/Sympathy/hello.txt", data: "hello world" },
      { path: "/other/file.txt", data: "secret" },
      { path: "/SongPackages/Pending/song.lpz", data: "pending" },
    ],
  });
  t.after(() => harness.close());

  for (const url of ["/d/other/file.txt", "/d/SongPackages", "/d/SongPackages/"]) {
    const response = await harness.app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 404, url);
    assert.deepEqual(response.json(), { error: "not_found", message: "file not found" });
  }

  const pending = await harness.app.inject({
    method: "GET",
    url: "/d/SongPackages/Pending/song.lpz",
  });
  assert.equal(pending.statusCode, 200, pending.body);
  assert.equal(pending.body, "pending");
});

test("/d/ returns 503 while maintenance mode is enabled", async (t) => {
  const harness = await createHarness({
    objects: [{ path: "/SongPackages/Sympathy/hello.txt", data: "hello world" }],
  });
  t.after(() => harness.close());
  harness.serviceState.setMode("maintenance");

  const response = await harness.app.inject({
    method: "GET",
    url: "/d/SongPackages/Sympathy/hello.txt",
  });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.json(), {
    error: "service_maintenance",
    message: "service is under maintenance",
  });
});

test("/d/ serves chart paths inside /SongPackages with headers and ranges", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Pending/song.lpz",
        data: "pending-chart-data",
        modified: "2026-01-02T00:00:00.000Z",
      },
      {
        path: "/SongPackages/Album/album.zip",
        data: "album-chart-data",
        modified: "2026-01-03T00:00:00.000Z",
      },
    ],
  });
  t.after(() => harness.close());

  const full = await harness.app.inject({
    method: "GET",
    url: "/d/SongPackages/Pending/song.lpz",
  });
  assert.equal(full.statusCode, 200, full.body);
  assert.equal(full.body, "pending-chart-data");
  assert.equal(full.headers["content-type"], "application/octet-stream");
  assert.equal(full.headers["content-length"], "18");
  assert.equal(full.headers["accept-ranges"], "bytes");
  assert.equal(full.headers["content-disposition"], undefined);
  assert.equal(full.headers.etag, '"fake-etag"');
  assert.equal(full.headers["last-modified"], "2026-01-02T00:00:00.000Z");
  assert.equal(full.headers["cache-control"], "private, max-age=0");

  const ranged = await harness.app.inject({
    method: "GET",
    url: "/d/SongPackages/Album/album.zip",
    headers: { range: "bytes=0-4" },
  });
  assert.equal(ranged.statusCode, 206, ranged.body);
  assert.equal(ranged.body, "album");
  assert.equal(ranged.headers["content-range"], "bytes 0-4/16");
  assert.equal(ranged.headers["content-length"], "5");
});

test("missing or unknown module returns 400 and lists valid values", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const missing = await harness.app.inject({
    method: "GET",
    url: "/api/download",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(missing.statusCode, 400);
  const missingBody = missing.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(missingBody.statusCode, 400);
  assert.equal(missingBody.error, "Bad Request");
  assert.match(missingBody.message, /module/);

  const missingJobModule = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(missingJobModule.statusCode, 400);
  const missingJobBody = missingJobModule.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(missingJobBody.statusCode, 400);
  assert.equal(missingJobBody.error, "Bad Request");
  assert.match(missingJobBody.message, /module/);

  const invalid = await harness.app.inject({
    method: "GET",
    url: "/api/sha256?module=other",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(invalid.statusCode, 400);
  assert.match(invalid.json<{ message: string }>().message, /valid values: sympathy/);
});

test("sha256 streams objects from storage and persists the hash", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Sympathy/a.zip",
        data: "hello world",
        modified: "2026-01-01T00:00:00Z",
      },
    ],
  });
  t.after(() => harness.close());

  const response = await harness.app.inject({
    method: "GET",
    url: "/api/sha256?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });

  assert.equal(response.statusCode, 200);
  const body = response.json() as {
    module: string;
    files: Array<{ name: string; path: string; size: number; sha256: string }>;
  };
  assert.equal(body.module, "sympathy");
  assert.equal(body.files[0]?.name, "a.zip");
  assert.equal(body.files[0]?.path, "SongPackages/Sympathy/a.zip");
  assert.equal(body.files[0]?.sha256, HELLO_SHA256);

  const persisted = JSON.parse(await readFile(harness.cachePath, "utf8")) as {
    entries: Record<string, { sha256: string }>;
  };
  assert.equal(persisted.entries["/SongPackages/Sympathy/a.zip"]?.sha256, HELLO_SHA256);
});

test("sha256 reuses the cache when size and modified time are unchanged", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Sympathy/a.zip",
        data: "hello world",
        modified: "2026-01-01T00:00:00Z",
      },
    ],
  });
  t.after(() => harness.close());

  const first = await harness.app.inject({
    method: "GET",
    url: "/api/sha256?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(first.statusCode, 200);
  assert.equal(
    (first.json() as { files: Array<{ sha256: string }> }).files[0]?.sha256,
    HELLO_SHA256,
  );

  harness.storage.put(
    "/SongPackages/Sympathy/a.zip",
    "HELLO WORLD",
    "2026-01-01T00:00:00Z",
  );
  const second = await harness.app.inject({
    method: "GET",
    url: "/api/sha256?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(second.statusCode, 200);
  assert.equal(
    (second.json() as { files: Array<{ sha256: string }> }).files[0]?.sha256,
    HELLO_SHA256,
  );
});

test("sha256 isolates per-file failures and keeps cached successes", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Sympathy/a.zip",
        data: "hello world",
        modified: "2026-01-01T00:00:00Z",
      },
      {
        path: "/SongPackages/Sympathy/missing.zip",
        data: "hello",
        modified: "2026-01-01T00:00:00Z",
      },
    ],
  });
  t.after(() => harness.close());

  const downloads: string[] = [];
  const originalDownload = harness.storage.download.bind(harness.storage);
  harness.storage.download = async (storagePath, options) => {
    downloads.push(storagePath);
    if (storagePath.endsWith("/missing.zip")) throw new Error("storage offline");
    return originalDownload(storagePath, options);
  };

  const response = await harness.app.inject({
    method: "GET",
    url: "/api/sha256?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });

  assert.equal(response.statusCode, 200);
  const body = response.json() as {
    module: string;
    files: Array<{
      name: string;
      path: string;
      size: number;
      modified: string;
      sha256: string;
      error?: string;
    }>;
  };
  assert.equal(body.module, "sympathy");
  assert.deepEqual(
    body.files.map((file) => file.name),
    ["a.zip", "missing.zip"],
  );
  const success = body.files[0]!;
  assert.equal(success.path, "SongPackages/Sympathy/a.zip");
  assert.equal(success.sha256, HELLO_SHA256);
  assert.equal("error" in success, false);
  const failed = body.files[1]!;
  assert.equal(failed.name, "missing.zip");
  assert.equal(failed.sha256, "");
  assert.equal(typeof failed.error, "string");
  assert.match(failed.error ?? "", /missing\.zip/);
  assert.deepEqual(downloads, [
    "/SongPackages/Sympathy/a.zip",
    "/SongPackages/Sympathy/missing.zip",
  ]);

  const persisted = JSON.parse(await readFile(harness.cachePath, "utf8")) as {
    entries: Record<string, { sha256: string }>;
  };
  assert.equal(persisted.entries["/SongPackages/Sympathy/a.zip"]?.sha256, HELLO_SHA256);
  assert.equal(persisted.entries["/SongPackages/Sympathy/missing.zip"], undefined);

  const second = await harness.app.inject({
    method: "GET",
    url: "/api/sha256?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(second.statusCode, 200);
  const secondBody = second.json() as typeof body;
  assert.equal(secondBody.files[0]?.sha256, HELLO_SHA256);
  assert.equal(secondBody.files[1]?.sha256, "");
  assert.equal(typeof secondBody.files[1]?.error, "string");
  assert.deepEqual(downloads, [
    "/SongPackages/Sympathy/a.zip",
    "/SongPackages/Sympathy/missing.zip",
    "/SongPackages/Sympathy/missing.zip",
  ]);
});

test("sha256 job refreshes the cache asynchronously and serves it afterwards", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Sympathy/a.zip",
        data: "hello world",
        modified: "2026-01-01T00:00:00Z",
      },
      {
        path: "/SongPackages/Sympathy/b.zip",
        data: "bb",
        modified: "2026-01-01T00:00:00Z",
      },
    ],
  });
  t.after(() => harness.close());

  const downloads: string[] = [];
  const originalDownload = harness.storage.download.bind(harness.storage);
  harness.storage.download = async (storagePath, options) => {
    downloads.push(storagePath);
    return originalDownload(storagePath, options);
  };

  const created = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(created.statusCode, 202, created.body);
  const job = (created.json() as { job: Sha256JobView }).job;
  assert.equal(job.module, "sympathy");
  assert.equal(job.status, "pending");
  assert.equal(job.total, 0);
  assert.equal(job.processed, 0);
  assert.equal(job.succeeded, 0);
  assert.equal(job.failed, 0);
  assert.equal(job.error, null);
  assert.equal(job.startedAt, null);
  assert.equal(job.finishedAt, null);
  assert.equal(typeof job.id, "string");
  assert.equal(typeof job.createdAt, "string");

  const finished = await pollSha256Job(harness.app, job.id);
  assert.equal(finished.status, "completed");
  assert.equal(finished.total, 2);
  assert.equal(finished.processed, 2);
  assert.equal(finished.succeeded, 2);
  assert.equal(finished.failed, 0);
  assert.equal(finished.error, null);
  assert.equal(typeof finished.startedAt, "string");
  assert.equal(typeof finished.finishedAt, "string");
  assert.equal(downloads.length, 2);

  const listing = await harness.app.inject({
    method: "GET",
    url: "/api/sha256?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(listing.statusCode, 200);
  const files = (listing.json() as { files: Array<{ name: string; sha256: string }> }).files;
  assert.deepEqual(
    files.map((file) => [file.name, file.sha256]),
    [
      ["a.zip", HELLO_SHA256],
      ["b.zip", sha256Hex("bb")],
    ],
  );
  assert.equal(downloads.length, 2);
});

test("sha256 job reuses the active job while running", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Sympathy/a.zip",
        data: "hello world",
        modified: "2026-01-01T00:00:00Z",
      },
    ],
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = () => {};
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const originalDownload = harness.storage.download.bind(harness.storage);
  harness.storage.download = async (storagePath, options) => {
    entered();
    await gate;
    return originalDownload(storagePath, options);
  };
  t.after(async () => {
    release();
    await harness.close();
  });

  const first = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(first.statusCode, 202);
  const firstJob = (first.json() as { job: Sha256JobView }).job;
  await enteredPromise;

  const second = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(second.statusCode, 202);
  const secondJob = (second.json() as { job: Sha256JobView }).job;
  assert.equal(secondJob.id, firstJob.id);
  assert.equal(secondJob.status, "running");

  release();
  const finished = await pollSha256Job(harness.app, firstJob.id);
  assert.equal(finished.status, "completed");
  assert.equal(finished.succeeded, 1);
});

test("sha256 job completes with per-file failures counted", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Sympathy/a.zip",
        data: "hello world",
        modified: "2026-01-01T00:00:00Z",
      },
      {
        path: "/SongPackages/Sympathy/b.zip",
        data: "bb",
        modified: "2026-01-01T00:00:00Z",
      },
    ],
  });
  t.after(() => harness.close());

  const originalDownload = harness.storage.download.bind(harness.storage);
  harness.storage.download = async (storagePath, options) => {
    if (storagePath.endsWith("/b.zip")) throw new Error("storage offline");
    return originalDownload(storagePath, options);
  };

  const created = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(created.statusCode, 202);
  const job = (created.json() as { job: Sha256JobView }).job;
  const finished = await pollSha256Job(harness.app, job.id);
  assert.equal(finished.status, "completed");
  assert.equal(finished.total, 2);
  assert.equal(finished.processed, 2);
  assert.equal(finished.succeeded, 1);
  assert.equal(finished.failed, 1);
  assert.equal(finished.error, null);
});

test("sha256 job fails when the module cannot be listed", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.listFiles = async () => {
    throw new Error("listing unavailable");
  };

  const created = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(created.statusCode, 202);
  const job = (created.json() as { job: Sha256JobView }).job;
  const finished = await pollSha256Job(harness.app, job.id);
  assert.equal(finished.status, "failed");
  assert.equal(finished.error, "listing unavailable");
  assert.equal(finished.total, 0);
  assert.equal(finished.processed, 0);
  assert.equal(typeof finished.finishedAt, "string");
});

test("sha256 job API enforces access, validation, maintenance and not-found", async (t) => {
  const harness = await createHarness({
    objects: [{ path: "/SongPackages/Sympathy/a.zip", data: "hello world" }],
  });
  t.after(() => harness.close());

  const missingKey = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=sympathy",
  });
  assert.equal(missingKey.statusCode, 401);

  const wrongKey = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=sympathy",
    headers: { "x-api-key": "wrong-key" },
  });
  assert.equal(wrongKey.statusCode, 401);

  const missingIdKey = await harness.app.inject({
    method: "GET",
    url: "/api/sha256/jobs/00000000-0000-0000-0000-000000000000",
  });
  assert.equal(missingIdKey.statusCode, 401);

  const invalidModule = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=other",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(invalidModule.statusCode, 400);
  assert.equal((invalidModule.json() as { error: string }).error, "invalid_module");

  const unknownJob = await harness.app.inject({
    method: "GET",
    url: "/api/sha256/jobs/00000000-0000-0000-0000-000000000000",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(unknownJob.statusCode, 404);
  const unknownBody = unknownJob.json() as { error: string; message: string };
  assert.equal(unknownBody.error, "not_found");
  assert.equal(typeof unknownBody.message, "string");

  harness.serviceState.setMode("maintenance");

  const maintenancePost = await harness.app.inject({
    method: "POST",
    url: "/api/sha256/jobs?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(maintenancePost.statusCode, 503);

  const maintenanceGet = await harness.app.inject({
    method: "GET",
    url: "/api/sha256/jobs/00000000-0000-0000-0000-000000000000",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(maintenanceGet.statusCode, 503);
});

async function pollSha256Job(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  id: string,
  timeoutMs = 2000,
): Promise<Sha256JobView> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const response = await app.inject({
      method: "GET",
      url: `/api/sha256/jobs/${id}`,
      headers: { "x-api-key": API_KEY },
    });
    assert.equal(response.statusCode, 200, response.body);
    const job = (response.json() as { job: Sha256JobView }).job;
    if (job.status === "completed" || job.status === "failed") return job;
    if (Date.now() > deadline) {
      throw new Error(`sha256 job did not finish in time: ${JSON.stringify(job)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}
