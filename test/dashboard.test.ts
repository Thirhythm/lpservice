process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountService, type AccountUser } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { CloudService } from "../src/cloud.js";
import type { Config } from "../src/config.js";
import { openDatabase } from "../src/database.js";
import { HashCache } from "../src/hash.js";
import { MailService } from "../src/mails.js";
import { ServiceStateStore } from "../src/service-state.js";
import { Sha256Service } from "../src/sha256.js";
import { SystemMetricsService } from "../src/system-metrics.js";
import { FakeOpenList } from "./fake-openlist.js";
import { installDefaultApiKey } from "./test-api-key.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";

interface SessionBody {
  token: string;
  user: AccountUser;
}

async function createHarness() {
  const directory = await mkdtemp(path.join(tmpdir(), "lpserver-dashboard-"));
  const localRoot = path.join(directory, "openlist");
  const cachePath = path.join(directory, "data", "hash-cache.json");
  await mkdir(localRoot, { recursive: true });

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
      adminEmails: new Set(["admin@example.com"]),
      superAdminEmails: new Set(["root@example.com", "root2@example.com"]),
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: 1024 * 1024,
      taskTimeoutMs: 1000,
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
    adminEmails: config.accounts.adminEmails,
    superAdminEmails: config.accounts.superAdminEmails,
    tokenTtlDays: config.accounts.tokenTtlDays,
  });
  const mails = new MailService({ db });
  const openlist = new FakeOpenList();
  const cloud = new CloudService({
    openlist,
    basePath: config.openlist.basePath,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
    taskTimeoutMs: config.cloud.taskTimeoutMs,
  });
  const serviceState = new ServiceStateStore({ db });
  const systemMetrics = new SystemMetricsService({ diskRoot: localRoot, cpuSampleMs: 2 });
  const app = await buildApp({
    config,
    openlist,
    sha256,
    accounts,
    mails,
    cloud,
    serviceState,
    systemMetrics,
  });
  const rawInject = installDefaultApiKey(app, API_KEY);

  return {
    app,
    rawInject,
    async close() {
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
  const response = await app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username, email, password: PASSWORD },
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
    system?: unknown;
  };
  assert.equal(reviewerBody.totalUsers, 4);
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

test("admins can only enable, disable or delete user accounts", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const admin = await register(harness.app, "admin", "admin@example.com");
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

  const disabled = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${userOne.user.id}/status`,
    headers: auth(admin.token),
    payload: { status: "disabled" },
  });
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.equal(disabled.json<{ user: AccountUser }>().user.status, "disabled");

  const blockedLogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { identifier: "user1", password: PASSWORD },
  });
  assert.equal(blockedLogin.statusCode, 403);
  assert.equal((blockedLogin.json() as { error: string }).error, "account_disabled");

  const blockedSession = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: auth(userOne.token),
  });
  assert.equal(blockedSession.statusCode, 401);

  const invalidStatus = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${userOne.user.id}/status`,
    headers: auth(admin.token),
    payload: { status: "suspended" },
  });
  assert.equal(invalidStatus.statusCode, 400);
  assert.equal((invalidStatus.json() as { error: string }).error, "invalid_status");

  for (const target of [reviewerAccount.user, anotherAdmin, root.user, admin.user]) {
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${target.id}/status`,
      headers: auth(admin.token),
      payload: { status: "disabled" },
    });
    assert.equal(response.statusCode, 403, `${target.username} should be protected`);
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
    payload: { identifier: "user2", password: PASSWORD },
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

test("superadmins manage every non-superadmin account but cannot modify superadmins", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const root = await register(harness.app, "root", "root@example.com");
  const rootTwo = await register(harness.app, "root2", "root2@example.com");
  const admin = await register(harness.app, "admin", "admin@example.com");

  const disabled = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${admin.user.id}/status`,
    headers: auth(root.token),
    payload: { status: "disabled" },
  });
  assert.equal(disabled.statusCode, 200, disabled.body);

  const reenabled = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${admin.user.id}/status`,
    headers: auth(root.token),
    payload: { status: "active" },
  });
  assert.equal(reenabled.statusCode, 200, reenabled.body);

  const deletedAdmin = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/users/${admin.user.id}`,
    headers: auth(root.token),
  });
  assert.equal(deletedAdmin.statusCode, 200, deletedAdmin.body);

  for (const target of [root.user, rootTwo.user]) {
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/admin/users/${target.id}/status`,
      headers: auth(root.token),
      payload: { status: "disabled" },
    });
    assert.equal(response.statusCode, 403);
  }

  const protectedSuperadmin = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/users/${rootTwo.user.id}/status`,
    headers: auth(root.token),
    payload: { status: "disabled" },
  });
  assert.equal(protectedSuperadmin.statusCode, 403);
});
