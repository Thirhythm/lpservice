process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AccountService, type AccountUser } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { AuditError, AuditService, type AuditLog } from "../src/audit.js";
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
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import { VerificationService } from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";
import { FakeStorage } from "./fake-storage.js";
import { installDefaultApiKey } from "./test-api-key.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";

interface HarnessOptions {
  objects?: Array<{ path: string; data: string }>;
}

async function createHarness(options: HarnessOptions = {}) {
  const db = openDatabase(":memory:");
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
      dbPath: ":memory:",
      superAdminEmails: new Set(["root@example.com"]),
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: 1024 * 1024,
    },
    hashCachePath: path.join(tmpdir(), `lpservice-audit-cache-${randomUUID()}.json`),
    sha256Concurrency: 1,
    metricsDiskRoot: tmpdir(),
    streamIdleTimeoutMs: 60_000,
    listCacheTtlMs: 10_000,
    authRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
    codeRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
  };

  const storage = new FakeStorage();
  for (const object of options.objects ?? []) {
    storage.put(object.path, object.data);
  }
  const cache = new HashCache(config.hashCachePath);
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
  const audit = new AuditService({ db });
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
    audit,
  });
  installDefaultApiKey(app, API_KEY);

  return {
    app,
    audit,
    accounts,
    storage,
    jobs,
    async close() {
      await jobs.whenIdle();
      await app.close();
      db.close();
    },
  };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

interface SessionBody {
  token: string;
  user: AccountUser;
}

async function register(
  harness: Harness,
  username: string,
  email: string,
): Promise<SessionBody> {
  const codeResponse = await harness.app.inject({
    method: "POST",
    url: "/api/account/register/code",
    payload: { email },
  });
  assert.equal(codeResponse.statusCode, 200, codeResponse.body);

  const response = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username, email, password: PASSWORD, code: fakeMail.lastCode(email) },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json() as SessionBody;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function allLogs(harness: Harness): AuditLog[] {
  return harness.audit.list({ perPage: 200 }).logs;
}

test("login success, failed login and logout are audited without secrets", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const alice = await register(harness, "alice", "alice@example.com");
  assert.equal(allLogs(harness).length, 0);

  const success = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "Alice@Example.com", password: PASSWORD },
  });
  assert.equal(success.statusCode, 200, success.body);

  const wrongPassword = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "ALICE@example.com", password: "wrong-password-123" },
  });
  assert.equal(wrongPassword.statusCode, 401);

  const unknownEmail = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "ghost@example.com", password: "whatever-123" },
  });
  assert.equal(unknownEmail.statusCode, 401);

  const logout = await harness.app.inject({
    method: "POST",
    url: "/api/account/logout",
    headers: auth(alice.token),
  });
  assert.equal(logout.statusCode, 200, logout.body);

  const result = harness.audit.list();
  assert.equal(result.total, 4);
  assert.deepEqual(
    result.logs.map((log) => log.action),
    ["auth.logout", "auth.login_failed", "auth.login_failed", "auth.login"],
  );

  const login = result.logs[3] as AuditLog;
  assert.equal(login.actorId, alice.user.id);
  assert.equal(login.actorUsername, "alice");
  assert.equal(login.actorRole, "user");
  assert.equal(login.targetType, "user");
  assert.equal(login.targetId, alice.user.id);
  assert.equal(login.outcome, "success");
  assert.equal(login.detail, null);
  assert.ok(login.ip);

  for (const failure of [result.logs[1] as AuditLog, result.logs[2] as AuditLog]) {
    assert.equal(failure.actorId, null);
    assert.equal(failure.actorRole, null);
    assert.equal(failure.action, "auth.login_failed");
    assert.equal(failure.outcome, "failure");
    assert.equal(failure.detail, "invalid_credentials");
    assert.equal(failure.targetType, "user");
    assert.equal(failure.targetId, null);
  }
  assert.equal((result.logs[1] as AuditLog).actorUsername, "ghost@example.com");
  assert.equal((result.logs[2] as AuditLog).actorUsername, "alice@example.com");

  const logoutLog = result.logs[0] as AuditLog;
  assert.equal(logoutLog.actorId, alice.user.id);
  assert.equal(logoutLog.actorUsername, "alice");
  assert.equal(logoutLog.targetId, alice.user.id);
  assert.equal(logoutLog.outcome, "success");

  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(PASSWORD));
  assert.ok(!serialized.includes("wrong-password-123"));
  assert.ok(!serialized.includes("whatever-123"));
});

test("user role, ban, profile, delete and maintenance actions are audited", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness, "root", "root@example.com");
  assert.equal(root.user.role, "superadmin");
  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const target = await register(harness, "carol", "carol@example.com");
  const doomed = await register(harness, "dave", "dave@example.com");

  const banned = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${target.user.id}/ban`,
    headers: auth(admin.token),
    payload: { durationDays: 7 },
  });
  assert.equal(banned.statusCode, 200, banned.body);

  const bannedLogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "carol@example.com", password: PASSWORD },
  });
  assert.equal(bannedLogin.statusCode, 403);

  const unbanned = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${target.user.id}/unban`,
    headers: auth(admin.token),
  });
  assert.equal(unbanned.statusCode, 200, unbanned.body);

  const profile = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${target.user.id}/profile`,
    headers: auth(admin.token),
    payload: { username: "carol2", email: "carol2@example.com", password: "newpassword123" },
  });
  assert.equal(profile.statusCode, 200, profile.body);

  const deleted = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/users/${doomed.user.id}`,
    headers: auth(admin.token),
  });
  assert.equal(deleted.statusCode, 200, deleted.body);

  const roleChanged = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${target.user.id}/role`,
    headers: auth(root.token),
    payload: { role: "reviewer" },
  });
  assert.equal(roleChanged.statusCode, 200, roleChanged.body);

  const maintenance = await harness.app.inject({
    method: "PUT",
    url: "/api/superadmin/service-state",
    headers: auth(root.token),
    payload: { mode: "maintenance" },
  });
  assert.equal(maintenance.statusCode, 200, maintenance.body);

  const logs = allLogs(harness);
  const byAction = (action: string) => logs.find((log) => log.action === action);

  const banLog = byAction("user.ban");
  assert.ok(banLog);
  assert.equal(banLog.actorId, admin.user.id);
  assert.equal(banLog.actorUsername, "boss");
  assert.equal(banLog.actorRole, "admin");
  assert.equal(banLog.targetType, "user");
  assert.equal(banLog.targetId, target.user.id);
  assert.equal(banLog.outcome, "success");
  assert.equal(banLog.detail, "durationDays=7");

  const failedLogin = byAction("auth.login_failed");
  assert.ok(failedLogin);
  assert.equal(failedLogin.actorUsername, "carol@example.com");
  assert.equal(failedLogin.detail, "account_banned");

  const unbanLog = byAction("user.unban");
  assert.ok(unbanLog);
  assert.equal(unbanLog.targetId, target.user.id);

  const profileLog = byAction("user.profile.update");
  assert.ok(profileLog);
  assert.equal(profileLog.targetId, target.user.id);
  assert.equal(profileLog.detail, "fields: username,email,password");

  const deleteLog = byAction("user.delete");
  assert.ok(deleteLog);
  assert.equal(deleteLog.targetId, doomed.user.id);
  assert.equal(deleteLog.detail, "username=dave");

  const roleLog = byAction("user.role.set");
  assert.ok(roleLog);
  assert.equal(roleLog.actorUsername, "root");
  assert.equal(roleLog.actorRole, "superadmin");
  assert.equal(roleLog.targetId, target.user.id);
  assert.equal(roleLog.detail, "user -> reviewer");

  const modeLog = byAction("service.mode.set");
  assert.ok(modeLog);
  assert.equal(modeLog.actorUsername, "root");
  assert.equal(modeLog.targetType, "service");
  assert.equal(modeLog.targetId, null);
  assert.equal(modeLog.detail, "mode=maintenance");
  assert.equal(modeLog.outcome, "success");

  const serialized = JSON.stringify(logs);
  assert.ok(!serialized.includes(PASSWORD));
  assert.ok(!serialized.includes("newpassword123"));
  assert.ok(!serialized.includes("carol2@example.com"));
});

test("mail create, update and delete are audited", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness, "root", "root@example.com");
  assert.equal(root.user.role, "superadmin");
  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });

  const created = await harness.app.inject({
    method: "POST",
    url: "/api/admin/mails",
    headers: auth(admin.token),
    payload: { title: "公告", sender: "运营组", content: "secret-body-content" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const mailId = (created.json() as { mail: { id: string } }).mail.id;

  const updated = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/mails/${mailId}`,
    headers: auth(admin.token),
    payload: { title: "更新公告", pinned: true },
  });
  assert.equal(updated.statusCode, 200, updated.body);

  const removed = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/mails/${mailId}`,
    headers: auth(admin.token),
  });
  assert.equal(removed.statusCode, 200, removed.body);

  const logs = allLogs(harness);
  assert.deepEqual(
    logs.map((log) => log.action),
    ["mail.delete", "mail.update", "mail.create"],
  );
  for (const log of logs) {
    assert.equal(log.actorId, admin.user.id);
    assert.equal(log.actorUsername, "boss");
    assert.equal(log.actorRole, "admin");
    assert.equal(log.targetType, "mail");
    assert.equal(log.targetId, mailId);
    assert.equal(log.outcome, "success");
  }
  assert.equal(logs[0]?.detail, null);
  assert.equal(logs[1]?.detail, "fields: title,pinned");
  assert.equal(logs[2]?.detail, "audience=all, pinned=false");
  assert.ok(!JSON.stringify(logs).includes("secret-body-content"));
});

test("cloud write operations are audited", async (t) => {
  const harness = await createHarness({
    objects: [{ path: "/music/a.lpz", data: "lpz-data" }],
  });
  t.after(() => harness.close());

  const root = await register(harness, "root", "root@example.com");
  assert.equal(root.user.role, "superadmin");
  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const headers = auth(admin.token);

  const renamed = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/music/a.lpz", name: "b.lpz" },
  });
  assert.equal(renamed.statusCode, 202, renamed.body);
  const renameJobId = (renamed.json() as { job: { id: string } }).job.id;

  const missing = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/rename",
    headers,
    payload: { path: "/music/missing.lpz", name: "bad/name" },
  });
  assert.equal(missing.statusCode, 400, missing.body);

  const moved = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers,
    payload: { srcDir: "/music", dstDir: "/archive", names: ["b.lpz"] },
  });
  assert.equal(moved.statusCode, 202, moved.body);
  const moveJobId = (moved.json() as { job: { id: string } }).job.id;

  const copied = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/copy",
    headers,
    payload: { srcDir: "/archive", dstDir: "/music", names: ["b.lpz"] },
  });
  assert.equal(copied.statusCode, 202, copied.body);
  const copyJobId = (copied.json() as { job: { id: string } }).job.id;

  const removed = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/remove",
    headers,
    payload: { dir: "/music", names: ["b.lpz"] },
  });
  assert.equal(removed.statusCode, 202, removed.body);
  const removeJobId = (removed.json() as { job: { id: string } }).job.id;

  const uploaded = await harness.app.inject({
    method: "PUT",
    url: "/api/admin/cloud/upload?path=/music/new.lpz",
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: Buffer.from("hello"),
  });
  assert.equal(uploaded.statusCode, 200, uploaded.body);

  await harness.jobs.whenIdle();

  const logs = allLogs(harness);
  const successful = logs.filter((log) => log.outcome === "success");
  assert.deepEqual(
    successful.map((log) => log.action),
    ["cloud.upload", "cloud.remove", "cloud.copy", "cloud.move", "cloud.rename"],
  );
  for (const log of successful) {
    assert.equal(log.actorId, admin.user.id);
    assert.equal(log.actorUsername, "boss");
    assert.equal(log.targetType, "cloud");
    assert.equal(log.outcome, "success");
  }

  const renameLog = successful.find((log) => log.action === "cloud.rename");
  assert.ok(renameLog);
  assert.equal(renameLog.targetId, "/music/b.lpz");
  assert.equal(renameLog.detail, `/music/a.lpz -> /music/b.lpz; job=${renameJobId}`);

  const moveLog = successful.find((log) => log.action === "cloud.move");
  assert.ok(moveLog);
  assert.equal(moveLog.targetId, "/archive");
  assert.equal(moveLog.detail, `/music -> /archive; b.lpz (1); job=${moveJobId}`);

  const copyLog = successful.find((log) => log.action === "cloud.copy");
  assert.ok(copyLog);
  assert.equal(copyLog.targetId, "/music");
  assert.equal(copyLog.detail, `/archive -> /music; b.lpz (1); job=${copyJobId}`);

  const removeLog = successful.find((log) => log.action === "cloud.remove");
  assert.ok(removeLog);
  assert.equal(removeLog.targetId, "/music");
  assert.equal(removeLog.detail, `/music; b.lpz (1); job=${removeJobId}`);

  const uploadLog = successful.find((log) => log.action === "cloud.upload");
  assert.ok(uploadLog);
  assert.equal(uploadLog.targetId, "/music/new.lpz");
  assert.equal(uploadLog.detail, "size=5");

  const failure = logs.find((log) => log.action === "cloud.rename" && log.outcome === "failure");
  assert.ok(failure);
  assert.equal(failure.targetId, "/music/missing.lpz");
  assert.match(failure.detail ?? "", /error=/);
});

test("audit log API requires superadmin and supports pagination and filters", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness, "root", "root@example.com");
  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const reviewer = await register(harness, "review", "review@example.com");
  harness.accounts.setRole(reviewer.user.id, { role: "reviewer" });
  const user = await register(harness, "alice", "alice@example.com");

  const login = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "boss@example.com", password: PASSWORD },
  });
  assert.equal(login.statusCode, 200, login.body);
  const loginToken = (login.json() as { token: string }).token;

  const failedLogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "nobody@example.com", password: "wrong-password" },
  });
  assert.equal(failedLogin.statusCode, 401);

  const logout = await harness.app.inject({
    method: "POST",
    url: "/api/account/logout",
    headers: auth(loginToken),
  });
  assert.equal(logout.statusCode, 200, logout.body);

  const serviceState = await harness.app.inject({
    method: "PUT",
    url: "/api/superadmin/service-state",
    headers: auth(root.token),
    payload: { mode: "running" },
  });
  assert.equal(serviceState.statusCode, 200, serviceState.body);

  const anonymous = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/audit-logs",
  });
  assert.equal(anonymous.statusCode, 401);

  for (const token of [admin.token, reviewer.token, user.token]) {
    const denied = await harness.app.inject({
      method: "GET",
      url: "/api/superadmin/audit-logs",
      headers: auth(token),
    });
    assert.equal(denied.statusCode, 403);
  }

  const listed = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/audit-logs",
    headers: auth(root.token),
  });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.headers["cache-control"], "no-store");
  const body = listed.json() as {
    logs: AuditLog[];
    total: number;
    page: number;
    perPage: number;
  };
  assert.equal(body.total, 4);
  assert.equal(body.page, 1);
  assert.equal(body.perPage, 50);
  assert.deepEqual(
    body.logs.map((log) => log.action),
    ["service.mode.set", "auth.logout", "auth.login_failed", "auth.login"],
  );
  const first = body.logs[0] as AuditLog;
  assert.deepEqual(
    Object.keys(first).sort(),
    [
      "action",
      "actorId",
      "actorRole",
      "actorUsername",
      "createdAt",
      "detail",
      "id",
      "ip",
      "outcome",
      "targetId",
      "targetType",
    ],
  );

  const byAction = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/audit-logs?action=auth.login",
    headers: auth(root.token),
  });
  assert.equal(byAction.statusCode, 200, byAction.body);
  const byActionBody = byAction.json() as { logs: AuditLog[]; total: number };
  assert.equal(byActionBody.total, 1);
  assert.equal(byActionBody.logs[0]?.action, "auth.login");

  const byActorName = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/audit-logs?actor=boss",
    headers: auth(root.token),
  });
  assert.equal(byActorName.statusCode, 200, byActorName.body);
  const byActorNameBody = byActorName.json() as { logs: AuditLog[]; total: number };
  assert.equal(byActorNameBody.total, 2);
  assert.ok(byActorNameBody.logs.every((log) => log.actorUsername === "boss"));

  const byActorId = await harness.app.inject({
    method: "GET",
    url: `/api/superadmin/audit-logs?actor=${encodeURIComponent(admin.user.id)}`,
    headers: auth(root.token),
  });
  assert.equal(byActorId.statusCode, 200, byActorId.body);
  assert.equal((byActorId.json() as { total: number }).total, 2);

  const byOutcome = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/audit-logs?outcome=failure",
    headers: auth(root.token),
  });
  assert.equal(byOutcome.statusCode, 200, byOutcome.body);
  const byOutcomeBody = byOutcome.json() as { logs: AuditLog[]; total: number };
  assert.equal(byOutcomeBody.total, 1);
  assert.equal(byOutcomeBody.logs[0]?.action, "auth.login_failed");

  const pageOne = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/audit-logs?page=1&perPage=2",
    headers: auth(root.token),
  });
  assert.equal(pageOne.statusCode, 200, pageOne.body);
  const pageOneBody = pageOne.json() as {
    logs: AuditLog[];
    total: number;
    page: number;
    perPage: number;
  };
  assert.equal(pageOneBody.total, 4);
  assert.equal(pageOneBody.page, 1);
  assert.equal(pageOneBody.perPage, 2);
  assert.deepEqual(
    pageOneBody.logs.map((log) => log.action),
    ["service.mode.set", "auth.logout"],
  );

  const pageTwo = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/audit-logs?page=2&perPage=2",
    headers: auth(root.token),
  });
  assert.equal(pageTwo.statusCode, 200, pageTwo.body);
  const pageTwoBody = pageTwo.json() as { logs: AuditLog[]; page: number };
  assert.equal(pageTwoBody.page, 2);
  assert.deepEqual(
    pageTwoBody.logs.map((log) => log.action),
    ["auth.login_failed", "auth.login"],
  );

  for (const query of ["page=0", "page=abc", "perPage=0", "perPage=201", "outcome=bogus"]) {
    const invalid = await harness.app.inject({
      method: "GET",
      url: `/api/superadmin/audit-logs?${query}`,
      headers: auth(root.token),
    });
    assert.equal(invalid.statusCode, 400, `${query}: ${invalid.body}`);
    const body = invalid.json() as { statusCode: number; error: string; message: string };
    assert.equal(body.statusCode, 400, `${query}: ${invalid.body}`);
    assert.equal(body.error, "Bad Request", `${query}: ${invalid.body}`);
    assert.equal(typeof body.message, "string", `${query}: ${invalid.body}`);
  }

  assert.throws(
    () => harness.audit.list({ perPage: 201 }),
    (error: unknown) => error instanceof AuditError && error.statusCode === 400,
  );
});

test("audit entries survive actor deletion with a username snapshot", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness, "root", "root@example.com");
  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });

  const created = await harness.app.inject({
    method: "POST",
    url: "/api/admin/mails",
    headers: auth(admin.token),
    payload: { title: "公告", sender: "系统", content: "hello" },
  });
  assert.equal(created.statusCode, 201, created.body);

  const deleted = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/users/${admin.user.id}`,
    headers: auth(root.token),
  });
  assert.equal(deleted.statusCode, 200, deleted.body);

  const logs = harness.audit.list({ action: "mail.create" }).logs;
  assert.equal(logs.length, 1);
  const log = logs[0] as AuditLog;
  assert.equal(log.actorId, null);
  assert.equal(log.actorUsername, "boss");
  assert.equal(log.actorRole, "admin");
  assert.equal(log.action, "mail.create");
  assert.equal(log.outcome, "success");

  const deleteLog = harness.audit.list({ action: "user.delete" }).logs[0] as AuditLog;
  assert.equal(deleteLog.actorUsername, "root");
  assert.equal(deleteLog.targetId, admin.user.id);
  assert.equal(deleteLog.detail, "username=boss");
});

test("record never throws when the audit table is unavailable", (t) => {
  const db = new DatabaseSync(":memory:");
  const originalError = console.error;
  const captured: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    captured.push(args);
  };
  t.after(() => {
    console.error = originalError;
    db.close();
  });

  const audit = new AuditService({ db });
  assert.doesNotThrow(() =>
    audit.record({
      actor: { id: null, username: "ghost@example.com", role: null },
      action: "auth.login_failed",
      outcome: "failure",
      detail: "invalid_credentials",
    }),
  );
  assert.equal(captured.length, 1);
});

test("the audit dashboard view is served and registered", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const view = await harness.app.inject({
    method: "GET",
    url: "/dashboard/views/audit.js",
  });
  assert.equal(view.statusCode, 200);
  assert.match(view.headers["content-type"] as string, /text\/javascript/);

  const appJs = await harness.app.inject({ method: "GET", url: "/dashboard/app.js" });
  assert.match(appJs.body, /id: "audit"/);
  assert.match(appJs.body, /审计日志/);
  assert.match(appJs.body, /roles: \["superadmin"\]/);
});
