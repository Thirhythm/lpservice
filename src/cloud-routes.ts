import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createAccountGuard, requireRole } from "./account-routes.js";
import type { AccountService } from "./accounts.js";
import {
  CloudError,
  FULL_CLOUD_ACCESS,
  REVIEWER_CLOUD_ACCESS,
  type CloudAccess,
  type CloudService,
} from "./cloud.js";
import { resolveDownloadBase } from "./request-url.js";
import type { ServiceStateStore } from "./service-state.js";

interface ListQuery {
  path?: unknown;
  page?: unknown;
  perPage?: unknown;
  refresh?: unknown;
}

interface InfoQuery {
  path?: unknown;
}

interface SearchQuery {
  parent?: unknown;
  q?: unknown;
  scope?: unknown;
  page?: unknown;
  perPage?: unknown;
}

interface UploadQuery {
  path?: unknown;
  overwrite?: unknown;
}

export function registerCloudRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  cloud: CloudService,
  serviceState: ServiceStateStore,
  uploadMaxBytes: number,
  publicUrl?: string,
): void {
  const guard = createAccountGuard(accounts, serviceState);
  const adminGuard = [guard, requireRole("admin")];
  const reviewerGuard = [guard, requireRole("reviewer")];

  app.get("/api/admin/cloud/list", { preHandler: reviewerGuard }, async (request, reply) => {
    noStore(reply);
    const query = request.query as ListQuery;
    return cloud.list(
      {
        path: queryString(query.path),
        page: queryInteger(query.page, 1, "page"),
        perPage: queryInteger(query.perPage, 100, "perPage"),
        refresh: queryBoolean(query.refresh, false, "refresh"),
        siteUrl: resolveDownloadBase(request, publicUrl),
      },
      cloudAccess(request),
    );
  });

  app.get("/api/admin/cloud/info", { preHandler: reviewerGuard }, async (request, reply) => {
    noStore(reply);
    const query = request.query as InfoQuery;
    return cloud.info(
      {
        path: queryString(query.path),
        siteUrl: resolveDownloadBase(request, publicUrl),
      },
      cloudAccess(request),
    );
  });

  app.get("/api/admin/cloud/dirs", { preHandler: reviewerGuard }, async (request, reply) => {
    noStore(reply);
    const query = request.query as InfoQuery;
    return cloud.directories({ path: queryString(query.path) }, cloudAccess(request));
  });

  app.get("/api/admin/cloud/search", { preHandler: reviewerGuard }, async (request, reply) => {
    noStore(reply);
    const query = request.query as SearchQuery;
    return cloud.search(
      {
        parent: queryString(query.parent),
        keywords: queryString(query.q),
        scope: queryScope(query.scope),
        page: queryInteger(query.page, 1, "page"),
        perPage: queryInteger(query.perPage, 30, "perPage"),
      },
      cloudAccess(request),
    );
  });

  app.post("/api/admin/cloud/mkdir", { preHandler: adminGuard }, async (request, reply) => {
    noStore(reply);
    return cloud.makeDirectory(request.body);
  });

  app.post("/api/admin/cloud/rename", { preHandler: reviewerGuard }, async (request, reply) => {
    noStore(reply);
    return cloud.rename(request.body, cloudAccess(request));
  });

  app.post("/api/admin/cloud/move", { preHandler: reviewerGuard }, async (request, reply) => {
    noStore(reply);
    return cloud.move(request.body, cloudAccess(request));
  });

  app.post("/api/admin/cloud/copy", { preHandler: adminGuard }, async (request, reply) => {
    noStore(reply);
    return cloud.copy(request.body, cloudAccess(request));
  });

  app.post("/api/admin/cloud/remove", { preHandler: reviewerGuard }, async (request, reply) => {
    noStore(reply);
    return cloud.remove(request.body, cloudAccess(request));
  });

  app.put(
    "/api/admin/cloud/upload",
    { preHandler: adminGuard, bodyLimit: uploadMaxBytes },
    async (request, reply) => {
      noStore(reply);
      const query = request.query as UploadQuery;
      const source = request.body;
      if (!isReadable(source)) {
        throw new CloudError(
          415,
          "unsupported_media_type",
          "upload body must be raw binary data (Content-Type: application/octet-stream)",
        );
      }

      const controller = new AbortController();
      request.raw.once("aborted", () => controller.abort());
      request.raw.once("close", () => {
        if (!request.raw.readableEnded) controller.abort();
      });

      return cloud.upload({
        path: queryString(query.path),
        overwrite: queryBoolean(query.overwrite, false, "overwrite"),
        length: parseContentLength(request.headers["content-length"]),
        sha256: headerString(request.headers["x-file-sha256"]),
        signal: controller.signal,
        source,
      });
    },
  );
}

function noStore(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
}

function cloudAccess(request: FastifyRequest): CloudAccess {
  return request.account?.role === "reviewer"
    ? REVIEWER_CLOUD_ACCESS
    : FULL_CLOUD_ACCESS;
}

function isReadable(value: unknown): value is Readable {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Readable;
  return typeof candidate.pipe === "function" && typeof candidate.on === "function";
}

function parseContentLength(value: string | string[] | undefined): number {
  const raw = headerString(value);
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new CloudError(411, "length_required", "Content-Length header is required");
  }
  const length = Number(raw);
  if (!Number.isSafeInteger(length)) {
    throw new CloudError(400, "invalid_input", "Content-Length header is invalid");
  }
  return length;
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function queryString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function queryInteger(value: unknown, fallback: number, field: string): number {
  const raw = queryString(value);
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new CloudError(400, "invalid_input", `${field} must be an integer`);
  }
  return parsed;
}

function queryScope(value: unknown): 0 | 1 {
  const raw = queryString(value);
  if (raw === undefined || raw === "" || raw === "0" || raw === "folder") return 0;
  if (raw === "1" || raw === "recursive") return 1;
  throw new CloudError(400, "invalid_input", "scope must be folder or recursive");
}

function queryBoolean(value: unknown, fallback: boolean, field: string): boolean {
  const raw = queryString(value);
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new CloudError(400, "invalid_input", `${field} must be true or false`);
}
