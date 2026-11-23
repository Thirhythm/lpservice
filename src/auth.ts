import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AccountService } from "./accounts.js";
import { hasRoleAtLeast } from "./roles.js";
import type { ServiceStateStore } from "./service-state.js";

const LOGIN_PATH = "/api/account/login";
const STRICT_API_KEY_PATHS = new Set(["/api/download", "/api/sha256"]);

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
    if (pathname === LOGIN_PATH || STRICT_API_KEY_PATHS.has(pathname)) return;

    const candidate = readApiKey(request);
    if (candidate && safeEqual(candidate, expected)) return;

    const token = parseBearerToken(request.headers.authorization);
    const user = token ? accounts.authenticate(token) : undefined;
    if (user && hasRoleAtLeast(user.role, "reviewer")) return;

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
    .header("WWW-Authenticate", 'Bearer realm="lpserver"')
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
