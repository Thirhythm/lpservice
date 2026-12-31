import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AccountService } from "./accounts.js";
import { hasRoleAtLeast } from "./roles.js";
import type { ServiceStateStore } from "./service-state.js";

const PUBLIC_ACCOUNT_PATHS = new Set([
  "/api/account/login",
  "/api/account/register",
  "/api/account/register/code",
  "/api/account/password-reset",
  "/api/account/password-reset/code",
]);
const STRICT_API_KEY_PATHS = new Set(["/api/download", "/api/sha256"]);
// Any signed-in account may manage its own profile without the shared API key;
// every other endpoint still relies on the key or a manager session.
const SESSION_ACCOUNT_PATHS = new Set([
  "/api/account/me",
  "/api/account/password",
  "/api/account/logout",
  "/api/account/config",
  "/api/account/email-change/code",
]);
// Ordinary users manage their own charts from the dashboard without the shared
// API key; every chart operation is scoped to request.account.username.
const CHART_SESSION_PATHS = new Set([
  "/api/charts/mine",
  "/api/charts/upload",
  "/api/charts/remove",
]);

export function createApiKeyGuard(apiKey: string, serviceState: ServiceStateStore) {
  const expected = Buffer.from(apiKey, "utf8");

  return async function apiKeyGuard(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    if (serviceState.isMaintenance()) {
      await reply
        .code(503)
        .header("Cache-Control", "no-store")
        .send({ error: "service_maintenance", message: "service is under maintenance" });
      return;
    }

    const candidate = readApiKey(request);
    if (!candidate || !safeEqual(candidate, expected)) {
      await sendUnauthorized(reply);
    }
  };
}

// Every API request needs the shared key. The dashboard logs in through
// /api/account/login (which cannot carry the key) and then acts as a manager,
// so verified reviewer/admin/superadmin sessions are allowed without it.
export function createGlobalApiKeyGuard(apiKey: string, accounts: AccountService) {
  const expected = Buffer.from(apiKey, "utf8");

  return async function globalApiKeyGuard(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const pathname = request.url.split("?", 1)[0] ?? "";
    if (!pathname.startsWith("/api/")) return;
    if (PUBLIC_ACCOUNT_PATHS.has(pathname) || STRICT_API_KEY_PATHS.has(pathname)) return;

    const candidate = readApiKey(request);
    if (candidate && safeEqual(candidate, expected)) return;

    const token = parseBearerToken(request.headers.authorization);
    const user = token ? accounts.authenticate(token) : undefined;
    if (
      user &&
      (hasRoleAtLeast(user.role, "reviewer") ||
        SESSION_ACCOUNT_PATHS.has(pathname) ||
        CHART_SESSION_PATHS.has(pathname))
    ) {
      return;
    }

    await sendUnauthorized(reply);
  };
}

function readApiKey(request: FastifyRequest): string | undefined {
  const header = request.headers["x-api-key"];
  let candidate: string | undefined;
  if (typeof header === "string") candidate = header;
  else if (Array.isArray(header)) candidate = header[0];
  return candidate || parseBearerToken(request.headers.authorization);
}

async function sendUnauthorized(reply: FastifyReply): Promise<void> {
  await reply
    .code(401)
    .header("WWW-Authenticate", 'Bearer realm="lpservice"')
    .send({ error: "unauthorized", message: "missing or invalid API key" });
}

export function parseBearerToken(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim();
}

function safeEqual(candidate: string, expected: Buffer): boolean {
  const actual = Buffer.from(candidate, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
