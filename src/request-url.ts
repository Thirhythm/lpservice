import type { FastifyRequest } from "fastify";

// Download links must point at the domain the caller actually used; falling
// back to an internal address would leak 127.0.0.1 URLs to remote clients.
export function requestOrigin(request: FastifyRequest): string {
  const protocol = request.protocol === "https" ? "https" : "http";
  return `${protocol}://${request.host}`;
}

export function resolveDownloadBase(
  request: FastifyRequest,
  publicUrl?: string,
): string {
  return publicUrl ?? requestOrigin(request);
}
