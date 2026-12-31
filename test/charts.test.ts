process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { AccountService } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { ChartRegistry } from "../src/chart-registry.js";
import { ChartError, ChartService } from "../src/charts.js";
import { CloudJobService } from "../src/cloud-jobs.js";
import { CloudService, FULL_CLOUD_ACCESS } from "../src/cloud.js";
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
const BASE_PATH = "/data";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = (crc >>> 8) ^ (CRC_TABLE[(crc ^ byte) & 0xff] as number);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipInput {
  name: string;
  content: string;
  store?: boolean;
}

function buildZip(entries: ZipInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const content = Buffer.from(entry.content, "utf8");
    const data = entry.store ? content : deflateRawSync(content);
    const method = entry.store ? 0 : 8;
    const crc = crc32(content);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuffer, eocd]);
}

function chartPackage(creator: string, title: string, store = false): Buffer {
  return buildZip([
    {
      name: "chart.lp",
      content: JSON.stringify({ General: { Creator: creator, Title: title } }),
      store,
    },
    { name: "cover.png", content: "png", store },
  ]);
}

interface Harness {
  app: Awaited<ReturnType<typeof buildApp>>;
  storage: FakeStorage;
  registry: ChartRegistry;
  cloud: CloudService;
  jobs: CloudJobService;
  accounts: AccountService;
  userToken: string;
  userId: string;
  close(): Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-charts-"));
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

  const storage = new FakeStorage("https://pan.example.com");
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
  });

  const user = await register(app, "alice", "alice@example.com");

  return {
    app,
    storage,
    registry,
    cloud,
    jobs,
    accounts,
    userToken: user.token,
    userId: user.user.id,
    async close() {
      await jobs.whenIdle();
      await app.close();
      db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function register(
  app: Harness["app"],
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

test("lists only charts recorded for the signed-in user", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  harness.registry.add({
    path: "/SongPackages/Pending/a.lpz",
    name: "a.lpz",
    title: "Song A",
    creator: "alice",
    ownerId: harness.userId,
    size: 10,
    modified: "2026-03-01T00:00:00.000Z",
    status: "pending",
  });
  harness.registry.add({
    path: "/SongPackages/Pending/other.lpz",
    name: "other.lpz",
    title: "Other",
    creator: "bob",
    ownerId: null,
    size: 10,
    modified: "2026-03-02T00:00:00.000Z",
    status: "pending",
  });
  harness.registry.add({
    path: "/SongPackages/Sympathy/b.lpz",
    name: "b.lpz",
    title: "Song B",
    creator: " ALICE ",
    ownerId: harness.userId,
    size: 10,
    modified: "2026-02-01T00:00:00.000Z",
    status: "published",
  });
  harness.registry.add({
    path: "/SongPackages/Album/2026/c.lpz",
    name: "c.lpz",
    title: "Song C",
    creator: "alice",
    ownerId: harness.userId,
    size: 10,
    modified: "2026-04-01T00:00:00.000Z",
    status: "published",
  });

  const response = await harness.app.inject({
    method: "GET",
    url: "/api/charts/mine",
    headers: {
      ...auth(harness.userToken),
      host: "api.example.com",
      "x-forwarded-proto": "https",
    },
  });
  assert.equal(response.statusCode, 200, response.body);

  const payload = response.json() as {
    charts: Array<{ title: string; name: string; path: string; status: string; url: string }>;
    skipped: number;
  };
  assert.equal(payload.skipped, 0);
  assert.deepEqual(
    payload.charts.map((chart) => [chart.title, chart.status]),
    [
      ["Song C", "published"],
      ["Song A", "pending"],
      ["Song B", "published"],
    ],
  );
  assert.deepEqual(
    payload.charts.map((chart) => chart.path),
    [
      "/SongPackages/Album/2026/c.lpz",
      "/SongPackages/Pending/a.lpz",
      "/SongPackages/Sympathy/b.lpz",
    ],
  );
  assert.ok(payload.charts.every((chart) => chart.url.startsWith("https://api.example.com/d/")));
  assert.equal(harness.storage.lastPath, "", "listMine must not scan object storage");
});

test("upload validates chart.lp, Creator, and renames name conflicts", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  harness.storage.put(
    "/data/SongPackages/Pending/a.lpz",
    chartPackage("alice", "Song A"),
  );

  const upload = async (name: string, body: Buffer) =>
    harness.app.inject({
      method: "PUT",
      url: `/api/charts/upload?name=${encodeURIComponent(name)}`,
      headers: { ...auth(harness.userToken), "content-type": "application/octet-stream" },
      payload: body,
    });

  const renamed = await upload("a.lpz", chartPackage("alice", "Song A"));
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.deepEqual(renamed.json(), {
    ok: true,
    name: "a (1).lpz",
    path: "/SongPackages/Pending/a (1).lpz",
    title: "Song A",
    renamed: true,
  });
  assert.equal(harness.storage.uploads.length, 1);
  assert.equal(harness.storage.uploads[0]?.path, "/data/SongPackages/Pending/a (1).lpz");

  const recorded = harness.registry.findByPath("/SongPackages/Pending/a (1).lpz");
  assert.ok(recorded);
  assert.equal(recorded.title, "Song A");
  assert.equal(recorded.creator, "alice");
  assert.equal(recorded.ownerId, harness.userId);
  assert.equal(recorded.status, "pending");
  assert.equal(recorded.size, chartPackage("alice", "Song A").length);

  const mismatch = await upload("b.lpz", chartPackage("bob", "Song B"));
  assert.equal(mismatch.statusCode, 403);
  assert.equal((mismatch.json() as { error: string }).error, "creator_mismatch");
  assert.equal(harness.storage.uploads.length, 1);

  const invalid = await upload("c.lpz", Buffer.from("not a zip"));
  assert.equal(invalid.statusCode, 400);
  assert.equal((invalid.json() as { error: string }).error, "invalid_chart_package");

  const wrongExtension = await upload("d.zip", chartPackage("alice", "Song D"));
  assert.equal(wrongExtension.statusCode, 400);
  assert.equal((wrongExtension.json() as { error: string }).error, "invalid_name");
});

test("upload times out when the request stream stalls and still cleans up", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const service = new ChartService({
    storage: harness.storage,
    registry: harness.registry,
    basePath: BASE_PATH,
    uploadMaxBytes: 1024 * 1024,
    streamIdleTimeoutMs: 30,
  });
  const stalled = new Readable({ read() {} });
  stalled.push(Buffer.from("x"));

  await assert.rejects(
    () =>
      service.upload({
        userId: harness.userId,
        username: "alice",
        name: "stalled.lpz",
        length: 10,
        source: stalled,
      }),
    (error: unknown) =>
      error instanceof ChartError &&
      error.statusCode === 408 &&
      error.code === "transfer_timeout",
  );
  assert.equal(harness.storage.uploads.length, 0);
  assert.equal(harness.registry.listByOwner(harness.userId).length, 0);
});

test("upload rejects non-binary content types before parsing", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const headers = auth(harness.userToken);

  const jsonBody = await harness.app.inject({
    method: "PUT",
    url: "/api/charts/upload?name=json.lpz",
    headers: { ...headers, "content-type": "application/json" },
    payload: { hello: "world" },
  });
  assert.equal(jsonBody.statusCode, 415);
  assert.equal((jsonBody.json() as { error: string }).error, "unsupported_media_type");

  const missingType = await harness.app.inject({
    method: "PUT",
    url: "/api/charts/upload?name=missing.lpz",
    headers,
    payload: chartPackage("alice", "Missing"),
  });
  assert.equal(missingType.statusCode, 415);
  assert.equal((missingType.json() as { error: string }).error, "unsupported_media_type");
  assert.equal(harness.storage.uploads.length, 0);
});

test("upload works when Pending has no objects and records the chart without traversal", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const response = await harness.app.inject({
    method: "PUT",
    url: "/api/charts/upload?name=fresh.lpz",
    headers: { ...auth(harness.userToken), "content-type": "application/octet-stream" },
    payload: chartPackage("alice", "Fresh"),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    ok: true,
    name: "fresh.lpz",
    path: "/SongPackages/Pending/fresh.lpz",
    title: "Fresh",
    renamed: false,
  });

  harness.storage.lastPath = "";
  const mine = await harness.app.inject({
    method: "GET",
    url: "/api/charts/mine",
    headers: auth(harness.userToken),
  });
  assert.equal(mine.statusCode, 200, mine.body);
  const payload = mine.json() as { charts: Array<{ path: string; title: string }> };
  assert.deepEqual(payload.charts.map((chart) => [chart.path, chart.title]), [
    ["/SongPackages/Pending/fresh.lpz", "Fresh"],
  ]);
  assert.equal(harness.storage.lastPath, "");
});

test("remove deletes only charts owned by the signed-in user", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  const bob = await register(harness.app, "bob", "bob@example.com");

  harness.storage.put(
    "/data/SongPackages/Pending/mine.lpz",
    chartPackage("alice", "Mine"),
  );
  harness.registry.add({
    path: "/SongPackages/Pending/mine.lpz",
    name: "mine.lpz",
    title: "Mine",
    creator: "alice",
    ownerId: harness.userId,
    size: 10,
    modified: "2026-03-01T00:00:00.000Z",
    status: "pending",
  });
  harness.storage.put(
    "/data/SongPackages/Sympathy/theirs.lpz",
    chartPackage("bob", "Theirs"),
  );
  harness.registry.add({
    path: "/SongPackages/Sympathy/theirs.lpz",
    name: "theirs.lpz",
    title: "Theirs",
    creator: "bob",
    ownerId: bob.user.id,
    size: 10,
    modified: "2026-03-01T00:00:00.000Z",
    status: "published",
  });

  const removed = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/SongPackages/Pending/mine.lpz" },
  });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(harness.storage.removals, [
    { dir: "/data/SongPackages/Pending", names: ["mine.lpz"] },
  ]);
  assert.equal(harness.registry.findByPath("/SongPackages/Pending/mine.lpz"), undefined);
  assert.equal(harness.storage.get("/data/SongPackages/Pending/mine.lpz"), undefined);

  const forbidden = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/SongPackages/Sympathy/theirs.lpz" },
  });
  assert.equal(forbidden.statusCode, 403);

  const outside = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/Other/mine.lpz" },
  });
  assert.equal(outside.statusCode, 403);

  const invalidPath = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/SongPackages/../mine.lpz" },
  });
  assert.equal(invalidPath.statusCode, 400);
  assert.equal((invalidPath.json() as { error: string }).error, "invalid_input");

  const missingPath = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: {},
  });
  assert.equal(missingPath.statusCode, 400);
  const missingPathBody = missingPath.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(missingPathBody.statusCode, 400);
  assert.equal(missingPathBody.error, "Bad Request");
  assert.match(missingPathBody.message, /path/);

  const missing = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/SongPackages/Album/gone.lpz" },
  });
  assert.equal(missing.statusCode, 404);
});

test("remove falls back to chart.lp for legacy files without a record", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  harness.storage.put(
    "/data/SongPackages/Pending/legacy.lpz",
    chartPackage("alice", "Legacy"),
  );
  const removed = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/SongPackages/Pending/legacy.lpz" },
  });
  assert.equal(removed.statusCode, 200, removed.body);

  harness.storage.put(
    "/data/SongPackages/Pending/legacy-bob.lpz",
    chartPackage("bob", "Legacy Bob"),
  );
  const forbidden = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/SongPackages/Pending/legacy-bob.lpz" },
  });
  assert.equal(forbidden.statusCode, 403);
});

test("cloud moves, copies and removals keep chart records in sync", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  harness.storage.put(
    "/data/SongPackages/Pending/a.lpz",
    chartPackage("alice", "Song A"),
  );
  harness.registry.add({
    path: "/SongPackages/Pending/a.lpz",
    name: "a.lpz",
    title: "Song A",
    creator: "alice",
    ownerId: harness.userId,
    size: 10,
    modified: "2026-03-01T00:00:00.000Z",
    status: "pending",
  });

  const actor = { id: harness.userId, role: "admin" };

  const movedJob = await harness.cloud.submitMove(
    { srcDir: "/SongPackages/Pending", dstDir: "/SongPackages/Sympathy", names: ["a.lpz"] },
    FULL_CLOUD_ACCESS,
    harness.userId,
  );
  await harness.jobs.whenIdle();
  assert.equal(harness.jobs.get(movedJob.id, actor).status, "completed");
  const moved = harness.registry.findByPath("/SongPackages/Sympathy/a.lpz");
  assert.ok(moved);
  assert.equal(moved.status, "published");
  assert.equal(moved.ownerId, harness.userId);
  assert.equal(harness.registry.findByPath("/SongPackages/Pending/a.lpz"), undefined);

  const renamedJob = await harness.cloud.submitRename(
    { path: "/SongPackages/Sympathy/a.lpz", name: "renamed.lpz" },
    FULL_CLOUD_ACCESS,
    harness.userId,
  );
  await harness.jobs.whenIdle();
  assert.equal(harness.jobs.get(renamedJob.id, actor).status, "completed");
  assert.equal(harness.registry.findByPath("/SongPackages/Sympathy/a.lpz"), undefined);
  const renamed = harness.registry.findByPath("/SongPackages/Sympathy/renamed.lpz");
  assert.ok(renamed);
  assert.equal(renamed.ownerId, harness.userId);

  const copiedJob = await harness.cloud.submitCopy(
    { srcDir: "/SongPackages/Sympathy", dstDir: "/SongPackages/Album", names: ["renamed.lpz"] },
    FULL_CLOUD_ACCESS,
    harness.userId,
  );
  await harness.jobs.whenIdle();
  assert.equal(harness.jobs.get(copiedJob.id, actor).status, "completed");
  const copied = harness.registry.findByPath("/SongPackages/Album/renamed.lpz");
  assert.ok(copied);
  assert.equal(copied.title, "Song A");
  assert.equal(copied.ownerId, harness.userId);

  const removedJob = await harness.cloud.submitRemove(
    { dir: "/SongPackages/Album", names: ["renamed.lpz"] },
    FULL_CLOUD_ACCESS,
    harness.userId,
  );
  await harness.jobs.whenIdle();
  assert.equal(harness.jobs.get(removedJob.id, actor).status, "completed");
  assert.equal(harness.registry.findByPath("/SongPackages/Album/renamed.lpz"), undefined);
});

test("reviewers can upload their own charts", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const reviewer = await register(harness.app, "rev", "rev@example.com");
  harness.accounts.setRole(reviewer.user.id, { role: "reviewer" });

  const response = await harness.app.inject({
    method: "PUT",
    url: "/api/charts/upload?name=rev.lpz",
    headers: { ...auth(reviewer.token), "content-type": "application/octet-stream" },
    payload: chartPackage("rev", "Reviewer Chart"),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(harness.storage.uploads[0]?.path, "/data/SongPackages/Pending/rev.lpz");
});

test("chart ownership survives a username rename and takeover of the old name", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const upload = await harness.app.inject({
    method: "PUT",
    url: "/api/charts/upload?name=owned.lpz",
    headers: { ...auth(harness.userToken), "content-type": "application/octet-stream" },
    payload: chartPackage("alice", "Owned"),
  });
  assert.equal(upload.statusCode, 200, upload.body);
  const chartPath = "/SongPackages/Pending/owned.lpz";

  const renamed = await harness.app.inject({
    method: "PATCH",
    url: "/api/account/me",
    headers: auth(harness.userToken),
    payload: { username: "alice2" },
  });
  assert.equal(renamed.statusCode, 200, renamed.body);

  const squatter = await register(harness.app, "alice", "squatter@example.com");

  const squatterMine = await harness.app.inject({
    method: "GET",
    url: "/api/charts/mine",
    headers: auth(squatter.token),
  });
  assert.equal(squatterMine.statusCode, 200, squatterMine.body);
  assert.deepEqual((squatterMine.json() as { charts: unknown[] }).charts, []);

  const squatterRemove = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(squatter.token),
    payload: { path: chartPath },
  });
  assert.equal(squatterRemove.statusCode, 403);

  const ownerMine = await harness.app.inject({
    method: "GET",
    url: "/api/charts/mine",
    headers: auth(harness.userToken),
  });
  assert.equal(ownerMine.statusCode, 200, ownerMine.body);
  const payload = ownerMine.json() as {
    charts: Array<{ path: string; title: string; creator: string }>;
  };
  assert.deepEqual(
    payload.charts.map((chart) => [chart.path, chart.title, chart.creator]),
    [[chartPath, "Owned", "alice"]],
  );
  assert.ok(harness.registry.findByPath(chartPath));
});

test("chart endpoints require a signed-in account", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  for (const [method, url] of [
    ["GET", "/api/charts/mine"],
    ["PUT", "/api/charts/upload?name=a.lpz"],
    ["POST", "/api/charts/remove"],
  ] as const) {
    const response = await harness.app.inject({ method, url });
    assert.equal(response.statusCode, 401, `${method} ${url}`);
  }
});
