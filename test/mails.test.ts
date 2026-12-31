process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountService } from "../src/accounts.js";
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
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import { VerificationService } from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";
import { FakeStorage } from "./fake-storage.js";
import { installDefaultApiKey } from "./test-api-key.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";

interface HarnessOptions {
  now?: () => Date;
  superAdminEmails?: string[];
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
      superAdminEmails: new Set(options.superAdminEmails ?? []),
      tokenTtlDays: 365,
    },
    cloud: {
      uploadMaxBytes: 1024 * 1024,
    },
    hashCachePath: path.join(tmpdir(), "lpservice-mail-test-cache.json"),
    sha256Concurrency: 1,
    metricsDiskRoot: tmpdir(),
    streamIdleTimeoutMs: 60_000,
    listCacheTtlMs: 10_000,
    authRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
    codeRateLimit: { windowSeconds: 60, maxRequests: 10_000 },
  };

  const storage = new FakeStorage();
  const cache = new HashCache(config.hashCachePath);
  const sha256 = new Sha256Service({
    cache,
    storage,
    concurrency: 1,
  });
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
  installDefaultApiKey(app, API_KEY);

  return {
    app,
    db,
    accounts,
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
  user: { id: string; username: string; role: string };
}

interface MailBody {
  id: string;
  title: string;
  content: string;
  sender: string;
  pinned: boolean;
  audience: "all" | "users";
  recipients: Array<{ id: string; username: string; email: string }>;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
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

async function createMail(
  harness: Harness,
  token: string,
  payload: Record<string, unknown>,
) {
  return harness.app.inject({
    method: "POST",
    url: "/api/admin/mails",
    headers: auth(token),
    payload,
  });
}

async function listMails(harness: Harness, token: string) {
  const response = await harness.app.inject({
    method: "GET",
    url: "/api/mails",
    headers: auth(token),
  });
  assert.equal(response.statusCode, 200, response.body);
  return (response.json() as { mails: Array<MailBody & { read: boolean; readAt: string | null }> })
    .mails;
}

test("admin publishes broadcast mail; clients read and delete their own copy", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const admin = await register(harness, "boss", "boss@example.com");
  assert.equal(admin.user.role, "user");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const alice = await register(harness, "alice", "alice@example.com");
  const bob = await register(harness, "bob", "bob@example.com");
  assert.equal(alice.user.role, "user");

  const normalCreate = await createMail(harness, alice.token, {
    title: "nope",
    sender: "系统",
    content: "nope",
  });
  assert.equal(normalCreate.statusCode, 403);
  assert.equal((normalCreate.json() as { error: string }).error, "forbidden");

  const normalList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/mails",
    headers: auth(alice.token),
  });
  assert.equal(normalList.statusCode, 403);

  const anonymous = await harness.app.inject({ method: "GET", url: "/api/mails" });
  assert.equal(anonymous.statusCode, 401);

  const withApiKey = await harness.app.inject({
    method: "GET",
    url: "/api/mails",
    headers: { "x-api-key": API_KEY },
  });
  assert.equal(withApiKey.statusCode, 401);

  const normal = await createMail(harness, admin.token, {
    title: "普通公告",
    sender: "运营组",
    content: "欢迎回来",
  });
  assert.equal(normal.statusCode, 201, normal.body);

  const pinned = await createMail(harness, admin.token, {
    title: "重要公告",
    sender: "系统",
    content: "停机维护",
    pinned: true,
  });
  assert.equal(pinned.statusCode, 201, pinned.body);

  const created = (pinned.json() as { mail: MailBody }).mail;
  assert.equal(created.audience, "all");
  assert.deepEqual(created.recipients, []);
  assert.equal(created.pinned, true);
  assert.deepEqual(Object.keys(created).sort(), [
    "audience",
    "content",
    "createdAt",
    "createdBy",
    "expiresAt",
    "id",
    "pinned",
    "recipients",
    "sender",
    "title",
    "updatedAt",
  ]);

  const late = await register(harness, "carol", "carol@example.com");
  const aliceMails = await listMails(harness, alice.token);
  assert.deepEqual(
    aliceMails.map((mail) => mail.title),
    ["重要公告", "普通公告"],
  );
  assert.deepEqual(Object.keys(aliceMails[0] as object).sort(), [
    "content",
    "createdAt",
    "expiresAt",
    "id",
    "pinned",
    "read",
    "readAt",
    "sender",
    "title",
    "updatedAt",
  ]);
  assert.equal(aliceMails[0]?.read, false);
  assert.equal(aliceMails[0]?.sender, "系统");
  assert.equal(aliceMails[1]?.sender, "运营组");
  assert.equal(aliceMails[0]?.readAt, null);

  const lateMails = await listMails(harness, late.token);
  assert.equal(lateMails.length, 2);

  const targetId = created.id;
  const read = await harness.app.inject({
    method: "POST",
    url: `/api/mails/${targetId}/read`,
    headers: auth(alice.token),
  });
  assert.equal(read.statusCode, 200, read.body);
  assert.ok((read.json() as { readAt: string }).readAt);

  const readAgain = await harness.app.inject({
    method: "POST",
    url: `/api/mails/${targetId}/read`,
    headers: auth(alice.token),
  });
  assert.equal(readAgain.statusCode, 200);
  assert.equal(
    (readAgain.json() as { readAt: string }).readAt,
    (read.json() as { readAt: string }).readAt,
  );

  const afterRead = await listMails(harness, alice.token);
  assert.equal(afterRead[0]?.read, true);
  const bobMails = await listMails(harness, bob.token);
  assert.equal(bobMails[0]?.read, false);

  const deleted = await harness.app.inject({
    method: "DELETE",
    url: `/api/mails/${targetId}`,
    headers: auth(alice.token),
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal((await listMails(harness, alice.token)).length, 1);
  assert.equal((await listMails(harness, bob.token)).length, 2);

  const deletedAgain = await harness.app.inject({
    method: "DELETE",
    url: `/api/mails/${targetId}`,
    headers: auth(alice.token),
  });
  assert.equal(deletedAgain.statusCode, 200);

  const updated = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/mails/${targetId}`,
    headers: auth(admin.token),
    payload: { title: "重要公告（已更新）", pinned: false },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  const updatedMail = (updated.json() as { mail: MailBody }).mail;
  assert.equal(updatedMail.title, "重要公告（已更新）");
  assert.equal(updatedMail.pinned, false);

  const adminList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/mails",
    headers: auth(admin.token),
  });
  assert.equal(adminList.statusCode, 200);
  assert.equal((adminList.json() as { mails: MailBody[] }).mails.length, 2);

  const removed = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/mails/${targetId}`,
    headers: auth(admin.token),
  });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal((await listMails(harness, bob.token)).length, 1);

  const missingRead = await harness.app.inject({
    method: "POST",
    url: `/api/mails/${targetId}/read`,
    headers: auth(bob.token),
  });
  assert.equal(missingRead.statusCode, 404);
  assert.equal((missingRead.json() as { error: string }).error, "mail_not_found");
});

test("admins manage only their own mails while superadmin manages all", async (t) => {
  const harness = await createHarness({
    superAdminEmails: ["root@example.com"],
  });
  t.after(() => harness.close());

  const boss = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(boss.user.id, { role: "admin" });
  const second = await register(harness, "second", "second@example.com");
  harness.accounts.setRole(second.user.id, { role: "admin" });
  const root = await register(harness, "root", "root@example.com");
  const user = await register(harness, "alice", "alice@example.com");
  assert.equal(root.user.role, "superadmin");

  const bossMail = await createMail(harness, boss.token, {
    title: "boss mail",
    sender: "运营组",
    content: "only boss",
  });
  assert.equal(bossMail.statusCode, 201, bossMail.body);
  const bossMailBody = (bossMail.json() as { mail: MailBody & { createdBy: string | null } })
    .mail;
  assert.equal(bossMailBody.createdBy, boss.user.id);

  const secondMail = await createMail(harness, second.token, {
    title: "second mail",
    sender: "运营组",
    content: "only second",
  });
  assert.equal(secondMail.statusCode, 201, secondMail.body);
  const secondMailId = (secondMail.json() as { mail: MailBody }).mail.id;

  const rootMail = await createMail(harness, root.token, {
    title: "root mail",
    sender: "系统",
    content: "root",
  });
  assert.equal(rootMail.statusCode, 201, rootMail.body);

  async function adminTitles(token: string): Promise<string[]> {
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/admin/mails",
      headers: auth(token),
    });
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as { mails: MailBody[] })
      .mails.map((mail) => mail.title)
      .sort();
  }

  assert.deepEqual(await adminTitles(boss.token), ["boss mail"]);
  assert.deepEqual(await adminTitles(second.token), ["second mail"]);
  assert.deepEqual(await adminTitles(root.token), [
    "boss mail",
    "root mail",
    "second mail",
  ]);

  const foreignUpdate = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/mails/${bossMailBody.id}`,
    headers: auth(second.token),
    payload: { title: "hijacked" },
  });
  assert.equal(foreignUpdate.statusCode, 403);
  assert.equal((foreignUpdate.json() as { error: string }).error, "forbidden");

  const foreignDelete = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/mails/${bossMailBody.id}`,
    headers: auth(second.token),
  });
  assert.equal(foreignDelete.statusCode, 403);

  const rootUpdate = await harness.app.inject({
    method: "PATCH",
    url: `/api/admin/mails/${bossMailBody.id}`,
    headers: auth(root.token),
    payload: { title: "managed by root" },
  });
  assert.equal(rootUpdate.statusCode, 200, rootUpdate.body);

  const rootDelete = await harness.app.inject({
    method: "DELETE",
    url: `/api/admin/mails/${secondMailId}`,
    headers: auth(root.token),
  });
  assert.equal(rootDelete.statusCode, 200, rootDelete.body);

  const timestamp = new Date(Date.now() + 86_400_000).toISOString();
  harness.db
    .prepare(
      `INSERT INTO mails
         (id, title, content, sender, pinned, audience, created_by, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, 0, 'all', NULL, ?, ?, ?)`,
    )
    .run("legacy-mail", "legacy mail", "legacy", "system", timestamp, timestamp, timestamp);

  assert.deepEqual(await adminTitles(boss.token), ["managed by root"]);
  const rootTitles = await adminTitles(root.token);
  assert.ok(rootTitles.includes("legacy mail"));

  const legacyByAdmin = await harness.app.inject({
    method: "PATCH",
    url: "/api/admin/mails/legacy-mail",
    headers: auth(boss.token),
    payload: { title: "nope" },
  });
  assert.equal(legacyByAdmin.statusCode, 403);

  const legacyByRoot = await harness.app.inject({
    method: "PATCH",
    url: "/api/admin/mails/legacy-mail",
    headers: auth(root.token),
    payload: { title: "legacy managed" },
  });
  assert.equal(legacyByRoot.statusCode, 200, legacyByRoot.body);

  const promoted = await harness.app.inject({
    method: "PATCH",
    url: `/api/superadmin/users/${user.user.id}/role`,
    headers: auth(root.token),
    payload: { role: "reviewer" },
  });
  assert.equal(promoted.statusCode, 200, promoted.body);
  const reviewerMails = await harness.app.inject({
    method: "GET",
    url: "/api/admin/mails",
    headers: auth(user.token),
  });
  assert.equal(reviewerMails.statusCode, 403);
});

test("targeted mail is only visible to the configured recipients", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const alice = await register(harness, "alice", "alice@example.com");
  const bob = await register(harness, "bob", "bob@example.com");
  const carol = await register(harness, "carol", "carol@example.com");

  const missingRecipients = await createMail(harness, admin.token, {
    title: "targeted",
    sender: "系统",
    content: "hi",
    audience: "users",
  });
  assert.equal(missingRecipients.statusCode, 400);
  assert.equal((missingRecipients.json() as { error: string }).error, "invalid_input");

  const unknown = await createMail(harness, admin.token, {
    title: "targeted",
    sender: "系统",
    content: "hi",
    audience: "users",
    recipients: ["nobody"],
  });
  assert.equal(unknown.statusCode, 400);
  assert.equal((unknown.json() as { error: string }).error, "unknown_recipient");
  assert.equal((unknown.json() as { recipient: string }).recipient, "nobody");

  const created = await createMail(harness, admin.token, {
    title: "inner test",
    sender: "系统",
    content: "only for some",
    audience: "users",
    recipients: ["alice", "BOB@example.com", "alice@example.com"],
  });
  assert.equal(created.statusCode, 201, created.body);
  const mail = (created.json() as { mail: MailBody }).mail;
  assert.equal(mail.audience, "users");
  assert.deepEqual(
    mail.recipients.map((recipient) => recipient.username),
    ["alice", "bob"],
  );

  assert.equal((await listMails(harness, alice.token)).length, 1);
  assert.equal((await listMails(harness, bob.token)).length, 1);
  assert.equal((await listMails(harness, carol.token)).length, 0);

  const forbidden = await harness.app.inject({
    method: "POST",
    url: `/api/mails/${mail.id}/read`,
    headers: auth(carol.token),
  });
  assert.equal(forbidden.statusCode, 404);

  const forbiddenDelete = await harness.app.inject({
    method: "DELETE",
    url: `/api/mails/${mail.id}`,
    headers: auth(carol.token),
  });
  assert.equal(forbiddenDelete.statusCode, 404);
});

test("recipient identifiers are NFKC-normalized and admin list batches recipients", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  await register(harness, "alice", "alice@example.com");

  const created = await createMail(harness, admin.token, {
    title: "nfkc",
    sender: "系统",
    content: "hi",
    audience: "users",
    recipients: ["ＡＬＩＣＥ"],
  });
  assert.equal(created.statusCode, 201, created.body);
  const mail = (created.json() as { mail: MailBody }).mail;
  assert.deepEqual(
    mail.recipients.map((recipient) => recipient.username),
    ["alice"],
  );

  const adminList = await harness.app.inject({
    method: "GET",
    url: "/api/admin/mails",
    headers: auth(admin.token),
  });
  assert.equal(adminList.statusCode, 200);
  const listed = (adminList.json() as { mails: MailBody[] }).mails;
  assert.deepEqual(
    listed.map((item) => item.recipients.map((recipient) => recipient.username)),
    [["alice"]],
  );
});

test("user mail listing supports opt-in pagination", async (t) => {
  let current = new Date("2026-03-01T00:00:00.000Z");
  const harness = await createHarness({ now: () => current });
  t.after(() => harness.close());

  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const alice = await register(harness, "alice", "alice@example.com");

  for (const [title, pinned] of [
    ["m1", false],
    ["m2", false],
    ["m3", true],
    ["m4", false],
  ] as const) {
    const response = await createMail(harness, admin.token, {
      title,
      sender: "系统",
      content: title,
      pinned,
    });
    assert.equal(response.statusCode, 201, response.body);
    current = new Date(current.getTime() + 1000);
  }

  const defaultResponse = await harness.app.inject({
    method: "GET",
    url: "/api/mails",
    headers: auth(alice.token),
  });
  assert.equal(defaultResponse.statusCode, 200, defaultResponse.body);
  const defaultBody = defaultResponse.json() as { mails: MailBody[]; total: number };
  assert.deepEqual(
    defaultBody.mails.map((mail) => mail.title),
    ["m3", "m4", "m2", "m1"],
  );
  assert.equal(defaultBody.total, 4);

  const firstPage = await harness.app.inject({
    method: "GET",
    url: "/api/mails?page=1&perPage=2",
    headers: auth(alice.token),
  });
  assert.equal(firstPage.statusCode, 200, firstPage.body);
  const firstBody = firstPage.json() as {
    mails: MailBody[];
    total: number;
    page: number;
    perPage: number;
  };
  assert.deepEqual(
    firstBody.mails.map((mail) => mail.title),
    ["m3", "m4"],
  );
  assert.equal(firstBody.total, 4);
  assert.equal(firstBody.page, 1);
  assert.equal(firstBody.perPage, 2);

  const secondPage = await harness.app.inject({
    method: "GET",
    url: "/api/mails?page=2&perPage=2",
    headers: auth(alice.token),
  });
  assert.equal(secondPage.statusCode, 200, secondPage.body);
  const secondBody = secondPage.json() as { mails: MailBody[]; total: number };
  assert.deepEqual(
    secondBody.mails.map((mail) => mail.title),
    ["m2", "m1"],
  );
  assert.equal(secondBody.total, 4);

  for (const url of [
    "/api/mails?page=0",
    "/api/mails?page=abc",
    "/api/mails?perPage=0",
    "/api/mails?perPage=201",
    "/api/mails?perPage=1.5",
  ]) {
    const invalid = await harness.app.inject({
      method: "GET",
      url,
      headers: auth(alice.token),
    });
    assert.equal(invalid.statusCode, 400, url);
    const body = invalid.json() as { statusCode: number; error: string; message: string };
    assert.equal(body.statusCode, 400, url);
    assert.equal(body.error, "Bad Request", url);
    assert.equal(typeof body.message, "string", url);
  }
});

test("mail expires after 30 days and is deleted from the cloud", async (t) => {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const harness = await createHarness({ now: () => current });
  t.after(() => harness.close());

  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const alice = await register(harness, "alice", "alice@example.com");

  const defaultTtl = await createMail(harness, admin.token, {
    title: "default retention",
    sender: "系统",
    content: "30 days",
  });
  assert.equal(defaultTtl.statusCode, 201, defaultTtl.body);
  const defaultMail = (defaultTtl.json() as { mail: MailBody }).mail;
  assert.equal(
    defaultMail.expiresAt,
    new Date("2026-01-31T00:00:00.000Z").toISOString(),
  );

  const shortTtl = await createMail(harness, admin.token, {
    title: "one day",
    sender: "系统",
    content: "shorter",
    ttlDays: 1,
  });
  assert.equal(shortTtl.statusCode, 201, shortTtl.body);

  assert.equal((await listMails(harness, alice.token)).length, 2);

  current = new Date("2026-01-02T01:00:00.000Z");
  const remaining = await listMails(harness, alice.token);
  assert.deepEqual(
    remaining.map((mail) => mail.title),
    ["default retention"],
  );

  const adminAfterDay = await harness.app.inject({
    method: "GET",
    url: "/api/admin/mails",
    headers: auth(admin.token),
  });
  assert.equal((adminAfterDay.json() as { mails: MailBody[] }).mails.length, 1);

  current = new Date("2026-01-31T00:00:00.000Z");
  assert.equal((await listMails(harness, alice.token)).length, 0);

  const remainingRows = harness.db
    .prepare("SELECT COUNT(*) AS count FROM mails")
    .get() as unknown as { count: number };
  assert.equal(remainingRows.count, 0);

  const invalidTtl = await createMail(harness, admin.token, {
    title: "too long",
    sender: "系统",
    content: "nope",
    ttlDays: 31,
  });
  assert.equal(invalidTtl.statusCode, 400);
  assert.equal((invalidTtl.json() as { error: string }).error, "invalid_input");
});

test("mail payloads are validated and missing records return 404", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const admin = await register(harness, "boss", "boss@example.com");
  harness.accounts.setRole(admin.user.id, { role: "admin" });
  const alice = await register(harness, "alice", "alice@example.com");

  const missingTitle = await createMail(harness, admin.token, {
    sender: "系统",
    content: "hi",
  });
  assert.equal(missingTitle.statusCode, 400);
  const missingTitleBody = missingTitle.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(missingTitleBody.statusCode, 400);
  assert.equal(missingTitleBody.error, "Bad Request");
  assert.match(missingTitleBody.message, /title/);

  const missingSender = await createMail(harness, admin.token, {
    title: "hi",
    content: "hi",
  });
  assert.equal(missingSender.statusCode, 400);

  const missingContent = await createMail(harness, admin.token, {
    title: "hi",
    sender: "系统",
  });
  assert.equal(missingContent.statusCode, 400);

  const invalidPinned = await createMail(harness, admin.token, {
    title: "hi",
    sender: "系统",
    content: "hi",
    pinned: "yes",
  });
  assert.equal(invalidPinned.statusCode, 400);
  const invalidPinnedBody = invalidPinned.json() as {
    statusCode: number;
    error: string;
    message: string;
  };
  assert.equal(invalidPinnedBody.statusCode, 400);
  assert.equal(invalidPinnedBody.error, "Bad Request");
  assert.match(invalidPinnedBody.message, /pinned/);

  const hugeContent = await createMail(harness, admin.token, {
    title: "hi",
    sender: "系统",
    content: "x".repeat(64 * 1024 + 1),
  });
  assert.equal(hugeContent.statusCode, 400);

  const emptyUpdate = await harness.app.inject({
    method: "PATCH",
    url: "/api/admin/mails/does-not-exist",
    headers: auth(admin.token),
    payload: {},
  });
  assert.equal(emptyUpdate.statusCode, 400);

  const missingUpdate = await harness.app.inject({
    method: "PATCH",
    url: "/api/admin/mails/does-not-exist",
    headers: auth(admin.token),
    payload: { title: "x" },
  });
  assert.equal(missingUpdate.statusCode, 404);

  const missingAdminDelete = await harness.app.inject({
    method: "DELETE",
    url: "/api/admin/mails/does-not-exist",
    headers: auth(admin.token),
  });
  assert.equal(missingAdminDelete.statusCode, 404);

  const missingRead = await harness.app.inject({
    method: "POST",
    url: "/api/mails/does-not-exist/read",
    headers: auth(alice.token),
  });
  assert.equal(missingRead.statusCode, 404);

  const missingDelete = await harness.app.inject({
    method: "DELETE",
    url: "/api/mails/does-not-exist",
    headers: auth(alice.token),
  });
  assert.equal(missingDelete.statusCode, 404);
});
