process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { AccountService } from "../src/accounts.js";
import { ChartRegistry } from "../src/chart-registry.js";
import { ChartService } from "../src/charts.js";
import { CloudService } from "../src/cloud.js";
import type { Config } from "../src/config.js";
import { openDatabase } from "../src/database.js";
import { HashCache } from "../src/hash.js";
import { MailService } from "../src/mails.js";
import { ServiceStateStore } from "../src/service-state.js";
import { Sha256Service } from "../src/sha256.js";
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
}

async function createHarness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-app-"));
  const cachePath = path.join(directory, "data", "hash-cache.json");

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
      basePath: "/",
      timeoutMs: 5000,
      publicUrl: options.publicUrl,
    },
    accounts: {
      dbPath: path.join(directory, "data", "accounts.db"),
      adminEmails: new Set<string>(),
      superAdminEmails: new Set<string>(),
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: 1024 * 1024,
    },
    hashCachePath: cachePath,
    sha256Concurrency: 2,
    metricsDiskRoot: directory,
  };

  const storage = new FakeStorage("https://pan.example.com");
  for (const object of options.objects ?? []) {
    storage.put(object.path, object.data, object.modified ?? "2026-01-01T00:00:00.000Z");
  }
  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, storage, concurrency: 2 });
  const db = openDatabase(config.accounts.dbPath);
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
    basePath: config.storage.basePath,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
    chartTracker: registry,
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
    cache,
    cachePath,
    async close() {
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

test("account auth endpoints are public; other API endpoints require the key", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const missingCode = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username: "alice", email: "alice@example.com", password: PASSWORD },
  });
  assert.equal(missingCode.statusCode, 400);
  assert.equal((missingCode.json() as { error: string }).error, "invalid_code");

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

test("missing or unknown module returns 400 and lists valid values", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const missing = await harness.app.inject({
    method: "GET",
    url: "/api/download",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(missing.statusCode, 400);
  assert.match(missing.json<{ message: string }>().message, /module is required/);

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

test("sha256 returns 502 when the file cannot be read", async (t) => {
  const harness = await createHarness({
    objects: [
      {
        path: "/SongPackages/Sympathy/missing.zip",
        data: "hello world",
        modified: "2026-01-01T00:00:00Z",
      },
    ],
  });
  t.after(() => harness.close());
  harness.storage.download = async () => {
    throw new Error("storage offline");
  };

  const response = await harness.app.inject({
    method: "GET",
    url: "/api/sha256?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });

  assert.equal(response.statusCode, 502);
  const body = response.json() as { error: string; message: string };
  assert.equal(body.error, "hash_failed");
  assert.match(body.message, /missing\.zip/);
});
