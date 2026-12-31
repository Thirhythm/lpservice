process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountError, AccountService } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { ChartRegistry } from "../src/chart-registry.js";
import { ChartService } from "../src/charts.js";
import { CloudJobService } from "../src/cloud-jobs.js";
import { CloudService } from "../src/cloud.js";
import type { Config, RateLimitConfig } from "../src/config.js";
import { openDatabase } from "../src/database.js";
import { HashCache } from "../src/hash.js";
import { MailService } from "../src/mails.js";
import { ServiceStateStore } from "../src/service-state.js";
import { Sha256Service } from "../src/sha256.js";
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import {
  CODE_TTL_MINUTES,
  RESEND_INTERVAL_SECONDS,
  VerificationService,
} from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";
import { FakeStorage } from "./fake-storage.js";
import { installDefaultApiKey } from "./test-api-key.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";

interface HarnessOptions {
  superAdminEmails?: string[];
  now?: () => Date;
  authRateLimit?: RateLimitConfig;
  codeRateLimit?: RateLimitConfig;
}

async function createHarness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-accounts-"));
  const cachePath = path.join(directory, "data", "hash-cache.json");

  const superAdminEmails = new Set(
    (options.superAdminEmails ?? []).map((email) => email.toLowerCase()),
  );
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
    },
    accounts: {
      dbPath: path.join(directory, "data", "accounts.db"),
      superAdminEmails,
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: 1024 * 1024,
    },
    hashCachePath: cachePath,
    sha256Concurrency: 2,
    metricsDiskRoot: directory,
    streamIdleTimeoutMs: 60_000,
    listCacheTtlMs: 10_000,
    authRateLimit: options.authRateLimit ?? { windowSeconds: 60, maxRequests: 10_000 },
    codeRateLimit: options.codeRateLimit ?? { windowSeconds: 60, maxRequests: 10_000 },
  };

  const storage = new FakeStorage();
  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, storage, concurrency: 2 });
  const db = openDatabase(config.accounts.dbPath);
  const accounts = new AccountService({
    db,
    superAdminEmails,
    tokenTtlDays: config.accounts.tokenTtlDays,
    allowedEmailDomains: new Set([...ALLOWED_EMAIL_DOMAINS, "example.com"]),
    now: options.now,
  });
  const verification = new VerificationService({
    db,
    mail: fakeMail,
    emailExists: (email) => accounts.emailExists(email),
    allowedDomains: new Set([...ALLOWED_EMAIL_DOMAINS, "example.com"]),
    now: options.now,
  });
  const mails = new MailService({ db, now: options.now });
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
    accounts,
    verification,
    mails,
    cloud,
    charts,
    serviceState,
  });
  const rawInject = installDefaultApiKey(app, API_KEY);

  return {
    app,
    rawInject,
    serviceState,
    async close() {
      await jobs.whenIdle();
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

async function requestCode(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  email: string,
) {
  const response = await app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email },
  });
  assert.equal(response.statusCode, 200, response.body);
  return fakeMail.lastCode(email);
}

async function requestEmailChangeCode(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  token: string,
  email: string,
) {
  const response = await app.inject({
    method: "POST",
    url: "/api/account/email-change/code",
    headers: { authorization: `Bearer ${token}` },
    payload: { email },
  });
  assert.equal(response.statusCode, 200, response.body);
  return fakeMail.lastCode(email);
}

async function register(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  username: string,
  email: string,
) {
  const code = await requestCode(app, email);
  const response = await app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username, email, password: PASSWORD, code },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json() as RegisterBody;
}

test("register, login by email, me and logout", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const registered = await register(harness.app, "Alice", "alice@example.com");
  assert.equal(registered.user.username, "Alice");
  assert.equal(registered.user.email, "alice@example.com");
  assert.equal(registered.user.role, "user");
  assert.equal(registered.user.status, "active");
  assert.ok(registered.token.length > 20);

  for (const email of ["alice@example.com", "ALICE@EXAMPLE.COM"]) {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/account/login",
      payload: { email, password: PASSWORD },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((response.json() as RegisterBody).user.username, "Alice");
  }

  const usernameLogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { identifier: "alice", password: PASSWORD },
  });
  assert.equal(usernameLogin.statusCode, 400);

  const wrongPassword = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "alice@example.com", password: "wrong-password" },
  });
  assert.equal(wrongPassword.statusCode, 401);
  assert.equal((wrongPassword.json() as { error: string }).error, "invalid_credentials");

  const unknown = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "nobody@example.com", password: PASSWORD },
  });
  assert.equal(unknown.statusCode, 401);
  assert.equal((unknown.json() as { error: string }).error, "invalid_credentials");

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
    payload: {
      username: "ALICE",
      email: "other1@example.com",
      password: PASSWORD,
      code: await requestCode(harness.app, "other1@example.com"),
    },
  });
  assert.equal(duplicateUsername.statusCode, 409);
  assert.equal((duplicateUsername.json() as { error: string }).error, "account_exists");

  const mailCountBefore = fakeMail.sent.length;
  const duplicateEmail = await harness.app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email: "ALICE@example.com" },
  });
  assert.equal(duplicateEmail.statusCode, 200, duplicateEmail.body);
  assert.deepEqual(duplicateEmail.json(), {
    ok: true,
    retryAfterSeconds: RESEND_INTERVAL_SECONDS,
    expiresInSeconds: CODE_TTL_MINUTES * 60,
  });
  assert.equal(fakeMail.sent.length, mailCountBefore);

  const invalidUsername = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: {
      username: "a",
      email: "bob1@example.com",
      password: PASSWORD,
      code: await requestCode(harness.app, "bob1@example.com"),
    },
  });
  assert.equal(invalidUsername.statusCode, 400);

  const invalidEmail = await harness.app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email: "not-an-email" },
  });
  assert.equal(invalidEmail.statusCode, 400);

  const shortPassword = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: {
      username: "bob",
      email: "bob2@example.com",
      password: "short",
      code: await requestCode(harness.app, "bob2@example.com"),
    },
  });
  assert.equal(shortPassword.statusCode, 400);
});

test("chinese usernames are supported and normalized with NFKC", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const zhangsan = await register(harness.app, "张三", "zhangsan@example.com");
  assert.equal(zhangsan.user.username, "张三");

  const login = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "zhangsan@example.com", password: PASSWORD },
  });
  assert.equal(login.statusCode, 200, login.body);
  assert.equal((login.json() as RegisterBody).user.username, "张三");

  const duplicateChinese = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: {
      username: " 张三 ",
      email: "zhangsan2@example.com",
      password: PASSWORD,
      code: await requestCode(harness.app, "zhangsan2@example.com"),
    },
  });
  assert.equal(duplicateChinese.statusCode, 409);

  await register(harness.app, "Alice", "alice@example.com");
  const fullWidth = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: {
      username: "ＡＬＩＣＥ",
      email: "alice2@example.com",
      password: PASSWORD,
      code: await requestCode(harness.app, "alice2@example.com"),
    },
  });
  assert.equal(fullWidth.statusCode, 409);
  assert.equal((fullWidth.json() as { error: string }).error, "account_exists");
});

test("changing the account email requires a verified mainstream address", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const alice = await register(harness.app, "Alice", "alice@example.com");
  await register(harness.app, "bob", "bob@example.com");
  const auth = { authorization: `Bearer ${alice.token}` };

  const sameEmail = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: auth,
    payload: { email: "alice@example.com" },
  });
  assert.equal(sameEmail.statusCode, 200, sameEmail.body);

  const unsupported = await harness.app.inject({
    method: "POST",
    url: "/api/account/email-change/code",
    headers: auth,
    payload: { email: "alice@example.org" },
  });
  assert.equal(unsupported.statusCode, 400);
  assert.equal((unsupported.json() as { error: string }).error, "email_not_allowed");

  const mailCountBefore = fakeMail.sent.length;
  const taken = await harness.app.inject({
    method: "POST",
    url: "/api/account/email-change/code",
    headers: auth,
    payload: { email: "bob@example.com" },
  });
  assert.equal(taken.statusCode, 200, taken.body);
  assert.deepEqual(taken.json(), {
    ok: true,
    retryAfterSeconds: RESEND_INTERVAL_SECONDS,
    expiresInSeconds: CODE_TTL_MINUTES * 60,
  });
  assert.equal(fakeMail.sent.length, mailCountBefore);

  const codeResponse = await harness.app.inject({
    method: "POST",
    url: "/api/account/email-change/code",
    headers: auth,
    payload: { email: "alice2@example.com" },
  });
  assert.equal(codeResponse.statusCode, 200, codeResponse.body);
  const code = fakeMail.lastCode("alice2@example.com");
  const wrong = code === "000000" ? "000001" : "000000";

  const missingCode = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: auth,
    payload: { email: "alice2@example.com" },
  });
  assert.equal(missingCode.statusCode, 400);

  const wrongCode = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: auth,
    payload: { email: "alice2@example.com", code: wrong },
  });
  assert.equal(wrongCode.statusCode, 400);
  assert.equal((wrongCode.json() as { error: string }).error, "invalid_code");

  const updated = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: auth,
    payload: { email: "alice2@example.com", code },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(
    updated.json<{ user: { email: string } }>().user.email,
    "alice2@example.com",
  );

  const relogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "alice2@example.com", password: PASSWORD },
  });
  assert.equal(relogin.statusCode, 200, relogin.body);
});

test("SUPER_ADMIN_EMAILS bootstraps only the first superadmin registration", async (t) => {
  const harness = await createHarness({
    superAdminEmails: ["root@example.com", "both@example.com"],
  });
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  assert.equal(root.user.role, "superadmin");

  const both = await register(harness.app, "both", "both@example.com");
  assert.equal(both.user.role, "user");

  const regular = await register(harness.app, "regular", "regular@example.com");
  assert.equal(regular.user.role, "user");
});

test("a listed email bootstraps superadmin when no superadmin exists yet", async (t) => {
  const harness = await createHarness({ superAdminEmails: ["root@example.com"] });
  t.after(() => harness.close());

  const alice = await register(harness.app, "alice", "alice@example.com");
  assert.equal(alice.user.role, "user");

  const root = await register(harness.app, "root", "root@example.com");
  assert.equal(root.user.role, "superadmin");
});

test("changing email never changes the role", async (t) => {
  const harness = await createHarness({
    superAdminEmails: ["root@example.com", "promoted@example.com", "second@example.com"],
  });
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  assert.equal(root.user.role, "superadmin");
  const alice = await register(harness.app, "alice", "alice@example.com");
  assert.equal(alice.user.role, "user");

  const code = await requestEmailChangeCode(
    harness.app,
    alice.token,
    "promoted@example.com",
  );
  const selfChanged = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${alice.token}` },
    payload: { email: "promoted@example.com", code },
  });
  assert.equal(selfChanged.statusCode, 200, selfChanged.body);
  assert.equal((selfChanged.json() as RegisterBody).user.role, "user");

  const adminChanged = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${alice.user.id}/profile`,
    headers: { authorization: `Bearer ${root.token}` },
    payload: { email: "second@example.com" },
  });
  assert.equal(adminChanged.statusCode, 200, adminChanged.body);
  assert.equal((adminChanged.json() as RegisterBody).user.role, "user");

  const rootCode = await requestEmailChangeCode(harness.app, root.token, "root2@example.com");
  const rootChanged = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${root.token}` },
    payload: { email: "root2@example.com", code: rootCode },
  });
  assert.equal(rootChanged.statusCode, 200, rootChanged.body);
  assert.equal((rootChanged.json() as RegisterBody).user.role, "superadmin");
});

test("account profile and password can be updated", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const registered = await register(harness.app, "alice", "alice@example.com");
  const secondLogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "alice@example.com", password: PASSWORD },
  });
  assert.equal(secondLogin.statusCode, 200);
  const secondToken = (secondLogin.json() as RegisterBody).token;

  const profile = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${registered.token}` },
    payload: {
      username: "alice_new",
      email: "alice_new@example.com",
      code: await requestEmailChangeCode(
        harness.app,
        registered.token,
        "alice_new@example.com",
      ),
    },
  });
  assert.equal(profile.statusCode, 200, profile.body);
  assert.equal((profile.json() as RegisterBody).user.username, "alice_new");
  assert.equal((profile.json() as RegisterBody).user.email, "alice_new@example.com");

  await register(harness.app, "bob", "bob@example.com");
  const mailCountBefore = fakeMail.sent.length;
  const duplicate = await harness.app.inject({
    method: "POST",
    url: "/api/account/email-change/code",
    headers: { authorization: `Bearer ${registered.token}` },
    payload: { email: "BOB@example.com" },
  });
  assert.equal(duplicate.statusCode, 200, duplicate.body);
  assert.deepEqual(duplicate.json(), {
    ok: true,
    retryAfterSeconds: RESEND_INTERVAL_SECONDS,
    expiresInSeconds: CODE_TTL_MINUTES * 60,
  });
  assert.equal(fakeMail.sent.length, mailCountBefore);

  const wrongCurrent = await harness.app.inject({
    method: "PUT",
    url: "/api/account/password",
    headers: { authorization: `Bearer ${registered.token}` },
    payload: { currentPassword: "wrong-password", newPassword: "newpassword123" },
  });
  assert.equal(wrongCurrent.statusCode, 400);
  assert.equal(
    (wrongCurrent.json() as { error: string }).error,
    "invalid_current_password",
  );

  const changed = await harness.app.inject({
    method: "PUT",
    url: "/api/account/password",
    headers: { authorization: `Bearer ${registered.token}` },
    payload: { currentPassword: PASSWORD, newPassword: "newpassword123" },
  });
  assert.equal(changed.statusCode, 200, changed.body);

  const revoked = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${secondToken}` },
  });
  assert.equal(revoked.statusCode, 401);

  const kept = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${registered.token}` },
  });
  assert.equal(kept.statusCode, 200);

  const oldPassword = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "alice_new@example.com", password: PASSWORD },
  });
  assert.equal(oldPassword.statusCode, 401);

  const newPassword = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "alice_new@example.com", password: "newpassword123" },
  });
  assert.equal(newPassword.statusCode, 200);
});

test("superadmin lists users and assigns roles", async (t) => {
  const harness = await createHarness({ superAdminEmails: ["root@example.com"] });
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  assert.equal(root.user.role, "superadmin");
  const alice = await register(harness.app, "alice", "alice@example.com");

  const list = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/users?q=ali&role=user",
    headers: { authorization: `Bearer ${root.token}` },
  });
  assert.equal(list.statusCode, 200, list.body);
  const listBody = list.json() as {
    users: Array<{ id: string; role: string }>;
    total: number;
  };
  assert.equal(listBody.total, 1);
  assert.equal(listBody.users[0]?.id, alice.user.id);

  const promoted = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${alice.user.id}/role`,
    headers: { authorization: `Bearer ${root.token}` },
    payload: { role: "reviewer" },
  });
  assert.equal(promoted.statusCode, 200, promoted.body);
  assert.equal((promoted.json() as RegisterBody).user.role, "reviewer");

  const me = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal((me.json() as RegisterBody).user.role, "reviewer");

  const invalid = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${alice.user.id}/role`,
    headers: { authorization: `Bearer ${root.token}` },
    payload: { role: "owner" },
  });
  assert.equal(invalid.statusCode, 400);
  const invalidBody = invalid.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(invalidBody.statusCode, 400);
  assert.equal(invalidBody.error, "Bad Request");
  assert.match(invalidBody.message, /role/);

  const protectedRoot = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${root.user.id}/role`,
    headers: { authorization: `Bearer ${root.token}` },
    payload: { role: "admin" },
  });
  assert.equal(protectedRoot.statusCode, 403);

  const missing = await harness.app.inject({
    method: "PATCH",
    url: "/api/superadmin/users/does-not-exist/role",
    headers: { authorization: `Bearer ${root.token}` },
    payload: { role: "admin" },
  });
  assert.equal(missing.statusCode, 404);

  const notSuper = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/users",
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(notSuper.statusCode, 403);

  const promotedToSuper = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${alice.user.id}/role`,
    headers: { authorization: `Bearer ${root.token}` },
    payload: { role: "superadmin" },
  });
  assert.equal(promotedToSuper.statusCode, 200, promotedToSuper.body);
  assert.equal((promotedToSuper.json() as RegisterBody).user.role, "superadmin");

  const superList = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/users",
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(superList.statusCode, 200, superList.body);

  const demoted = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${alice.user.id}/role`,
    headers: { authorization: `Bearer ${root.token}` },
    payload: { role: "user" },
  });
  assert.equal(demoted.statusCode, 200, demoted.body);
  assert.equal((demoted.json() as RegisterBody).user.role, "user");
});

test("maintenance mode blocks clients and ordinary users but not admins", async (t) => {
  const harness = await createHarness({ superAdminEmails: ["root@example.com"] });
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const boss = await register(harness.app, "boss", "boss@example.com");
  const alice = await register(harness.app, "alice", "alice@example.com");

  const promoted = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${boss.user.id}/role`,
    headers: { authorization: `Bearer ${root.token}` },
    payload: { role: "admin" },
  });
  assert.equal(promoted.statusCode, 200, promoted.body);

  const initial = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/service-state",
    headers: { authorization: `Bearer ${root.token}` },
  });
  assert.equal(initial.statusCode, 200);
  assert.deepEqual(initial.json(), { mode: "running", updatedAt: null });

  const forbidden = await harness.app.inject({
    method: "PUT",
    url: "/api/superadmin/service-state",
    headers: { authorization: `Bearer ${boss.token}` },
    payload: { mode: "maintenance" },
  });
  assert.equal(forbidden.statusCode, 403);

  const enabled = await harness.app.inject({
    method: "PUT",
    url: "/api/superadmin/service-state",
    headers: { authorization: `Bearer ${root.token}` },
    payload: { mode: "maintenance" },
  });
  assert.equal(enabled.statusCode, 200, enabled.body);
  assert.equal((enabled.json() as { mode: string }).mode, "maintenance");

  const stillRegisters = await register(harness.app, "carol", "carol@example.com");
  assert.equal(stillRegisters.user.role, "user");
  const stillLogsIn = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "alice@example.com", password: PASSWORD },
  });
  assert.equal(stillLogsIn.statusCode, 200);

  const userMails = await harness.app.inject({
    method: "GET",
    url: "/api/mails",
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(userMails.statusCode, 503);
  assert.equal(
    (userMails.json() as { error: string }).error,
    "service_maintenance",
  );

  const userMe = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(userMe.statusCode, 503);

  const adminMe = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { authorization: `Bearer ${boss.token}` },
  });
  assert.equal(adminMe.statusCode, 200);

  const adminMails = await harness.app.inject({
    method: "GET",
    url: "/api/admin/mails",
    headers: { authorization: `Bearer ${boss.token}` },
  });
  assert.equal(adminMails.statusCode, 200);

  const download = await harness.app.inject({
    method: "GET",
    url: "/api/download?module=sympathy",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(download.statusCode, 503);

  const resumed = await harness.app.inject({
    method: "PUT",
    url: "/api/superadmin/service-state",
    headers: { authorization: `Bearer ${root.token}` },
    payload: { mode: "running" },
  });
  assert.equal(resumed.statusCode, 200);

  const userMailsAgain = await harness.app.inject({
    method: "GET",
    url: "/api/mails",
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(userMailsAgain.statusCode, 200);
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

  const withToken = await harness.rawInject({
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

test("schema validation errors use the Fastify default format and config keeps arbitrary JSON", async (t) => {
  const harness = await createHarness({ superAdminEmails: ["root@example.com"] });
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const alice = await register(harness.app, "alice", "alice@example.com");
  const adminAuth = { authorization: `Bearer ${root.token}` };
  const aliceAuth = { authorization: `Bearer ${alice.token}` };

  const missingLoginField = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "alice@example.com" },
  });
  assert.equal(missingLoginField.statusCode, 400);
  const missingLoginBody = missingLoginField.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(missingLoginBody.statusCode, 400);
  assert.equal(missingLoginBody.error, "Bad Request");
  assert.match(missingLoginBody.message, /password/);

  const invalidRole = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/users?role=owner",
    headers: adminAuth,
  });
  assert.equal(invalidRole.statusCode, 400);
  const invalidRoleBody = invalidRole.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(invalidRoleBody.statusCode, 400);
  assert.equal(invalidRoleBody.error, "Bad Request");
  assert.match(invalidRoleBody.message, /role/);

  const invalidMode = await harness.app.inject({
    method: "PUT",
    url: "/api/superadmin/service-state",
    headers: adminAuth,
    payload: { mode: "bogus" },
  });
  assert.equal(invalidMode.statusCode, 400);
  const invalidModeBody = invalidMode.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(invalidModeBody.statusCode, 400);
  assert.equal(invalidModeBody.error, "Bad Request");
  assert.match(invalidModeBody.message, /mode/);

  const listed = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/users?page=1&perPage=1",
    headers: adminAuth,
  });
  assert.equal(listed.statusCode, 200, listed.body);
  const listedBody = listed.json() as {
    users: Array<Record<string, unknown>>;
    total: number;
    page: number;
    perPage: number;
  };
  assert.equal(listedBody.page, 1);
  assert.equal(listedBody.perPage, 1);
  assert.equal(listedBody.total, 2);
  assert.deepEqual(Object.keys(listedBody.users[0] ?? {}).sort(), [
    "bannedUntil",
    "createdAt",
    "email",
    "id",
    "role",
    "status",
    "updatedAt",
    "username",
  ]);

  const nestedConfig = {
    theme: "dark",
    nested: {
      modules: ["sympathy", { name: "a", flags: [true, false, null] }],
      empty: {},
      emptyArray: [],
    },
    label: "中文",
    ratio: 0.5,
    enabled: false,
  };

  const saved = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: aliceAuth,
    payload: { version: 0, config: nestedConfig },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const savedBody = saved.json() as {
    version: number;
    config: unknown;
    updatedAt: string | null;
  };
  assert.equal(savedBody.version, 1);
  assert.deepEqual(savedBody.config, nestedConfig);
  assert.equal(typeof savedBody.updatedAt, "string");

  const fetched = await harness.app.inject({
    method: "GET",
    url: "/api/account/config",
    headers: aliceAuth,
  });
  assert.equal(fetched.statusCode, 200);
  assert.deepEqual(fetched.json(), savedBody);

  const missingConfig = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: aliceAuth,
    payload: { version: 1 },
  });
  assert.equal(missingConfig.statusCode, 400);
  const missingConfigBody = missingConfig.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(missingConfigBody.statusCode, 400);
  assert.equal(missingConfigBody.error, "Bad Request");
  assert.match(missingConfigBody.message, /config/);

  const wrongVersionType = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: aliceAuth,
    payload: { version: "not-a-number", config: {} },
  });
  assert.equal(wrongVersionType.statusCode, 400);
  const wrongVersionBody = wrongVersionType.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(wrongVersionBody.statusCode, 400);
  assert.equal(wrongVersionBody.error, "Bad Request");
  assert.match(wrongVersionBody.message, /version/);
});

test("session tokens expire and slide with use", async (t) => {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const db = openDatabase(":memory:");
  const service = new AccountService({
    db,
    superAdminEmails: new Set<string>(),
    tokenTtlDays: 1,
    now: () => current,
  });
  t.after(() => db.close());

  const { token } = await service.register({
    username: "timeuser",
    email: "time@qq.com",
    password: PASSWORD,
  });
  assert.equal(service.authenticate(token)?.username, "timeuser");

  current = new Date("2026-01-01T12:00:00.000Z");
  assert.equal(service.authenticate(token)?.username, "timeuser");

  current = new Date("2026-01-02T13:00:00.000Z");
  assert.equal(service.authenticate(token), undefined);
});

test("repeated authenticate calls skip session writes until the throttle window passes", async (t) => {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const db = openDatabase(":memory:");
  const service = new AccountService({
    db,
    superAdminEmails: new Set<string>(),
    tokenTtlDays: 30,
    now: () => current,
  });
  t.after(() => db.close());

  const { token } = await service.register({
    username: "throttled",
    email: "throttled@qq.com",
    password: PASSWORD,
  });
  const readSession = () =>
    db
      .prepare("SELECT expires_at, last_used_at FROM sessions LIMIT 1")
      .get() as unknown as { expires_at: string; last_used_at: string };

  const initial = readSession();
  assert.equal(initial.expires_at, "2026-01-31T00:00:00.000Z");
  assert.equal(service.authenticate(token)?.username, "throttled");
  assert.deepEqual(readSession(), initial);

  current = new Date("2026-01-01T00:30:00.000Z");
  assert.equal(service.authenticate(token)?.username, "throttled");
  assert.deepEqual(readSession(), initial);

  current = new Date("2026-01-01T01:00:00.000Z");
  assert.equal(service.authenticate(token)?.username, "throttled");
  const extended = readSession();
  assert.equal(extended.expires_at, "2026-01-31T01:00:00.000Z");
  assert.equal(extended.last_used_at, "2026-01-01T01:00:00.000Z");

  current = new Date("2026-01-01T01:30:00.000Z");
  assert.equal(service.authenticate(token)?.username, "throttled");
  assert.deepEqual(readSession(), extended);
});

test("reviewer sessions may call /api/mails without the API key while user sessions may not", async (t) => {
  const harness = await createHarness({ superAdminEmails: ["root@example.com"] });
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const reviewer = await register(harness.app, "rev", "rev@example.com");
  const plain = await register(harness.app, "plain", "plain@example.com");

  const promoted = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${reviewer.user.id}/role`,
    headers: { authorization: `Bearer ${root.token}` },
    payload: { role: "reviewer" },
  });
  assert.equal(promoted.statusCode, 200, promoted.body);

  const reviewerMails = await harness.rawInject({
    method: "GET",
    url: "/api/mails",
    headers: { authorization: `Bearer ${reviewer.token}` },
  });
  assert.equal(reviewerMails.statusCode, 200, reviewerMails.body);

  const userMails = await harness.rawInject({
    method: "GET",
    url: "/api/mails",
    headers: { authorization: `Bearer ${plain.token}` },
  });
  assert.equal(userMails.statusCode, 401);
  assert.deepEqual(userMails.json(), {
    error: "unauthorized",
    message: "missing or invalid API key",
  });
});

test("register rejects email domains outside the whitelist", async (t) => {
  const db = openDatabase(":memory:");
  const service = new AccountService({
    db,
    superAdminEmails: new Set<string>(),
    tokenTtlDays: 1,
  });
  t.after(() => db.close());

  await assert.rejects(
    service.register({
      username: "alice",
      email: "alice@example.com",
      password: PASSWORD,
    }),
    (error: unknown) =>
      error instanceof AccountError &&
      error.statusCode === 400 &&
      error.code === "email_not_allowed",
  );
});

test("login returns 429 once the per-IP auth limit is exceeded", async (t) => {
  const harness = await createHarness({
    authRateLimit: { windowSeconds: 60, maxRequests: 2 },
  });
  t.after(() => harness.close());

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/account/login",
      payload: { email: "nobody@example.com", password: PASSWORD },
    });
    assert.equal(response.statusCode, 401);
    assert.equal((response.json() as { error: string }).error, "invalid_credentials");
  }

  const limited = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "nobody@example.com", password: PASSWORD },
  });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers["cache-control"], "no-store");
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.deepEqual(limited.json(), {
    error: "rate_limited",
    message: "too many requests, please try again later",
  });

  const codeRequest = await harness.app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email: "alice@example.com" },
  });
  assert.equal(codeRequest.statusCode, 200, codeRequest.body);
});

test("verification code endpoints are rate limited per IP", async (t) => {
  const harness = await createHarness({
    codeRateLimit: { windowSeconds: 30, maxRequests: 1 },
  });
  t.after(() => harness.close());

  const first = await harness.app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email: "alice@example.com" },
  });
  assert.equal(first.statusCode, 200, first.body);

  const limited = await harness.app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email: "bob@example.com" },
  });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers["cache-control"], "no-store");
  const retryAfter = Number(limited.headers["retry-after"]);
  assert.ok(retryAfter >= 1 && retryAfter <= 30, String(retryAfter));
  assert.equal((limited.json() as { error: string }).error, "rate_limited");

  const resetLimited = await harness.app.inject({
    method: "POST",
    url: "/api/account/password-reset/code",
    payload: { email: "alice@example.com" },
  });
  assert.equal(resetLimited.statusCode, 429);

  const login = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "nobody@example.com", password: PASSWORD },
  });
  assert.equal(login.statusCode, 401);
  assert.equal((login.json() as { error: string }).error, "invalid_credentials");
});
