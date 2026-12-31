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
import { ALLOWED_EMAIL_DOMAINS } from "../src/validation.js";
import { VerificationService } from "../src/verification.js";
import { fakeMail } from "./fake-mail.js";
import { FakeStorage } from "./fake-storage.js";

const API_KEY = "test-key-0123456789abcdef0123456789abcdef";
const PASSWORD = "password123";
const SESSION_TTL_SECONDS = 30 * 86_400;

interface SessionBody {
  token: string;
  expiresAt: string;
  user: AccountUser;
}

async function createHarness() {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-cookie-"));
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
      superAdminEmails: new Set<string>(),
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

  return {
    app,
    async close() {
      await jobs.whenIdle();
      await app.close();
      db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function setCookies(headers: Record<string, unknown>): string[] {
  const raw = headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw.map(String) : [String(raw)];
}

function findCookie(cookies: string[], name: string): string | undefined {
  return cookies.find((cookie) => cookie.startsWith(`${name}=`));
}

function cookieValue(cookie: string): string {
  const pair = cookie.split(";", 1)[0] ?? "";
  const raw = pair.slice(pair.indexOf("=") + 1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function registerUser(
  app: Awaited<ReturnType<typeof createHarness>>["app"],
  username: string,
  email: string,
) {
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
  return {
    session: response.json() as SessionBody,
    cookies: setCookies(response.headers),
  };
}

test("login and register set HttpOnly session and CSRF cookies", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const registered = await registerUser(harness.app, "user1", "user1@example.com");
  assert.ok(registered.session.token);
  assert.ok(registered.session.expiresAt);
  assert.equal(registered.session.user.email, "user1@example.com");

  const registerSession = findCookie(registered.cookies, "lpservice_session");
  const registerCsrf = findCookie(registered.cookies, "lpservice_csrf");
  assert.ok(registerSession, "register must set session cookie");
  assert.ok(registerCsrf, "register must set csrf cookie");

  const login = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    payload: { email: "user1@example.com", password: PASSWORD },
  });
  assert.equal(login.statusCode, 200, login.body);
  assert.ok((login.json() as SessionBody).token, "JSON token stays for API clients");

  const cookies = setCookies(login.headers);
  const sessionCookie = findCookie(cookies, "lpservice_session");
  const csrfCookie = findCookie(cookies, "lpservice_csrf");
  assert.ok(sessionCookie);
  assert.ok(csrfCookie);
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Strict/);
  assert.match(sessionCookie, /Path=\//);
  assert.match(sessionCookie, new RegExp(`Max-Age=${SESSION_TTL_SECONDS}`));
  assert.match(csrfCookie, /SameSite=Strict/);
  assert.match(csrfCookie, /Path=\//);
  assert.match(csrfCookie, new RegExp(`Max-Age=${SESSION_TTL_SECONDS}`));
  assert.doesNotMatch(csrfCookie, /HttpOnly/);
  assert.doesNotMatch(sessionCookie, /Secure/);
  assert.match(cookieValue(sessionCookie), /^[A-Za-z0-9_-]+$/);
  assert.match(cookieValue(csrfCookie), /^[A-Za-z0-9_-]+$/);

  const secureLogin = await harness.app.inject({
    method: "POST",
    url: "/api/account/login",
    remoteAddress: "127.0.0.1",
    headers: { "x-forwarded-proto": "https" },
    payload: { email: "user1@example.com", password: PASSWORD },
  });
  assert.equal(secureLogin.statusCode, 200, secureLogin.body);
  const secureCookies = setCookies(secureLogin.headers);
  assert.match(findCookie(secureCookies, "lpservice_session") ?? "", /Secure/);
  assert.match(findCookie(secureCookies, "lpservice_csrf") ?? "", /Secure/);
});

test("session cookie authenticates GET routes and keeps API key policy", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const { session, cookies } = await registerUser(harness.app, "user1", "user1@example.com");
  const sessionCookie = findCookie(cookies, "lpservice_session");
  assert.ok(sessionCookie);
  const cookie = `lpservice_session=${cookieValue(sessionCookie)}`;

  const me = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { cookie },
  });
  assert.equal(me.statusCode, 200, me.body);
  assert.equal(me.json<{ user: AccountUser }>().user.id, session.user.id);

  const charts = await harness.app.inject({
    method: "GET",
    url: "/api/charts/mine",
    headers: { cookie },
  });
  assert.equal(charts.statusCode, 200, charts.body);

  const mails = await harness.app.inject({
    method: "GET",
    url: "/api/mails",
    headers: { cookie },
  });
  assert.equal(mails.statusCode, 401);
  assert.equal(mails.json<{ error: string }>().error, "unauthorized");
});

test("cookie-authenticated unsafe requests require matching CSRF token", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const { cookies } = await registerUser(harness.app, "user1", "user1@example.com");
  const sessionCookie = findCookie(cookies, "lpservice_session");
  const csrfCookie = findCookie(cookies, "lpservice_csrf");
  assert.ok(sessionCookie);
  assert.ok(csrfCookie);
  const cookie = `lpservice_session=${cookieValue(sessionCookie)}; lpservice_csrf=${cookieValue(csrfCookie)}`;

  const missing = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: { cookie },
    payload: { version: 0, config: { theme: "dark" } },
  });
  assert.equal(missing.statusCode, 403, missing.body);
  assert.equal(missing.headers["cache-control"], "no-store");
  assert.equal(missing.json<{ error: string }>().error, "csrf_invalid");

  const wrong = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: { cookie, "x-csrf-token": "not-the-token" },
    payload: { version: 0, config: { theme: "dark" } },
  });
  assert.equal(wrong.statusCode, 403, wrong.body);
  assert.equal(wrong.json<{ error: string }>().error, "csrf_invalid");

  const logoutWithoutCsrf = await harness.app.inject({
    method: "POST",
    url: "/api/account/logout",
    headers: { cookie },
  });
  assert.equal(logoutWithoutCsrf.statusCode, 403, logoutWithoutCsrf.body);
  assert.equal(logoutWithoutCsrf.json<{ error: string }>().error, "csrf_invalid");

  const accepted = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: { cookie, "x-csrf-token": cookieValue(csrfCookie) },
    payload: { version: 0, config: { theme: "dark" } },
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json<{ version: number }>().version, 1);
  assert.deepEqual(accepted.json<{ config: unknown }>().config, { theme: "dark" });
});

test("Bearer authentication takes precedence and skips CSRF checks", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const { session, cookies } = await registerUser(harness.app, "user1", "user1@example.com");
  const sessionCookie = findCookie(cookies, "lpservice_session");
  assert.ok(sessionCookie);

  const bearerOnly = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: { authorization: `Bearer ${session.token}` },
    payload: { version: 0, config: { theme: "light" } },
  });
  assert.equal(bearerOnly.statusCode, 200, bearerOnly.body);

  const both = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: {
      authorization: `Bearer ${session.token}`,
      cookie: `lpservice_session=${cookieValue(sessionCookie)}`,
    },
    payload: { version: 1, config: { theme: "dark" } },
  });
  assert.equal(both.statusCode, 200, both.body);
});

test("logout clears cookies and invalidates the session", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const { cookies } = await registerUser(harness.app, "user1", "user1@example.com");
  const sessionCookie = findCookie(cookies, "lpservice_session");
  const csrfCookie = findCookie(cookies, "lpservice_csrf");
  assert.ok(sessionCookie);
  assert.ok(csrfCookie);
  const cookie = `lpservice_session=${cookieValue(sessionCookie)}; lpservice_csrf=${cookieValue(csrfCookie)}`;

  const logout = await harness.app.inject({
    method: "POST",
    url: "/api/account/logout",
    headers: { cookie, "x-csrf-token": cookieValue(csrfCookie) },
  });
  assert.equal(logout.statusCode, 200, logout.body);

  const cleared = setCookies(logout.headers);
  const clearedSession = findCookie(cleared, "lpservice_session");
  const clearedCsrf = findCookie(cleared, "lpservice_csrf");
  assert.ok(clearedSession);
  assert.ok(clearedCsrf);
  assert.match(clearedSession, /Max-Age=0/);
  assert.match(clearedSession, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
  assert.match(clearedSession, /HttpOnly/);
  assert.match(clearedCsrf, /Max-Age=0/);

  const afterLogout = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { cookie: `lpservice_session=${cookieValue(sessionCookie)}` },
  });
  assert.equal(afterLogout.statusCode, 401);

  const bearerLogout = await harness.app.inject({
    method: "POST",
    url: "/api/account/logout",
    headers: { authorization: `Bearer ${(await harness.app.inject({
      method: "POST",
      url: "/api/account/login",
      payload: { email: "user1@example.com", password: PASSWORD },
    })).json<SessionBody>().token}` },
  });
  assert.equal(bearerLogout.statusCode, 200, bearerLogout.body);
});

test("session cookie auth provisions a missing CSRF cookie once", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const { cookies } = await registerUser(harness.app, "user1", "user1@example.com");
  const sessionCookie = findCookie(cookies, "lpservice_session");
  assert.ok(sessionCookie);
  const cookie = `lpservice_session=${cookieValue(sessionCookie)}`;

  const provisioned = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { cookie },
  });
  assert.equal(provisioned.statusCode, 200, provisioned.body);
  const csrfCookie = findCookie(setCookies(provisioned.headers), "lpservice_csrf");
  assert.ok(csrfCookie, "missing CSRF cookie must be provisioned");
  assert.doesNotMatch(csrfCookie, /HttpOnly/);
  assert.match(csrfCookie, /SameSite=Strict/);
  assert.match(csrfCookie, new RegExp(`Max-Age=${SESSION_TTL_SECONDS}`));

  const csrfValue = cookieValue(csrfCookie);
  const withCsrf = `lpservice_session=${cookieValue(sessionCookie)}; lpservice_csrf=${csrfValue}`;
  const repeat = await harness.app.inject({
    method: "GET",
    url: "/api/account/me",
    headers: { cookie: withCsrf },
  });
  assert.equal(repeat.statusCode, 200, repeat.body);
  assert.equal(findCookie(setCookies(repeat.headers), "lpservice_csrf"), undefined);

  const write = await harness.app.inject({
    method: "PUT",
    url: "/api/account/config",
    headers: { cookie: withCsrf, "x-csrf-token": csrfValue },
    payload: { version: 0, config: { ok: true } },
  });
  assert.equal(write.statusCode, 200, write.body);
});
