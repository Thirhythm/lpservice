process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountService } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { openDatabase } from "../src/database.js";
import { HashCache } from "../src/hash.js";
import { MailService } from "../src/mails.js";
import type { OpenListApi, OpenListFileObject } from "../src/openlist.js";
import { Sha256Service } from "../src/sha256.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";

class FakeOpenList implements OpenListApi {
  async listFiles(): Promise<OpenListFileObject[]> {
    return [];
  }

  async getSiteUrl(): Promise<string> {
    return "https://pan.example.com";
  }
}

interface HarnessOptions {
  adminEmails?: string[];
  now?: () => Date;
}

async function createHarness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lpserver-accounts-"));
  const localRoot = path.join(directory, "openlist");
  const cachePath = path.join(directory, "data", "hash-cache.json");
  await mkdir(localRoot, { recursive: true });

  const adminEmails = new Set((options.adminEmails ?? []).map((email) => email.toLowerCase()));
  const config: Config = {
    port: 3000,
    host: "127.0.0.1",
    apiKey: API_KEY,
    openlist: {
      baseUrl: "http://127.0.0.1:5244",
      basePath: "/",
      localRoot,
      timeoutMs: 5000,
    },
    accounts: {
      dbPath: path.join(directory, "data", "accounts.db"),
      adminEmails,
      tokenTtlDays: 30,
    },
    hashCachePath: cachePath,
    sha256Concurrency: 2,
  };

  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, localRoot, basePath: "/", concurrency: 2 });
  const db = openDatabase(config.accounts.dbPath);
  const accounts = new AccountService({
    db,
    adminEmails,
    tokenTtlDays: config.accounts.tokenTtlDays,
    now: options.now,
  });
  const mails = new MailService({ db, now: options.now });
  const app = await buildApp({
    config,
    openlist: new FakeOpenList(),
    sha256,
    accounts,
    mails,
  });

  return {
    app,
    async close() {
      await app.close();
      db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

type RegisterBody = {
  token: string;
  expiresAt: string;
  user: { id: string; username: string; email: string; role: string; status: string };
};

async function register(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  username: string,
  email: string,
) {
  const response = await app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username, email, password: PASSWORD },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json() as RegisterBody;
}

test("register, login by username or email, me and logout", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const registered = await register(harness.app, "Alice", "alice@example.com");
  assert.equal(registered.user.username, "Alice");
  assert.equal(registered.user.email, "alice@example.com");
  assert.equal(registered.user.role, "user");
  assert.equal(registered.user.status, "active");
  assert.ok(registered.token.length > 20);

  for (const identifier of ["alice", "alice@example.com", "ALICE@EXAMPLE.COM"]) {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/account/login",
      payload: { identifier, password: PASSWORD },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((response.json() as RegisterBody).user.username, "Alice");
  }

  const wrongPassword = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { identifier: "alice", password: "wrong-password" },
  });
  assert.equal(wrongPassword.statusCode, 401);
  assert.equal((wrongPassword.json() as { error: string }).error, "invalid_credentials");

  const unknown = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { identifier: "nobody", password: PASSWORD },
  });
  assert.equal(unknown.statusCode, 401);

  const me = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${registered.token}` },
  });
  assert.equal(me.statusCode, 200);
  assert.equal((me.json() as RegisterBody).user.username, "Alice");

  const logout = await harness.app.inject({
    method: "POST",
    url: "/api/account/logout",
    headers: { authorization: `Bearer ${registered.token}` },
  });
  assert.equal(logout.statusCode, 200);

  const afterLogout = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${registered.token}` },
  });
  assert.equal(afterLogout.statusCode, 401);
});

test("register rejects duplicates and invalid fields", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  await register(harness.app, "Alice", "alice@example.com");

  const duplicateUsername = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username: "ALICE", email: "other@example.com", password: PASSWORD },
  });
  assert.equal(duplicateUsername.statusCode, 409);
  assert.equal((duplicateUsername.json() as { error: string }).error, "account_exists");

  const duplicateEmail = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username: "bob", email: "ALICE@example.com", password: PASSWORD },
  });
  assert.equal(duplicateEmail.statusCode, 409);

  const invalidUsername = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username: "ab", email: "bob@example.com", password: PASSWORD },
  });
  assert.equal(invalidUsername.statusCode, 400);

  const invalidEmail = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username: "bob", email: "not-an-email", password: PASSWORD },
  });
  assert.equal(invalidEmail.statusCode, 400);

  const shortPassword = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username: "bob", email: "bob@example.com", password: "short" },
  });
  assert.equal(shortPassword.statusCode, 400);
});

test("ADMIN_EMAILS grants the admin role on registration", async (t) => {
  const harness = await createHarness({ adminEmails: ["Boss@Example.com"] });
  t.after(() => harness.close());

  const boss = await register(harness.app, "boss", "boss@example.com");
  assert.equal(boss.user.role, "admin");

  const regular = await register(harness.app, "regular", "regular@example.com");
  assert.equal(regular.user.role, "user");
});

test("config sync uses version optimistic locking and size limits", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const { token } = await register(harness.app, "alice", "alice@example.com");
  const headers = { authorization: `Bearer ${token}` };

  const empty = await harness.app.inject({
    method: "GET",
    url: "/api/account/config",
    headers,
  });
  assert.equal(empty.statusCode, 200);
  assert.deepEqual(empty.json(), { version: 0, config: null, updatedAt: null });

  const first = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers,
    payload: { version: 0, config: { theme: "dark", modules: ["sympathy"] } },
  });
  assert.equal(first.statusCode, 200, first.body);
  const firstBody = first.json() as { version: number; config: unknown; updatedAt: string };
  assert.equal(firstBody.version, 1);
  assert.deepEqual(firstBody.config, { theme: "dark", modules: ["sympathy"] });

  const stale = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers,
    payload: { version: 0, config: { theme: "light" } },
  });
  assert.equal(stale.statusCode, 409);
  const staleBody = stale.json() as { error: string; version: number };
  assert.equal(staleBody.error, "version_conflict");
  assert.equal(staleBody.version, 1);

  const second = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers,
    payload: { version: 1, config: [1, 2, 3] },
  });
  assert.equal(second.statusCode, 200);
  assert.equal((second.json() as { version: number }).version, 2);

  const fetched = await harness.app.inject({
    method: "GET",
    url: "/api/account/config",
    headers,
  });
  assert.deepEqual((fetched.json() as { config: unknown }).config, [1, 2, 3]);

  const missingConfig = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers,
    payload: { version: 2 },
  });
  assert.equal(missingConfig.statusCode, 400);

  const huge = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers,
    payload: { version: 2, config: { blob: "x".repeat(1024 * 1024 + 1) } },
  });
  assert.equal(huge.statusCode, 413);
  assert.equal((huge.json() as { error: string }).error, "config_too_large");

  const anonymous = await harness.app.inject({
    method: "GET",
    url: "/api/account/config",
  });
  assert.equal(anonymous.statusCode, 401);
});

test("account tokens do not replace the API key on download endpoints", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const { token } = await register(harness.app, "alice", "alice@example.com");

  const withToken = await harness.app.inject({
    method: "GET",
    url: "/api/download?module=sympathy",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(withToken.statusCode, 401);

  const withApiKey = await harness.app.inject({
    method: "GET",
    url: "/api/download?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(withApiKey.statusCode, 200);
});

test("session tokens expire and slide with use", async (t) => {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const db = openDatabase(":memory:");
  const service = new AccountService({
    db,
    adminEmails: new Set<string>(),
    tokenTtlDays: 1,
    now: () => current,
  });
  t.after(() => db.close());

  const { token } = await service.register({
    username: "timeuser",
    email: "time@example.com",
    password: PASSWORD,
  });
  assert.equal(service.authenticate(token)?.username, "timeuser");

  current = new Date("2026-01-01T12:00:00.000Z");
  assert.equal(service.authenticate(token)?.username, "timeuser");

  current = new Date("2026-01-02T13:00:00.000Z");
  assert.equal(service.authenticate(token), undefined);
});
