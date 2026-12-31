import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AccountService } from "./accounts.js";
import {
  appendSetCookie,
  csrfCookie,
  newCsrfToken,
  parseCookies,
  SESSION_COOKIE,
  CSRF_COOKIE,
} from "./cookies.js";
import { hasRoleAtLeast, type AccountRole } from "./roles.js";
import type { ServiceStateStore } from "./service-state.js";

export type RouteAccess =
  | { kind: "public" }
  | { kind: "apiKey" }
  | { kind: "session"; minRole?: AccountRole; allowUserWithoutKey?: boolean };

declare module "fastify" {
  interface FastifyContextConfig {
    access?: RouteAccess;
  }
}

export const PUBLIC_ACCESS: RouteAccess = { kind: "public" };
export const API_KEY_ACCESS: RouteAccess = { kind: "apiKey" };

export function sessionAccess(
  options: { minRole?: AccountRole; allowUserWithoutKey?: boolean } = {},
): RouteAccess {
  return { kind: "session", ...options };
}

export function createAccessHook(
  apiKey: string,
  accounts: AccountService,
  serviceState: ServiceStateStore,
  tokenTtlSeconds: number,
) {
  const expected = Buffer.from(apiKey, "utf8");

  return async function accessHook(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const pathname = request.url.split("?", 1)[0] ?? "";
    if (!pathname.startsWith("/api/")) return;

    const access = request.routeOptions.config?.access;
    if (!access) {
      // Fail closed: an API route without a declared policy is never reachable.
      await sendUnauthorized(reply, "missing or invalid API key");
      return;
    }

    switch (access.kind) {
      case "public":
        return;
      case "apiKey":
        if (serviceState.isMaintenance()) {
          await sendMaintenance(reply);
          return;
        }
        if (!matchesApiKey(request, expected)) {
          await sendUnauthorized(reply, "missing or invalid API key");
        }
        return;
      case "session": {
        const cookies = parseCookies(request.headers.cookie);
        const bearer = parseBearerToken(request.headers.authorization);
        const cookieToken = cookies[SESSION_COOKIE];
        const token = bearer ?? cookieToken;
        const fromCookie = !bearer && cookieToken !== undefined;
        const user = token ? accounts.authenticate(token) : undefined;
        if (!token || !user) {
          await sendUnauthorized(reply, "missing or invalid account token");
          return;
        }
        request.account = user;
        request.accountToken = token;

        if (fromCookie) {
          const csrfValue = cookies[CSRF_COOKIE];
          if (isUnsafeMethod(request.method)) {
            const header = headerValue(request.headers["x-csrf-token"]);
            if (!csrfValue || header === undefined || !safeEqualString(header, csrfValue)) {
              await sendCsrfInvalid(reply);
              return;
            }
          }
          if (!csrfValue) {
            appendSetCookie(
              reply,
              csrfCookie(newCsrfToken(), {
                maxAge: tokenTtlSeconds,
                secure: request.protocol === "https",
              }),
            );
          }
        }

        if (serviceState.isMaintenance() && user.role === "user") {
          await sendMaintenance(reply);
          return;
        }
        const keyExempt =
          access.allowUserWithoutKey === true || hasRoleAtLeast(user.role, "reviewer");
        if (!keyExempt && !matchesApiKey(request, expected)) {
          await sendUnauthorized(reply, "missing or invalid API key");
          return;
        }
        if (access.minRole && !hasRoleAtLeast(user.role, access.minRole)) {
          await reply
            .code(403)
            .send({ error: "forbidden", message: `${access.minRole} role or higher required` });
        }
        return;
      }
    }
  };
}

function matchesApiKey(request: FastifyRequest, expected: Buffer): boolean {
  const candidate = readApiKey(request);
  return candidate !== undefined && safeEqual(candidate, expected);
}

function readApiKey(request: FastifyRequest): string | undefined {
  const header = request.headers["x-api-key"];
  let candidate: string | undefined;
  if (typeof header === "string") candidate = header;
  else if (Array.isArray(header)) candidate = header[0];
  return candidate || parseBearerToken(request.headers.authorization);
}

async function sendUnauthorized(reply: FastifyReply, message: string): Promise<void> {
  await reply
    .code(401)
    .header("WWW-Authenticate", 'Bearer realm="lpservice"')
    .send({ error: "unauthorized", message });
}

async function sendMaintenance(reply: FastifyReply): Promise<void> {
  await reply
    .code(503)
    .header("Cache-Control", "no-store")
    .send({ error: "service_maintenance", message: "service is under maintenance" });
}

async function sendCsrfInvalid(reply: FastifyReply): Promise<void> {
  await reply
    .code(403)
    .header("Cache-Control", "no-store")
    .send({ error: "csrf_invalid", message: "invalid or missing CSRF token" });
}

function isUnsafeMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper !== "GET" && upper !== "HEAD" && upper !== "OPTIONS";
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function safeEqualString(candidate: string, expected: string): boolean {
  const actual = Buffer.from(candidate, "utf8");
  const target = Buffer.from(expected, "utf8");
  if (actual.length !== target.length) return false;
  return timingSafeEqual(actual, target);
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
