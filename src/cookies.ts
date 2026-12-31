import { randomBytes } from "node:crypto";
import type { FastifyReply } from "fastify";

export const SESSION_COOKIE = "lpservice_session";
export const CSRF_COOKIE = "lpservice_csrf";

export interface CookieAttributes {
  maxAge: number;
  secure: boolean;
  httpOnly?: boolean;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name === "") continue;
    const raw = part.slice(separator + 1).trim();
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      value = raw;
    }
    cookies[name] = value;
  }
  return cookies;
}

export function serializeCookie(
  name: string,
  value: string,
  attributes: CookieAttributes,
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Strict"];
  if (attributes.maxAge <= 0) {
    parts.push("Max-Age=0", "Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  } else {
    parts.push(`Max-Age=${Math.floor(attributes.maxAge)}`);
  }
  if (attributes.httpOnly) parts.push("HttpOnly");
  if (attributes.secure) parts.push("Secure");
  return parts.join("; ");
}

export function appendSetCookie(reply: FastifyReply, cookie: string): void {
  const existing = reply.getHeader("set-cookie");
  if (existing === undefined) {
    reply.header("set-cookie", cookie);
  } else if (Array.isArray(existing)) {
    reply.header("set-cookie", [...existing.map(String), cookie]);
  } else {
    reply.header("set-cookie", [String(existing), cookie]);
  }
}

export function newCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

export function sessionCookie(token: string, attributes: CookieAttributes): string {
  return serializeCookie(SESSION_COOKIE, token, { ...attributes, httpOnly: true });
}

export function csrfCookie(token: string, attributes: CookieAttributes): string {
  return serializeCookie(CSRF_COOKIE, token, { ...attributes, httpOnly: false });
}

export function clearedSessionCookie(secure: boolean): string {
  return sessionCookie("", { maxAge: 0, secure, httpOnly: true });
}

export function clearedCsrfCookie(secure: boolean): string {
  return csrfCookie("", { maxAge: 0, secure, httpOnly: false });
}
