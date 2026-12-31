process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountService } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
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
import { installDefaultApiKey } from "./test-api-key.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";

interface HarnessOptions {
  adminEmails?: string[];
  superAdminEmails?: string[];
  now?: () => Date;
}

async function createHarness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-accounts-"));
  const cachePath = path.join(directory, "data", "hash-cache.json");

  const adminEmails = new Set((options.adminEmails ?? []).map((email) => email.toLowerCase()));
  const superAdminEmails = new Set(
    (options.superAdminEmails ?? []).map((email) => email.toLowerCase()),
  );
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
    },
    accounts: {
      dbPath: path.join(directory, "data", "accounts.db"),
      adminEmails,
      superAdminEmails,
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: 1024 * 1024,
    },
    hashCachePath: cachePath,
    sha256Concurrency: 2,
    metricsDiskRoot: directory,
  };

  const storage = new FakeStorage();
  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, storage, concurrency: 2 });
  const db = openDatabase(config.accounts.dbPath);
  const accounts = new AccountService({
    db,
    adminEmails,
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
  const rawInject = installDefaultApiKey(app, API_KEY);

  return {
    app,
    rawInject,
    serviceState,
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

  const duplicateEmail = await harness.app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email: "ALICE@example.com" },
  });
  assert.equal(duplicateEmail.statusCode, 409);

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

  const taken = await harness.app.inject({
    method: "POST",
    url: "/api/account/email-change/code",
    headers: auth,
    payload: { email: "bob@example.com" },
  });
  assert.equal(taken.statusCode, 409);
  assert.equal((taken.json() as { error: string }).error, "account_exists");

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

test("ADMIN_EMAILS grants the admin role on registration", async (t) => {
  const harness = await createHarness({ adminEmails: ["Boss@Example.com"] });
  t.after(() => harness.close());

  const boss = await register(harness.app, "boss", "boss@example.com");
  assert.equal(boss.user.role, "admin");

  const regular = await register(harness.app, "regular", "regular@example.com");
  assert.equal(regular.user.role, "user");
});

test("SUPER_ADMIN_EMAILS grants the superadmin role and takes precedence", async (t) => {
  const harness = await createHarness({
    adminEmails: ["boss@example.com", "both@example.com"],
    superAdminEmails: ["root@example.com", "both@example.com"],
  });
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  assert.equal(root.user.role, "superadmin");

  const both = await register(harness.app, "both", "both@example.com");
  assert.equal(both.user.role, "superadmin");

  const admin = await register(harness.app, "boss", "boss@example.com");
  assert.equal(admin.user.role, "admin");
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
  const duplicate = await harness.app.inject({
    method: "POST",
    url: "/api/account/email-change/code",
    headers: { authorization: `Bearer ${registered.token}` },
    payload: { email: "BOB@example.com" },
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal((duplicate.json() as { error: string }).error, "account_exists");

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
  assert.equal((invalid.json() as { error: string }).error, "invalid_role");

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
  const harness = await createHarness({
    adminEmails: ["boss@example.com"],
    superAdminEmails: ["root@example.com"],
  });
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const boss = await register(harness.app, "boss", "boss@example.com");
  const alice = await register(harness.app, "alice", "alice@example.com");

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

test("session tokens expire and slide with use", async (t) => {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const db = openDatabase(":memory:");
  const service = new AccountService({
    db,
    adminEmails: new Set<string>(),
    superAdminEmails: new Set<string>(),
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
