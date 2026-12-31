process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountService } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { AuditService } from "../src/audit.js";
import { ChartRegistry } from "../src/chart-registry.js";
import { ChartService } from "../src/charts.js";
import {
  CloudJobService,
  type CloudJobPayload,
  type CloudJobView,
} from "../src/cloud-jobs.js";
import { CloudService } from "../src/cloud.js";
import type { Config } from "../src/config.js";
import { openDatabase } from "../src/database.js";
import { HashCache } from "../src/hash.js";
import { MailService } from "../src/mails.js";
import { ServiceStateStore } from "../src/service-state.js";
import { Sha256Service } from "../src/sha256.js";
import { StorageError } from "../src/storage.js";
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import { VerificationService } from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";
import { FakeStorage } from "./fake-storage.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";
const BASE_PATH = "/data";

class FailingStorage extends FakeStorage {
  copyFailures = new Map<string, number>();
  deleteFailures = new Map<string, number>();
  copyAttempts = new Map<string, number>();

  failCopy(storagePath: string, times = 1): void {
    this.copyFailures.set(storagePath, times);
  }

  failDelete(storagePath: string, times = 1): void {
    this.deleteFailures.set(storagePath, times);
  }

  override async copyFile(
    sourcePath: string,
    destPath: string,
    options: { overwrite?: boolean } = {},
  ): Promise<void> {
    this.copyAttempts.set(destPath, (this.copyAttempts.get(destPath) ?? 0) + 1);
    const remaining = this.copyFailures.get(destPath) ?? 0;
    if (remaining > 0) {
      this.copyFailures.set(destPath, remaining - 1);
      throw new StorageError(`injected copy failure: ${destPath}`, 502);
    }
    return super.copyFile(sourcePath, destPath, options);
  }

  override async deleteFile(storagePath: string): Promise<void> {
    const remaining = this.deleteFailures.get(storagePath) ?? 0;
    if (remaining > 0) {
      this.deleteFailures.set(storagePath, remaining - 1);
      throw new StorageError(`injected delete failure: ${storagePath}`, 502);
    }
    return super.deleteFile(storagePath);
  }
}

async function createHarness(options: { storage?: FailingStorage } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-cloud-jobs-"));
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
      basePath: BASE_PATH,
      timeoutMs: 5000,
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
    sha256Concurrency: 1,
    metricsDiskRoot: directory,
    streamIdleTimeoutMs: 60_000,
    listCacheTtlMs: 10_000,
    authRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
    codeRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
  };

  const storage = options.storage ?? new FailingStorage("https://pan.example.com");
  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({ cache, storage, concurrency: 1 });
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
  const audit = new AuditService({ db });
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
    audit,
  });

  const admin = await register(app, "boss", "boss@example.com");
  accounts.setRole(admin.user.id, { role: "admin" });
  const reviewer = await register(app, "rev", "rev@example.com");
  accounts.setRole(reviewer.user.id, { role: "reviewer" });

  return {
    app,
    db,
    storage,
    jobs,
    registry,
    audit,
    admin,
    reviewer,
    async close() {
      await jobs.whenIdle();
      await app.close();
      db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function register(
  app: Awaited<ReturnType<typeof buildApp>>,
  username: string,
  email: string,
): Promise<{ token: string; user: { id: string } }> {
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
  return response.json() as { token: string; user: { id: string } };
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function submitAndWait(
  harness: Awaited<ReturnType<typeof createHarness>>,
  token: string,
  kind: string,
  payload: Record<string, unknown>,
) {
  const response = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/${kind}`,
    headers: auth(token),
    payload,
  });
  assert.equal(response.statusCode, 202, response.body);
  const job = (response.json() as { job: CloudJobView }).job;
  await harness.jobs.whenIdle();
  const fetched = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${job.id}`,
    headers: auth(token),
  });
  assert.equal(fetched.statusCode, 200, fetched.body);
  return { response, job, view: (fetched.json() as { job: CloudJobView }).job };
}

function addChart(registry: ChartRegistry, chartPath: string): void {
  registry.add({
    path: chartPath,
    name: chartPath.slice(chartPath.lastIndexOf("/") + 1),
    title: "Song",
    creator: "alice",
    ownerId: null,
    size: 3,
    modified: "2026-01-01T00:00:00.000Z",
    status: chartPath.startsWith("/SongPackages/Pending/") ? "pending" : "published",
  });
}

test("move, rename, copy and remove jobs update storage, charts and progress", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.admin.token);

  harness.storage.put("/data/SongPackages/Pending/album/a.lpz", "A");
  harness.storage.put("/data/SongPackages/Pending/album/sub/b.lpz", "B");
  addChart(harness.registry, "/SongPackages/Pending/album/a.lpz");

  const moved = await submitAndWait(harness, harness.admin.token, "move", {
    srcDir: "/SongPackages/Pending",
    dstDir: "/SongPackages/Sympathy",
    names: ["album"],
  });
  assert.equal(moved.response.headers["cache-control"], "no-store");
  assert.deepEqual(Object.keys(moved.job).sort(), [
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
  assert.equal(moved.job.type, "move");
  assert.equal(moved.job.status, "pending");
  assert.equal(moved.job.createdBy, harness.admin.user.id);
  assert.deepEqual(moved.job.payload, {
    srcDir: "/SongPackages/Pending",
    dstDir: "/SongPackages/Sympathy",
    names: ["album"],
    overwrite: false,
    skipExisting: false,
    merge: false,
  });
  assert.equal(moved.view.status, "completed");
  assert.equal(moved.view.processed, 4);
  assert.equal(moved.view.total, 4);
  assert.ok(moved.view.startedAt);
  assert.ok(moved.view.finishedAt);
  assert.equal(harness.storage.get("/data/SongPackages/Pending/album/a.lpz"), undefined);
  assert.equal(harness.storage.get("/data/SongPackages/Sympathy/album/a.lpz")?.data.toString(), "A");
  assert.equal(
    harness.storage.get("/data/SongPackages/Sympathy/album/sub/b.lpz")?.data.toString(),
    "B",
  );
  const movedChart = harness.registry.findByPath("/SongPackages/Sympathy/album/a.lpz");
  assert.ok(movedChart);
  assert.equal(movedChart.status, "published");
  assert.equal(harness.registry.findByPath("/SongPackages/Pending/album/a.lpz"), undefined);

  const copied = await submitAndWait(harness, harness.admin.token, "copy", {
    srcDir: "/SongPackages/Sympathy",
    dstDir: "/SongPackages/Album",
    names: ["album"],
  });
  assert.equal(copied.view.status, "completed");
  assert.equal(copied.view.processed, 2);
  assert.equal(copied.view.total, 2);
  assert.equal(harness.storage.get("/data/SongPackages/Album/album/a.lpz")?.data.toString(), "A");
  assert.ok(harness.storage.get("/data/SongPackages/Sympathy/album/a.lpz"));
  const copiedChart = harness.registry.findByPath("/SongPackages/Album/album/a.lpz");
  assert.ok(copiedChart);
  assert.equal(copiedChart.title, "Song");
  assert.equal(copiedChart.status, "published");

  const renamed = await submitAndWait(harness, harness.admin.token, "rename", {
    path: "/SongPackages/Album/album/a.lpz",
    name: "renamed.lpz",
  });
  assert.equal(renamed.view.status, "completed");
  assert.equal(renamed.view.processed, 2);
  assert.equal(renamed.view.total, 2);
  assert.equal(harness.storage.get("/data/SongPackages/Album/album/a.lpz"), undefined);
  assert.ok(harness.storage.get("/data/SongPackages/Album/album/renamed.lpz"));
  assert.equal(
    harness.registry.findByPath("/SongPackages/Album/album/a.lpz"),
    undefined,
  );
  const renamedChart = harness.registry.findByPath(
    "/SongPackages/Album/album/renamed.lpz",
  );
  assert.ok(renamedChart);
  assert.equal(renamedChart.name, "renamed.lpz");

  const removed = await submitAndWait(harness, harness.admin.token, "remove", {
    dir: "/SongPackages/Album",
    names: ["album"],
  });
  assert.equal(removed.view.status, "completed");
  assert.equal(removed.view.processed, 2);
  assert.equal(removed.view.total, 2);
  assert.equal(harness.storage.get("/data/SongPackages/Album/album/renamed.lpz"), undefined);
  assert.equal(harness.storage.get("/data/SongPackages/Album/album/sub/b.lpz"), undefined);
  assert.equal(
    harness.registry.findByPath("/SongPackages/Album/album/renamed.lpz"),
    undefined,
  );

  const listResponse = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/jobs",
    headers,
  });
  assert.equal(listResponse.statusCode, 200, listResponse.body);
  assert.equal(
    (listResponse.json() as { jobs: CloudJobView[] }).jobs.length,
    4,
  );
});

test("conflicts fail planning without mutations while skipExisting and merge apply", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  harness.storage.put("/data/src/a.txt", "new-a");
  harness.storage.put("/data/src/b.txt", "new-b");
  harness.storage.put("/data/dst/a.txt", "old-a");

  const conflict = await submitAndWait(harness, harness.admin.token, "copy", {
    srcDir: "/src",
    dstDir: "/dst",
    names: ["a.txt"],
  });
  assert.equal(conflict.view.status, "failed");
  assert.match(conflict.view.error ?? "", /destination already exists/);
  assert.equal(conflict.view.processed, 0);
  assert.equal(conflict.view.total, 0);
  assert.equal(harness.storage.get("/data/dst/a.txt")?.data.toString(), "old-a");
  assert.equal(
    harness.storage.calls.filter((call) => call.name === "copyFile").length,
    0,
  );
  assert.equal(harness.registry.findByPath("/dst/a.txt"), undefined);

  const skipped = await submitAndWait(harness, harness.admin.token, "copy", {
    srcDir: "/src",
    dstDir: "/dst",
    names: ["a.txt"],
    skipExisting: true,
  });
  assert.equal(skipped.view.status, "completed");
  assert.equal(skipped.view.processed, 1);
  assert.equal(skipped.view.total, 1);
  assert.equal(harness.storage.get("/data/dst/a.txt")?.data.toString(), "old-a");
  assert.equal(
    harness.storage.calls.filter((call) => call.name === "copyFile").length,
    0,
  );

  const merged = await submitAndWait(harness, harness.admin.token, "copy", {
    srcDir: "/src",
    dstDir: "/dst",
    names: ["a.txt"],
    merge: true,
  });
  assert.equal(merged.view.status, "completed");
  assert.equal(harness.storage.get("/data/dst/a.txt")?.data.toString(), "new-a");

  harness.storage.put("/data/ren/a.txt", "old");
  harness.storage.put("/data/ren/b.txt", "new");
  const renameConflict = await submitAndWait(harness, harness.admin.token, "rename", {
    path: "/ren/b.txt",
    name: "a.txt",
  });
  assert.equal(renameConflict.view.status, "failed");
  assert.match(renameConflict.view.error ?? "", /destination already exists/);
  assert.equal(harness.storage.get("/data/ren/a.txt")?.data.toString(), "old");
  assert.equal(harness.storage.get("/data/ren/b.txt")?.data.toString(), "new");

  const renamed = await submitAndWait(harness, harness.admin.token, "rename", {
    path: "/ren/b.txt",
    name: "a.txt",
    overwrite: true,
  });
  assert.equal(renamed.view.status, "completed");
  assert.equal(harness.storage.get("/data/ren/a.txt")?.data.toString(), "new");
  assert.equal(harness.storage.get("/data/ren/b.txt"), undefined);
});

test("failed jobs checkpoint progress and retry resumes remaining steps only", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.put("/data/src/a.txt", "A");
  harness.storage.put("/data/src/b.txt", "B");
  harness.storage.put("/data/src/c.txt", "C");
  harness.storage.failCopy("/data/dst/b.txt", 1);

  const failed = await submitAndWait(harness, harness.admin.token, "move", {
    srcDir: "/src",
    dstDir: "/dst",
    names: ["a.txt", "b.txt", "c.txt"],
  });
  assert.equal(failed.view.status, "failed");
  assert.match(failed.view.error ?? "", /injected copy failure/);
  assert.equal(failed.view.processed, 1);
  assert.equal(failed.view.total, 6);
  assert.equal(harness.storage.get("/data/dst/a.txt")?.data.toString(), "A");
  assert.equal(harness.storage.get("/data/dst/b.txt"), undefined);
  assert.equal(harness.storage.get("/data/dst/c.txt"), undefined);
  assert.equal(harness.storage.get("/data/src/a.txt")?.data.toString(), "A");
  assert.equal(harness.storage.get("/data/src/b.txt")?.data.toString(), "B");
  assert.equal(harness.storage.get("/data/src/c.txt")?.data.toString(), "C");

  const retry = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${failed.job.id}/retry`,
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(retry.statusCode, 202, retry.body);
  assert.equal((retry.json() as { job: CloudJobView }).job.status, "pending");
  await harness.jobs.whenIdle();

  const fetched = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${failed.job.id}`,
    headers: auth(harness.admin.token),
  });
  const view = (fetched.json() as { job: CloudJobView }).job;
  assert.equal(view.status, "completed");
  assert.equal(view.processed, 6);
  assert.equal(view.total, 6);
  assert.equal(view.error, null);
  assert.equal(harness.storage.get("/data/dst/a.txt")?.data.toString(), "A");
  assert.equal(harness.storage.get("/data/dst/b.txt")?.data.toString(), "B");
  assert.equal(harness.storage.get("/data/dst/c.txt")?.data.toString(), "C");
  assert.equal(harness.storage.get("/data/src/a.txt"), undefined);
  assert.equal(harness.storage.get("/data/src/b.txt"), undefined);
  assert.equal(harness.storage.get("/data/src/c.txt"), undefined);
  assert.equal(harness.storage.copyAttempts.get("/data/dst/a.txt"), 1);
  assert.equal(harness.storage.copyAttempts.get("/data/dst/b.txt"), 2);
  assert.equal(harness.storage.copyAttempts.get("/data/dst/c.txt"), 1);

  const again = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${failed.job.id}/retry`,
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(again.statusCode, 409);
  assert.equal((again.json() as { error: string }).error, "invalid_state");

  const auditLogs = harness.audit.list({ perPage: 200 }).logs;
  const retryLog = auditLogs.find(
    (log) => log.action === "cloud.job.retry" && log.outcome === "success",
  );
  assert.ok(retryLog);
  assert.equal(retryLog.detail, `job=${failed.job.id}; type=move`);
});

test("rollback restores moved sources and removes new destinations", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.put("/data/src/a.txt", "A");
  harness.storage.put("/data/src/b.txt", "B");
  harness.storage.failDelete("/data/src/b.txt", 1);

  const failed = await submitAndWait(harness, harness.admin.token, "move", {
    srcDir: "/src",
    dstDir: "/dst",
    names: ["a.txt", "b.txt"],
  });
  assert.equal(failed.view.status, "failed");
  assert.equal(failed.view.processed, 3);
  assert.equal(failed.view.total, 4);
  assert.equal(harness.storage.get("/data/src/a.txt"), undefined);
  assert.equal(harness.storage.get("/data/src/b.txt")?.data.toString(), "B");
  assert.ok(harness.storage.get("/data/dst/a.txt"));
  assert.ok(harness.storage.get("/data/dst/b.txt"));

  const rollback = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${failed.job.id}/rollback`,
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(rollback.statusCode, 200, rollback.body);
  const rolledBack = (rollback.json() as { job: CloudJobView }).job;
  assert.equal(rolledBack.status, "rolled_back");
  assert.match(rolledBack.summary ?? "", /deleted=2/);
  assert.match(rolledBack.summary ?? "", /restored=1/);
  assert.equal(harness.storage.get("/data/src/a.txt")?.data.toString(), "A");
  assert.equal(harness.storage.get("/data/src/b.txt")?.data.toString(), "B");
  assert.equal(harness.storage.get("/data/dst/a.txt"), undefined);
  assert.equal(harness.storage.get("/data/dst/b.txt"), undefined);

  const fetched = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${failed.job.id}`,
    headers: auth(harness.admin.token),
  });
  assert.equal((fetched.json() as { job: CloudJobView }).job.status, "rolled_back");

  const retry = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${failed.job.id}/retry`,
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(retry.statusCode, 409);

  const rollbackAgain = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${failed.job.id}/rollback`,
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(rollbackAgain.statusCode, 409);

  const auditLogs = harness.audit.list({ perPage: 200 }).logs;
  const rollbackLog = auditLogs.find(
    (log) => log.action === "cloud.job.rollback" && log.outcome === "success",
  );
  assert.ok(rollbackLog);
  assert.match(rollbackLog.detail ?? "", new RegExp(`job=${failed.job.id}`));
});

test("rollback reports overwritten destinations as unrestorable", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.put("/data/src/a.txt", "new-a");
  harness.storage.put("/data/src/b.txt", "new-b");
  harness.storage.put("/data/dst/a.txt", "old-a");
  harness.storage.failCopy("/data/dst/b.txt", 1);

  const failed = await submitAndWait(harness, harness.admin.token, "copy", {
    srcDir: "/src",
    dstDir: "/dst",
    names: ["a.txt", "b.txt"],
    overwrite: true,
  });
  assert.equal(failed.view.status, "failed");
  assert.equal(failed.view.processed, 1);
  assert.equal(failed.view.total, 2);
  assert.equal(harness.storage.get("/data/dst/a.txt")?.data.toString(), "new-a");

  const rollback = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${failed.job.id}/rollback`,
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(rollback.statusCode, 200, rollback.body);
  const job = (rollback.json() as { job: CloudJobView }).job;
  assert.equal(job.status, "rolled_back");
  assert.match(job.summary ?? "", /deleted=0/);
  assert.match(job.summary ?? "", /restored=0/);
  assert.match(job.summary ?? "", /unrestorable=\/dst\/a\.txt/);
  assert.equal(harness.storage.get("/data/dst/a.txt")?.data.toString(), "new-a");
  assert.equal(harness.storage.get("/data/dst/b.txt"), undefined);
});

test("remove jobs cannot be rolled back and jobs without completed steps are rejected", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.put("/data/src/a.txt", "A");
  harness.storage.put("/data/src/b.txt", "B");
  harness.storage.failDelete("/data/src/b.txt", 1);

  const failed = await submitAndWait(harness, harness.admin.token, "remove", {
    dir: "/src",
    names: ["a.txt", "b.txt"],
  });
  assert.equal(failed.view.status, "failed");
  assert.equal(failed.view.processed, 1);
  assert.equal(failed.view.total, 2);
  assert.equal(harness.storage.get("/data/src/a.txt"), undefined);
  assert.equal(harness.storage.get("/data/src/b.txt")?.data.toString(), "B");

  const rollback = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${failed.job.id}/rollback`,
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(rollback.statusCode, 409);
  assert.deepEqual(rollback.json(), {
    error: "job_not_rollbackable",
    message: "remove jobs cannot be rolled back",
  });
  const fetched = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${failed.job.id}`,
    headers: auth(harness.admin.token),
  });
  assert.equal((fetched.json() as { job: CloudJobView }).job.status, "failed");

  harness.storage.put("/data/src2/a.txt", "A");
  harness.storage.put("/data/dst2/a.txt", "existing");
  const noSteps = await submitAndWait(harness, harness.admin.token, "copy", {
    srcDir: "/src2",
    dstDir: "/dst2",
    names: ["a.txt"],
  });
  assert.equal(noSteps.view.status, "failed");
  const noStepsRollback = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${noSteps.job.id}/rollback`,
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(noStepsRollback.statusCode, 409);
  assert.equal(
    (noStepsRollback.json() as { error: string }).error,
    "job_not_rollbackable",
  );
});

test("recoverInterrupted fails running jobs and retry resumes from the stored plan", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.put("/data/c1/a.txt", "A");
  harness.storage.put("/data/c1/b.txt", "B");
  harness.storage.put("/data/c2/a.txt", "A");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const payload: CloudJobPayload = {
    srcDir: "/c1",
    dstDir: "/c2",
    names: ["a.txt", "b.txt"],
    overwrite: false,
    skipExisting: false,
    merge: false,
  };
  const plan = [
    {
      kind: "copy",
      source: "/c1/a.txt",
      dest: "/c2/a.txt",
      status: "completed",
      existedBefore: false,
      overwrote: false,
      error: null,
    },
    {
      kind: "copy",
      source: "/c1/b.txt",
      dest: "/c2/b.txt",
      status: "pending",
      existedBefore: false,
      overwrote: false,
      error: null,
    },
  ];
  harness.db
    .prepare(
      `INSERT INTO cloud_jobs
         (id, type, status, payload, plan, processed, total, created_by, created_at, started_at, updated_at)
       VALUES (?, 'copy', 'running', ?, ?, 1, 2, ?, ?, ?, ?)`,
    )
    .run(
      "job-running",
      JSON.stringify(payload),
      JSON.stringify(plan),
      harness.admin.user.id,
      timestamp,
      timestamp,
      timestamp,
    );
  harness.db
    .prepare(
      `INSERT INTO cloud_jobs
         (id, type, status, payload, plan, created_by, created_at, updated_at)
       VALUES (?, 'copy', 'pending', ?, '[]', ?, ?, ?)`,
    )
    .run("job-pending", JSON.stringify(payload), harness.admin.user.id, timestamp, timestamp);

  assert.equal(harness.jobs.recoverInterrupted(), 1);

  const failedResponse = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/jobs/job-running",
    headers: auth(harness.admin.token),
  });
  const failed = (failedResponse.json() as { job: CloudJobView }).job;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "interrupted by server restart");
  assert.equal(failed.processed, 1);
  assert.equal(failed.total, 2);

  const pendingResponse = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/jobs/job-pending",
    headers: auth(harness.admin.token),
  });
  assert.equal((pendingResponse.json() as { job: CloudJobView }).job.status, "pending");

  const retry = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/jobs/job-running/retry",
    headers: auth(harness.admin.token),
    payload: {},
  });
  assert.equal(retry.statusCode, 202, retry.body);
  await harness.jobs.whenIdle();

  const completedResponse = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/jobs/job-running",
    headers: auth(harness.admin.token),
  });
  const completed = (completedResponse.json() as { job: CloudJobView }).job;
  assert.equal(completed.status, "completed");
  assert.equal(completed.processed, 2);
  assert.equal(completed.total, 2);
  assert.equal(harness.storage.get("/data/c2/b.txt")?.data.toString(), "B");
  assert.deepEqual(
    harness.storage.calls
      .filter((call) => call.name === "copyFile")
      .map((call) => call.args[1]),
    ["/data/c2/b.txt"],
  );
});

test("job endpoints enforce permissions, ownership and record audit entries", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.put("/data/music/b.lpz", "B");
  harness.storage.put("/data/SongPackages/a.lpz", "A");
  harness.storage.put("/data/SongPackages/sub/x.lpz", "X");

  const copyForbidden = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/copy",
    headers: auth(harness.reviewer.token),
    payload: {
      srcDir: "/SongPackages",
      dstDir: "/SongPackages/sub",
      names: ["a.lpz"],
    },
  });
  assert.equal(copyForbidden.statusCode, 403, copyForbidden.body);

  const directoryMove = await harness.app.inject({
    method: "POST",
    url: "/api/admin/cloud/move",
    headers: auth(harness.reviewer.token),
    payload: {
      srcDir: "/SongPackages",
      dstDir: "/SongPackages/other",
      names: ["sub"],
    },
  });
  assert.equal(directoryMove.statusCode, 403, directoryMove.body);

  const adminJob = await submitAndWait(harness, harness.admin.token, "move", {
    srcDir: "/music",
    dstDir: "/archive",
    names: ["b.lpz"],
  });
  assert.equal(adminJob.view.status, "completed");

  const reviewerJob = await submitAndWait(harness, harness.reviewer.token, "rename", {
    path: "/SongPackages/a.lpz",
    name: "c.lpz",
  });
  assert.equal(reviewerJob.view.status, "completed");
  assert.equal(reviewerJob.job.createdBy, harness.reviewer.user.id);

  const reviewerOwn = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${reviewerJob.job.id}`,
    headers: auth(harness.reviewer.token),
  });
  assert.equal(reviewerOwn.statusCode, 200, reviewerOwn.body);
  assert.equal(reviewerOwn.headers["cache-control"], "no-store");

  const reviewerOther = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${adminJob.job.id}`,
    headers: auth(harness.reviewer.token),
  });
  assert.equal(reviewerOther.statusCode, 403);
  assert.equal((reviewerOther.json() as { error: string }).error, "forbidden");

  const adminOther = await harness.app.inject({
    method: "GET",
    url: `/api/admin/cloud/jobs/${reviewerJob.job.id}`,
    headers: auth(harness.admin.token),
  });
  assert.equal(adminOther.statusCode, 200, adminOther.body);

  const missing = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/jobs/missing-id",
    headers: auth(harness.reviewer.token),
  });
  assert.equal(missing.statusCode, 404);
  assert.equal((missing.json() as { error: string }).error, "job_not_found");

  const reviewerRetryOther = await harness.app.inject({
    method: "POST",
    url: `/api/admin/cloud/jobs/${adminJob.job.id}/retry`,
    headers: auth(harness.reviewer.token),
    payload: {},
  });
  assert.equal(reviewerRetryOther.statusCode, 403);

  const reviewerList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/jobs",
    headers: auth(harness.reviewer.token),
  });
  assert.equal(reviewerList.statusCode, 200, reviewerList.body);
  assert.deepEqual(
    (reviewerList.json() as { jobs: CloudJobView[] }).jobs.map((job) => job.id),
    [reviewerJob.job.id],
  );

  const adminList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/cloud/jobs",
    headers: auth(harness.admin.token),
  });
  assert.equal(adminList.statusCode, 200, adminList.body);
  assert.deepEqual(
    (adminList.json() as { jobs: CloudJobView[] }).jobs.map((job) => job.id).sort(),
    [adminJob.job.id, reviewerJob.job.id].sort(),
  );

  const logs = harness.audit.list({ perPage: 200 }).logs;
  const renameLog = logs.find((log) => log.action === "cloud.rename");
  assert.ok(renameLog);
  assert.equal(renameLog.actorId, harness.reviewer.user.id);
  assert.equal(renameLog.targetId, "/SongPackages/c.lpz");
  assert.equal(
    renameLog.detail,
    `/SongPackages/a.lpz -> /SongPackages/c.lpz; job=${reviewerJob.job.id}`,
  );
  const moveLog = logs.find((log) => log.action === "cloud.move");
  assert.ok(moveLog);
  assert.equal(moveLog.actorId, harness.admin.user.id);
  assert.equal(moveLog.targetId, "/archive");
  assert.equal(moveLog.detail, `/music -> /archive; b.lpz (1); job=${adminJob.job.id}`);
});
