import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ServiceStateStore } from "./service-state.js";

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

    const header = request.headers["x-api-key"];
    let candidate: string | undefined;
    if (typeof header === "string") candidate = header;
    else if (Array.isArray(header)) candidate = header[0];

    if (!candidate) candidate = parseBearerToken(request.headers.authorization);

    if (!candidate || !safeEqual(candidate, expected)) {
      await reply
        .code(401)
        .header("WWW-Authenticate", 'Bearer realm="lpserver"')
        .send({ error: "unauthorized", message: "missing or invalid API key" });
    }
  };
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
