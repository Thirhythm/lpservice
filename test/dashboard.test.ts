process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountService, type AccountUser } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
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
import { SystemMetricsService } from "../src/system-metrics.js";
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import { VerificationService } from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";
import { FakeStorage } from "./fake-storage.js";
import { installDefaultApiKey } from "./test-api-key.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";

interface SessionBody {
  token: string;
  user: AccountUser;
}

async function createHarness(options: { now?: () => Date } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-dashboard-"));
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
    },
    accounts: {
      dbPath: path.join(directory, "data", "accounts.db"),
      superAdminEmails: new Set(["root@example.com", "root2@example.com"]),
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
    authRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
    codeRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
  };

  const storage = new FakeStorage();
  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, storage, concurrency: 2 });
  const db = openDatabase(config.accounts.dbPath);
  const accounts = new AccountService({
    db,
    superAdminEmails: config.accounts.superAdminEmails,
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
  const systemMetrics = new SystemMetricsService({ diskRoot: directory, cpuSampleMs: 2 });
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
    systemMetrics,
  });
  const rawInject = installDefaultApiKey(app, API_KEY);

  return {
    app,
    rawInject,
    accounts,
    async close() {
      await jobs.whenIdle();
      await app.close();
      db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function register(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  username: string,
  email: string,
): Promise<SessionBody> {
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
  return response.json() as SessionBody;
}

async function promote(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  token: string,
  userId: string,
  role: string,
): Promise<AccountUser> {
  const response = await app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${userId}/role`,
    headers: { authorization: `Bearer ${token}` },
    payload: { role },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<{ user: AccountUser }>().user;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

test("dashboard assets are public and protected by a strict CSP", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const page = await harness.app.inject({ method: "GET", url: "/dashboard" });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["content-type"] as string, /text\/html/);
  assert.match(page.headers["content-security-policy"] as string, /script-src 'self'/);
  assert.match(page.body, /LuoPulse Adornment Console/);

  const slash = await harness.app.inject({ method: "GET", url: "/dashboard/" });
  assert.equal(slash.statusCode, 200);
  assert.match(slash.body, /LuoPulse Adornment Console/);

  const script = await harness.app.inject({ method: "GET", url: "/dashboard/app.js" });
  assert.equal(script.statusCode, 200);
  assert.match(script.headers["content-type"] as string, /text\/javascript/);

  for (const iconPath of ["/dashboard/favicon-32.png", "/dashboard/favicon-192.png"]) {
    const icon = await harness.app.inject({ method: "GET", url: iconPath });
    assert.equal(icon.statusCode, 200);
    assert.match(icon.headers["content-type"] as string, /image\/png/);
  }

  const traversal = await harness.app.inject({
    method: "GET",
    url: "/dashboard/%2e%2e/%2e%2e/src/index.ts",
  });
  assert.equal(traversal.statusCode, 404);
});

test("manager sessions work without the API key", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const user = await register(harness.app, "user1", "user1@example.com");

  const manager = await harness.rawInject({
    method: "GET",
    url: "/api/dashboard/overview",
    headers: { authorization: `Bearer ${root.token}` },
  });
  assert.equal(manager.statusCode, 200, manager.body);

  const ordinary = await harness.rawInject({
    method: "GET",
    url: "/api/dashboard/overview",
    headers: { authorization: `Bearer ${user.token}` },
  });
  assert.equal(ordinary.statusCode, 401);
  assert.equal((ordinary.json() as { error: string }).error, "unauthorized");
});

test("overview requires a manager role and only exposes system metrics to superadmin", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const admin = await register(harness.app, "admin", "admin@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const reviewerAccount = await register(harness.app, "review", "review@example.com");
  const reviewer = await promote(
    harness.app,
    root.token,
    reviewerAccount.user.id,
    "reviewer",
  );
  const user = await register(harness.app, "user1", "user1@example.com");

  const denied = await harness.app.inject({
    method: "GET",
    url: "/api/dashboard/overview",
    headers: auth(user.token),
  });
  assert.equal(denied.statusCode, 403);

  const reviewerOverview = await harness.app.inject({
    method: "GET",
    url: "/api/dashboard/overview",
    headers: auth(reviewerAccount.token),
  });
  assert.equal(reviewerOverview.statusCode, 200, reviewerOverview.body);
  const reviewerBody = reviewerOverview.json() as {
    totalUsers: number;
    service?: { mode: string; updatedAt: string | null };
    generatedAt?: string;
    system?: unknown;
  };
  assert.equal(reviewerBody.totalUsers, 4);
  assert.deepEqual(reviewerBody.service, { mode: "running", updatedAt: null });
  assert.equal(typeof reviewerBody.generatedAt, "string");
  assert.equal(reviewerBody.system, undefined);
  assert.equal(reviewer.role, "reviewer");

  const adminOverview = await harness.app.inject({
    method: "GET",
    url: "/api/dashboard/overview",
    headers: auth(admin.token),
  });
  assert.equal(adminOverview.statusCode, 200);
  assert.equal((adminOverview.json() as { system?: unknown }).system, undefined);

  const rootOverview = await harness.app.inject({
    method: "GET",
    url: "/api/dashboard/overview",
    headers: auth(root.token),
  });
  assert.equal(rootOverview.statusCode, 200, rootOverview.body);
  const rootBody = rootOverview.json() as {
    totalUsers: number;
    system?: { cpu?: { cores?: number }; memory?: { totalBytes?: number } };
  };
  assert.equal(rootBody.totalUsers, 4);
  assert.ok(rootBody.system);
  assert.ok((rootBody.system?.cpu?.cores ?? 0) > 0);
  assert.ok((rootBody.system?.memory?.totalBytes ?? 0) > 0);
});

test("admins can list users but cannot change roles", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const admin = await register(harness.app, "admin", "admin@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const user = await register(harness.app, "user1", "user1@example.com");

  const listed = await harness.app.inject({
    method: "GET",
    url: "/api/admin/users?search=user&perPage=10",
    headers: auth(admin.token),
  });
  assert.equal(listed.statusCode, 200, listed.body);
  const listedBody = listed.json() as { total: number; users: AccountUser[] };
  assert.equal(listedBody.total, 1);
  assert.equal(listedBody.users[0]?.username, "user1");

  const invalidQuery = await harness.app.inject({
    method: "GET",
    url: "/api/admin/users?role=owner",
    headers: auth(admin.token),
  });
  assert.equal(invalidQuery.statusCode, 400);
  const invalidQueryBody = invalidQuery.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(invalidQueryBody.statusCode, 400);
  assert.equal(invalidQueryBody.error, "Bad Request");
  assert.match(invalidQueryBody.message, /role/);

  const forbidden = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${user.user.id}/role`,
    headers: auth(admin.token),
    payload: { role: "reviewer" },
  });
  assert.equal(forbidden.statusCode, 403);

  const reviewerList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/users",
    headers: auth(user.token),
  });
  assert.equal(reviewerList.statusCode, 403);
  assert.equal(root.user.role, "superadmin");
});

test("admins can ban, unban, edit or delete user accounts", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const admin = await register(harness.app, "admin", "admin@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const reviewerAccount = await register(harness.app, "review", "review@example.com");
  await promote(harness.app, root.token, reviewerAccount.user.id, "reviewer");
  const userOne = await register(harness.app, "user1", "user1@example.com");
  const userTwo = await register(harness.app, "user2", "user2@example.com");
  const anotherAdmin = await promote(
    harness.app,
    root.token,
    (await register(harness.app, "admin2", "admin2@example.com")).user.id,
    "admin",
  );

  const banned = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${userOne.user.id}/ban`,
    headers: auth(admin.token),
    payload: { durationDays: 7 },
  });
  assert.equal(banned.statusCode, 200, banned.body);
  const bannedUser = banned.json<{ user: AccountUser }>().user;
  assert.equal(bannedUser.status, "disabled");
  assert.ok(bannedUser.bannedUntil);

  const blockedLogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "user1@example.com", password: PASSWORD },
  });
  assert.equal(blockedLogin.statusCode, 403);
  assert.equal((blockedLogin.json() as { error: string }).error, "account_banned");

  const blockedSession = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: auth(userOne.token),
  });
  assert.equal(blockedSession.statusCode, 401);

  const invalidDuration = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${userOne.user.id}/ban`,
    headers: auth(admin.token),
    payload: { durationDays: 0 },
  });
  assert.equal(invalidDuration.statusCode, 400);
  const invalidDurationBody = invalidDuration.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(invalidDurationBody.statusCode, 400);
  assert.equal(invalidDurationBody.error, "Bad Request");
  assert.match(invalidDurationBody.message, /durationDays/);

  const unbanned = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${userOne.user.id}/unban`,
    headers: auth(admin.token),
  });
  assert.equal(unbanned.statusCode, 200, unbanned.body);
  const unbannedUser = unbanned.json<{ user: AccountUser }>().user;
  assert.equal(unbannedUser.status, "active");
  assert.equal(unbannedUser.bannedUntil, null);

  const loginAfterUnban = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "user1@example.com", password: PASSWORD },
  });
  assert.equal(loginAfterUnban.statusCode, 200, loginAfterUnban.body);

  for (const target of [reviewerAccount.user, anotherAdmin, root.user, admin.user]) {
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${target.id}/ban`,
      headers: auth(admin.token),
      payload: { durationDays: null },
    });
    assert.equal(response.statusCode, 403, `${target.username} should be protected`);

    const edit = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${target.id}/profile`,
      headers: auth(admin.token),
      payload: { username: `${target.username}x` },
    });
    assert.equal(edit.statusCode, 403, `${target.username} should be protected from edits`);
  }

  const deleted = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/users/${userTwo.user.id}`,
    headers: auth(admin.token),
  });
  assert.equal(deleted.statusCode, 200, deleted.body);

  const loginAfterDelete = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "user2@example.com", password: PASSWORD },
  });
  assert.equal(loginAfterDelete.statusCode, 401);

  const deleteReviewer = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/users/${reviewerAccount.user.id}`,
    headers: auth(admin.token),
  });
  assert.equal(deleteReviewer.statusCode, 403);

  const deleteSelf = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/users/${admin.user.id}`,
    headers: auth(admin.token),
  });
  assert.equal(deleteSelf.statusCode, 403);
});

test("temporary bans expire automatically", async (t) => {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const harness = await createHarness({ now: () => current });
  t.after(() => harness.close());

  const admin = await register(harness.app, "admin", "admin@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const user = await register(harness.app, "user1", "user1@example.com");

  const banned = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${user.user.id}/ban`,
    headers: auth(admin.token),
    payload: { durationDays: 1 },
  });
  assert.equal(banned.statusCode, 200, banned.body);
  assert.equal(
    banned.json<{ user: AccountUser }>().user.bannedUntil,
    "2026-01-02T00:00:00.000Z",
  );

  current = new Date("2026-01-01T12:00:00.000Z");
  const stillBanned = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "user1@example.com", password: PASSWORD },
  });
  assert.equal(stillBanned.statusCode, 403);

  current = new Date("2026-01-02T00:00:01.000Z");
  const loginAfterExpiry = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "user1@example.com", password: PASSWORD },
  });
  assert.equal(loginAfterExpiry.statusCode, 200, loginAfterExpiry.body);

  const listed = await harness.app.inject({
    method: "GET",
    url: "/api/admin/users?search=user1",
    headers: auth(admin.token),
  });
  assert.equal(listed.statusCode, 200, listed.body);
  const listedUser = listed.json<{ users: AccountUser[] }>().users[0] as AccountUser;
  assert.equal(listedUser.status, "active");
  assert.equal(listedUser.bannedUntil, null);
});

test("admins can edit user profile and password", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const admin = await register(harness.app, "admin", "admin@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const user = await register(harness.app, "user1", "user1@example.com");

  const blockedEmail = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${user.user.id}/profile`,
    headers: auth(admin.token),
    payload: { email: "renamed@example.org" },
  });
  assert.equal(blockedEmail.statusCode, 400);
  assert.equal((blockedEmail.json() as { error: string }).error, "email_not_allowed");

  const updated = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${user.user.id}/profile`,
    headers: auth(admin.token),
    payload: {
      username: "renamed",
      email: "renamed@example.com",
      password: "newpassword123",
    },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  const updatedUser = updated.json<{ user: AccountUser }>().user;
  assert.equal(updatedUser.username, "renamed");
  assert.equal(updatedUser.email, "renamed@example.com");

  const revoked = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: auth(user.token),
  });
  assert.equal(revoked.statusCode, 401);

  const oldCredentials = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "user1@example.com", password: PASSWORD },
  });
  assert.equal(oldCredentials.statusCode, 401);

  const newCredentials = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "renamed@example.com", password: "newpassword123" },
  });
  assert.equal(newCredentials.statusCode, 200, newCredentials.body);

  const duplicate = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${user.user.id}/profile`,
    headers: auth(admin.token),
    payload: { username: "root" },
  });
  assert.equal(duplicate.statusCode, 409);

  const selfEdit = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${admin.user.id}/profile`,
    headers: auth(admin.token),
    payload: { username: "adminx" },
  });
  assert.equal(selfEdit.statusCode, 403);

  const superadminTarget = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${root.user.id}/profile`,
    headers: auth(admin.token),
    payload: { username: "rootx" },
  });
  assert.equal(superadminTarget.statusCode, 403);
});

test("superadmins manage every non-superadmin account but cannot modify superadmins", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const rootTwo = await register(harness.app, "root2", "root2@example.com");
  harness.accounts.setRole(rootTwo.user.id, { role: "superadmin" });
  const admin = await register(harness.app, "admin", "admin@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });

  const banned = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${admin.user.id}/ban`,
    headers: auth(root.token),
    payload: { durationDays: 30 },
  });
  assert.equal(banned.statusCode, 200, banned.body);
  assert.equal(banned.json<{ user: AccountUser }>().user.status, "disabled");

  const unbanned = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${admin.user.id}/unban`,
    headers: auth(root.token),
  });
  assert.equal(unbanned.statusCode, 200, unbanned.body);
  assert.equal(unbanned.json<{ user: AccountUser }>().user.status, "active");

  const deletedAdmin = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/users/${admin.user.id}`,
    headers: auth(root.token),
  });
  assert.equal(deletedAdmin.statusCode, 200, deletedAdmin.body);

  for (const target of [root.user, rootTwo.user]) {
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${target.id}/ban`,
      headers: auth(root.token),
      payload: { durationDays: 7 },
    });
    assert.equal(response.statusCode, 403);
  }
});

test("superadmins can grant and revoke the superadmin role", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const admin = await register(harness.app, "admin", "admin@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const user = await register(harness.app, "user1", "user1@example.com");

  const adminPromote = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${user.user.id}/role`,
    headers: auth(admin.token),
    payload: { role: "superadmin" },
  });
  assert.equal(adminPromote.statusCode, 403);

  const promoted = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${admin.user.id}/role`,
    headers: auth(root.token),
    payload: { role: "superadmin" },
  });
  assert.equal(promoted.statusCode, 200, promoted.body);
  assert.equal(promoted.json<{ user: AccountUser }>().user.role, "superadmin");

  const secondPromote = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${user.user.id}/role`,
    headers: auth(admin.token),
    payload: { role: "superadmin" },
  });
  assert.equal(secondPromote.statusCode, 200, secondPromote.body);
  assert.equal(secondPromote.json<{ user: AccountUser }>().user.role, "superadmin");

  const demoted = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${admin.user.id}/role`,
    headers: auth(root.token),
    payload: { role: "admin" },
  });
  assert.equal(demoted.statusCode, 200, demoted.body);
  assert.equal(demoted.json<{ user: AccountUser }>().user.role, "admin");

  const demotedAccess = await harness.app.inject({
    method: "GET",
    url: "/api/superadmin/users",
    headers: auth(admin.token),
  });
  assert.equal(demotedAccess.statusCode, 403);

  const selfDemote = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${root.user.id}/role`,
    headers: auth(root.token),
    payload: { role: "user" },
  });
  assert.equal(selfDemote.statusCode, 403);
});
