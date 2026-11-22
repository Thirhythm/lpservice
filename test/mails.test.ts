process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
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
  now?: () => Date;
}

async function createHarness(options: HarnessOptions = {}) {
  const db = openDatabase(":memory:");
  const config: Config = {
    port: 3000,
    host: "127.0.0.1",
    apiKey: API_KEY,
    openlist: {
      baseUrl: "http://127.0.0.1:5244",
      basePath: "/",
      localRoot: tmpdir(),
      timeoutMs: 5000,
    },
    accounts: {
      dbPath: ":memory:",
      adminEmails: new Set(["boss@example.com"]),
      tokenTtlDays: 365,
    },
    hashCachePath: path.join(tmpdir(), "lpserver-mail-test-cache.json"),
    sha256Concurrency: 1,
  };

  const cache = new HashCache(config.hashCachePath);
  const sha256 = new Sha256Service({
    cache,
    localRoot: config.openlist.localRoot,
    basePath: "/",
    concurrency: 1,
  });
  const accounts = new AccountService({
    db,
    adminEmails: config.accounts.adminEmails,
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
    db,
    async close() {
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
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/account/register",
    payload: { username, email, password: PASSWORD },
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
  const alice = await register(harness, "alice", "alice@example.com");
  const bob = await register(harness, "bob", "bob@example.com");
  assert.equal(admin.user.role, "admin");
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

  const late = await register(harness, "carol", "carol@example.com");
  const aliceMails = await listMails(harness, alice.token);
  assert.deepEqual(
    aliceMails.map((mail) => mail.title),
    ["重要公告", "普通公告"],
  );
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

test("targeted mail is only visible to the configured recipients", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const admin = await register(harness, "boss", "boss@example.com");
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

test("mail expires after 30 days and is deleted from the cloud", async (t) => {
  let current = new Date("2026-01-01T00:00:00.000Z");
  const harness = await createHarness({ now: () => current });
  t.after(() => harness.close());

  const admin = await register(harness, "boss", "boss@example.com");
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
  const alice = await register(harness, "alice", "alice@example.com");

  const missingTitle = await createMail(harness, admin.token, {
    sender: "系统",
    content: "hi",
  });
  assert.equal(missingTitle.statusCode, 400);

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
