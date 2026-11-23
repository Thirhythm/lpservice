process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { AccountService } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { ChartService } from "../src/charts.js";
import { CloudService } from "../src/cloud.js";
import type { Config } from "../src/config.js";
import { openDatabase } from "../src/database.js";
import { HashCache } from "../src/hash.js";
import { MailService } from "../src/mails.js";
import {
  OpenListError,
  type OpenListCloudApi,
  type OpenListDirectoryEntry,
  type OpenListDirectoryListing,
  type OpenListFileInfo,
  type OpenListFileObject,
  type OpenListSearchResult,
  type OpenListTaskInfo,
  type OpenListUploadOptions,
} from "../src/openlist.js";
import { resolveLocalPath } from "../src/paths.js";
import { ServiceStateStore } from "../src/service-state.js";
import { Sha256Service } from "../src/sha256.js";
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import { VerificationService } from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";
const BASE_PATH = "/data";

class FakeChartOpenList implements OpenListCloudApi {
  dirs = new Map<string, OpenListFileObject[]>();
  uploads: Array<{ path: string; body: string; options: OpenListUploadOptions }> = [];
  removals: Array<{ dir: string; names: string[] }> = [];
  calls: string[] = [];

  async listFiles(openlistPath: string): Promise<OpenListFileObject[]> {
    const files = this.dirs.get(openlistPath);
    if (!files) throw new OpenListError(`not found: ${openlistPath}`, 404);
    return files;
  }

  async getSiteUrl(): Promise<string> {
    return "https://pan.example.com";
  }

  async listDirectory(openlistPath: string): Promise<OpenListDirectoryListing> {
    const content = this.dirs.get(openlistPath) ?? [];
    return { content, total: content.length, write: true };
  }

  async getInfo(): Promise<OpenListFileInfo> {
    throw new OpenListError("not implemented", 404);
  }

  async getDirectories(): Promise<OpenListDirectoryEntry[]> {
    return [];
  }

  async search(): Promise<OpenListSearchResult> {
    return { content: [], total: 0 };
  }

  async makeDirectory(openlistPath: string): Promise<void> {
    this.calls.push(`mkdir:${openlistPath}`);
    this.dirs.set(openlistPath, []);
  }

  async rename(): Promise<void> {
    throw new Error("not implemented");
  }

  async move(): Promise<void> {
    throw new Error("not implemented");
  }

  async copy(): Promise<void> {
    throw new Error("not implemented");
  }

  async remove(dir: string, names: string[]): Promise<void> {
    this.removals.push({ dir, names });
  }

  async upload(
    openlistPath: string,
    source: Readable,
    options: OpenListUploadOptions,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of source) chunks.push(Buffer.from(chunk as Buffer));
    this.uploads.push({ path: openlistPath, body: Buffer.concat(chunks).toString("utf8"), options });
  }

  async waitForTask(): Promise<OpenListTaskInfo> {
    throw new Error("not implemented");
  }
}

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
  openlist: FakeChartOpenList;
  accounts: AccountService;
  localRoot: string;
  userToken: string;
  close(): Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const directory = await mkdtemp(path.join(tmpdir(), "lpserver-charts-"));
  const localRoot = path.join(directory, "openlist");
  const cachePath = path.join(directory, "data", "hash-cache.json");
  await mkdir(localRoot, { recursive: true });

  const config: Config = {
    port: 3000,
    host: "127.0.0.1",
    apiKey: API_KEY,
    openlist: {
      baseUrl: "http://127.0.0.1:5244",
      basePath: BASE_PATH,
      localRoot,
      timeoutMs: 5000,
    },
    accounts: {
      dbPath: path.join(directory, "data", "accounts.db"),
      adminEmails: new Set<string>(),
      superAdminEmails: new Set<string>(),
      tokenTtlDays: 30,
    },
    cloud: {
      uploadMaxBytes: 1024 * 1024,
      taskTimeoutMs: 1000,
    },
    hashCachePath: cachePath,
    sha256Concurrency: 1,
  };

  const cache = new HashCache(cachePath);
  await cache.load();
  const sha256 = new Sha256Service({
    cache,
    localRoot,
    basePath: BASE_PATH,
    concurrency: 1,
  });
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
  const openlist = new FakeChartOpenList();
  const cloud = new CloudService({
    openlist,
    basePath: BASE_PATH,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
    taskTimeoutMs: config.cloud.taskTimeoutMs,
  });
  const charts = new ChartService({
    openlist,
    localRoot,
    basePath: BASE_PATH,
    uploadMaxBytes: config.cloud.uploadMaxBytes,
    taskTimeoutMs: config.cloud.taskTimeoutMs,
  });
  const serviceState = new ServiceStateStore({ db });
  const app = await buildApp({
    config,
    openlist,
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
    openlist,
    accounts,
    localRoot,
    userToken: user.token,
    async close() {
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

async function placeChart(
  harness: Harness,
  openlistPath: string,
  content: Buffer,
  file: Partial<OpenListFileObject> = {},
): Promise<void> {
  const target = resolveLocalPath(harness.localRoot, BASE_PATH, openlistPath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);

  const directory = openlistPath.slice(0, openlistPath.lastIndexOf("/"));
  const name = openlistPath.slice(openlistPath.lastIndexOf("/") + 1);
  const files = harness.openlist.dirs.get(directory) ?? [];
  harness.openlist.dirs.set(directory, [
    ...files,
    { name, size: content.length, is_dir: false, ...file },
  ]);
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

test("lists only charts whose Creator matches the signed-in user", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  await placeChart(harness, "/data/SongPackages/Pending/a.lpz", chartPackage("alice", "Song A", true), {
    modified: "2026-03-01T00:00:00Z",
  });
  await placeChart(harness, "/data/SongPackages/Pending/other.lpz", chartPackage("bob", "Other"), {
    modified: "2026-03-02T00:00:00Z",
  });
  await placeChart(harness, "/data/SongPackages/Pending/broken.lpz", Buffer.from("not a zip"), {
    modified: "2026-03-03T00:00:00Z",
  });
  await placeChart(harness, "/data/SongPackages/Sympathy/b.lpz", chartPackage(" ALICE ", "Song B"), {
    modified: "2026-02-01T00:00:00Z",
  });
  await placeChart(harness, "/data/SongPackages/Album/2026/c.lpz", chartPackage("alice", "Song C"), {
    modified: "2026-04-01T00:00:00Z",
  });
  harness.openlist.dirs.set("/data/SongPackages/Album", [
    { name: "2026", size: 0, is_dir: true },
  ]);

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
  assert.equal(payload.skipped, 1);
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
});

test("upload validates chart.lp, Creator, and renames name conflicts", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());
  await placeChart(harness, "/data/SongPackages/Pending/a.lpz", chartPackage("alice", "Song A"));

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
  assert.equal(harness.openlist.uploads.length, 1);
  assert.equal(harness.openlist.uploads[0]?.path, "/data/SongPackages/Pending/a (1).lpz");

  const mismatch = await upload("b.lpz", chartPackage("bob", "Song B"));
  assert.equal(mismatch.statusCode, 403);
  assert.equal((mismatch.json() as { error: string }).error, "creator_mismatch");
  assert.equal(harness.openlist.uploads.length, 1);

  const invalid = await upload("c.lpz", Buffer.from("not a zip"));
  assert.equal(invalid.statusCode, 400);
  assert.equal((invalid.json() as { error: string }).error, "invalid_chart_package");

  const wrongExtension = await upload("d.zip", chartPackage("alice", "Song D"));
  assert.equal(wrongExtension.statusCode, 400);
  assert.equal((wrongExtension.json() as { error: string }).error, "invalid_name");
});

test("upload creates Pending when the directory is missing", async (t) => {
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
  assert.ok(harness.openlist.calls.includes("mkdir:/data/SongPackages/Pending"));
});

test("remove deletes only charts owned by the signed-in user", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  await placeChart(harness, "/data/SongPackages/Pending/mine.lpz", chartPackage("alice", "Mine"));
  await placeChart(harness, "/data/SongPackages/Sympathy/theirs.lpz", chartPackage("bob", "Theirs"));

  const removed = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/SongPackages/Pending/mine.lpz" },
  });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(harness.openlist.removals, [
    { dir: "/data/SongPackages/Pending", names: ["mine.lpz"] },
  ]);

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

  const missing = await harness.app.inject({
    method: "POST",
    url: "/api/charts/remove",
    headers: auth(harness.userToken),
    payload: { path: "/SongPackages/Album/gone.lpz" },
  });
  assert.equal(missing.statusCode, 404);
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
  assert.equal(harness.openlist.uploads[0]?.path, "/data/SongPackages/Pending/rev.lpz");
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
