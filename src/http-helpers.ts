import type { Readable } from "node:stream";
import type { FastifyReply } from "fastify";

export function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

export function queryString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

export function isReadable(value: unknown): value is Readable {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Readable;
  return typeof candidate.pipe === "function" && typeof candidate.on === "function";
}

export function noStore(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
}
