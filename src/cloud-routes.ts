import type { FastifyInstance, FastifyRequest } from "fastify";
import { actorFromUser, NOOP_AUDIT, type AuditTrail } from "./audit.js";
import { sessionAccess } from "./auth.js";
import {
  CloudError,
  FULL_CLOUD_ACCESS,
  REVIEWER_CLOUD_ACCESS,
  type CloudAccess,
  type CloudService,
} from "./cloud.js";
import type { CloudJobActor } from "./cloud-jobs.js";
import { AppError } from "./errors.js";
import { headerString, isReadable, noStore } from "./http-helpers.js";
import { resolveDownloadBase } from "./request-url.js";
import {
  cloudDirsResponseSchema,
  cloudInfoResponseSchema,
  cloudJobResponseSchema,
  cloudJobsQuerySchema,
  cloudJobsResponseSchema,
  cloudListQuerySchema,
  cloudListResponseSchema,
  cloudPathQuerySchema,
  cloudRemoveBodySchema,
  cloudRenameBodySchema,
  cloudSearchQuerySchema,
  cloudSearchResponseSchema,
  cloudTransferBodySchema,
  cloudUploadQuerySchema,
  cloudUploadResponseSchema,
  idParamsSchema,
} from "./schemas.js";

interface CloudListQuery {
  path?: string;
  cursor?: string;
  perPage?: number;
  refresh?: boolean | string;
}

interface CloudPathQuery {
  path?: string;
}

interface CloudSearchQuery {
  parent?: string;
  q?: string;
  scope?: string;
  page?: number;
  perPage?: number;
}

interface CloudUploadQuery {
  path?: string;
  overwrite?: boolean | string;
}

interface CloudJobsQuery {
  limit?: number;
}

interface CloudRenameBody {
  path: string;
  name: string;
  overwrite?: boolean;
}

interface CloudTransferBody {
  srcDir: string;
  dstDir: string;
  names: string[];
  overwrite?: boolean;
  skipExisting?: boolean;
  merge?: boolean;
}

interface CloudRemoveBody {
  dir?: string;
  names: string[];
}

const REVIEWER_ACCESS = sessionAccess({ minRole: "reviewer" });
const ADMIN_ACCESS = sessionAccess({ minRole: "admin" });

export function registerCloudRoutes(
  app: FastifyInstance,
  cloud: CloudService,
  uploadMaxBytes: number,
  publicUrl?: string,
  audit: AuditTrail = NOOP_AUDIT,
): void {
  app.get(
    "/api/admin/cloud/list",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        querystring: cloudListQuerySchema,
        response: { 200: cloudListResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const query = request.query as CloudListQuery;
      return cloud.list(
        {
          path: query.path,
          cursor: query.cursor,
          perPage: query.perPage,
          refresh: queryBoolean(query.refresh, false),
          siteUrl: resolveDownloadBase(request, publicUrl),
        },
        cloudAccess(request),
      );
    },
  );

  app.get(
    "/api/admin/cloud/info",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        querystring: cloudPathQuerySchema,
        response: { 200: cloudInfoResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const query = request.query as CloudPathQuery;
      return cloud.info(
        {
          path: query.path,
          siteUrl: resolveDownloadBase(request, publicUrl),
        },
        cloudAccess(request),
      );
    },
  );

  app.get(
    "/api/admin/cloud/dirs",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        querystring: cloudPathQuerySchema,
        response: { 200: cloudDirsResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const query = request.query as CloudPathQuery;
      return cloud.directories({ path: query.path }, cloudAccess(request));
    },
  );

  app.get(
    "/api/admin/cloud/search",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        querystring: cloudSearchQuerySchema,
        response: { 200: cloudSearchResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const query = request.query as CloudSearchQuery;
      return cloud.search(
        {
          parent: query.parent,
          keywords: query.q,
          scope: queryScope(query.scope),
          page: query.page,
          perPage: query.perPage,
        },
        cloudAccess(request),
      );
    },
  );

  app.post(
    "/api/admin/cloud/rename",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        body: cloudRenameBodySchema,
        response: { 202: cloudJobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const body = request.body as CloudRenameBody;
      const { path, name } = body;
      const job = await runAudited(
        request,
        audit,
        (result) => ({
          action: "cloud.rename",
          targetId: result
            ? renamedPath(String(result.payload.path ?? path), String(result.payload.name ?? name))
            : path || null,
          detail: result
            ? `${result.payload.path ?? path} -> ${renamedPath(
                String(result.payload.path ?? path),
                String(result.payload.name ?? name),
              )}; job=${result.id}`
            : name
              ? `name=${name}`
              : null,
        }),
        () => cloud.submitRename(request.body, cloudAccess(request), actorId(request)),
      );
      return reply.code(202).send({ job });
    },
  );

  app.post(
    "/api/admin/cloud/move",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        body: cloudTransferBodySchema,
        response: { 202: cloudJobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const body = request.body as CloudTransferBody;
      const { srcDir, dstDir, names } = body;
      const summary = `${srcDir} -> ${dstDir}; ${namesSummary(names)}`;
      const job = await runAudited(
        request,
        audit,
        (result) => ({
          action: "cloud.move",
          targetId: result ? String(result.payload.dstDir ?? dstDir) || null : dstDir || null,
          detail: result
            ? `${result.payload.srcDir ?? srcDir} -> ${result.payload.dstDir ?? dstDir}; ${namesSummary(
                payloadNames(result.payload.names, names),
              )}; job=${result.id}`
            : summary,
        }),
        () => cloud.submitMove(request.body, cloudAccess(request), actorId(request)),
      );
      return reply.code(202).send({ job });
    },
  );

  app.post(
    "/api/admin/cloud/copy",
    {
      config: { access: ADMIN_ACCESS },
      schema: {
        body: cloudTransferBodySchema,
        response: { 202: cloudJobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const body = request.body as CloudTransferBody;
      const { srcDir, dstDir, names } = body;
      const summary = `${srcDir} -> ${dstDir}; ${namesSummary(names)}`;
      const job = await runAudited(
        request,
        audit,
        (result) => ({
          action: "cloud.copy",
          targetId: result ? String(result.payload.dstDir ?? dstDir) || null : dstDir || null,
          detail: result
            ? `${result.payload.srcDir ?? srcDir} -> ${result.payload.dstDir ?? dstDir}; ${namesSummary(
                payloadNames(result.payload.names, names),
              )}; job=${result.id}`
            : summary,
        }),
        () => cloud.submitCopy(request.body, cloudAccess(request), actorId(request)),
      );
      return reply.code(202).send({ job });
    },
  );

  app.post(
    "/api/admin/cloud/remove",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        body: cloudRemoveBodySchema,
        response: { 202: cloudJobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const body = request.body as CloudRemoveBody;
      const dir = body.dir ?? "/";
      const names = body.names;
      const summary = `${dir}; ${namesSummary(names)}`;
      const job = await runAudited(
        request,
        audit,
        (result) => ({
          action: "cloud.remove",
          targetId: result ? String(result.payload.dir ?? dir) : dir,
          detail: result
            ? `${result.payload.dir ?? dir}; ${namesSummary(
                payloadNames(result.payload.names, names),
              )}; job=${result.id}`
            : summary,
        }),
        () => cloud.submitRemove(request.body, cloudAccess(request), actorId(request)),
      );
      return reply.code(202).send({ job });
    },
  );

  app.get(
    "/api/admin/cloud/jobs",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        querystring: cloudJobsQuerySchema,
        response: { 200: cloudJobsResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const query = request.query as CloudJobsQuery;
      return { jobs: cloud.listJobs(jobActor(request), { limit: query.limit }) };
    },
  );

  app.get(
    "/api/admin/cloud/jobs/:id",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        params: idParamsSchema,
        response: { 200: cloudJobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const { id } = request.params as { id: string };
      return { job: cloud.getJob(id, jobActor(request)) };
    },
  );

  app.post(
    "/api/admin/cloud/jobs/:id/retry",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        params: idParamsSchema,
        response: { 202: cloudJobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const { id } = request.params as { id: string };
      const job = await runAudited(
        request,
        audit,
        (result) => ({
          action: "cloud.job.retry",
          targetId: id,
          detail: result ? `job=${result.id}; type=${result.type}` : null,
        }),
        () => cloud.retryJob(id, jobActor(request)),
      );
      return reply.code(202).send({ job });
    },
  );

  app.post(
    "/api/admin/cloud/jobs/:id/rollback",
    {
      config: { access: REVIEWER_ACCESS },
      schema: {
        params: idParamsSchema,
        response: { 200: cloudJobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const { id } = request.params as { id: string };
      const job = await runAudited(
        request,
        audit,
        (result) => ({
          action: "cloud.job.rollback",
          targetId: id,
          detail: result ? `job=${result.id}; ${result.summary ?? ""}`.trim() : null,
        }),
        () => cloud.rollbackJob(id, jobActor(request)),
      );
      return { job };
    },
  );

  app.put(
    "/api/admin/cloud/upload",
    {
      config: { access: ADMIN_ACCESS },
      bodyLimit: uploadMaxBytes,
      schema: {
        querystring: cloudUploadQuerySchema,
        response: { 200: cloudUploadResponseSchema },
      },
      onRequest: async (request) => {
        requireBinaryContentType(request.headers["content-type"]);
      },
    },
    async (request, reply) => {
      noStore(reply);
      const query = request.query as CloudUploadQuery;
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

      const uploadPath = query.path ?? "";
      return runAudited(
        request,
        audit,
        (result) => ({
          action: "cloud.upload",
          targetId: result?.path ?? (uploadPath || null),
          detail: result ? `size=${result.size}` : null,
        }),
        () =>
          cloud.upload({
            path: query.path,
            overwrite: queryBoolean(query.overwrite, false),
            length: parseContentLength(request.headers["content-length"]),
            sha256: headerString(request.headers["x-file-sha256"]),
            signal: controller.signal,
            source,
          }),
      );
    },
  );
}

interface CloudAuditInfo {
  action: string;
  targetId: string | null;
  detail: string | null;
}

async function runAudited<T>(
  request: FastifyRequest,
  audit: AuditTrail,
  describe: (result: T | undefined) => CloudAuditInfo,
  run: () => Promise<T>,
): Promise<T> {
  const actor = request.account ? actorFromUser(request.account) : null;
  try {
    const result = await run();
    const info = describe(result);
    audit.record({
      actor,
      action: info.action,
      targetType: "cloud",
      targetId: info.targetId,
      outcome: "success",
      detail: info.detail,
      ip: request.ip,
    });
    return result;
  } catch (error) {
    const info = describe(undefined);
    const reason = error instanceof AppError ? error.code : "error";
    audit.record({
      actor,
      action: info.action,
      targetType: "cloud",
      targetId: info.targetId,
      outcome: "failure",
      detail: info.detail ? `${info.detail}; error=${reason}` : `error=${reason}`,
      ip: request.ip,
    });
    throw error;
  }
}

function namesSummary(names: string[]): string {
  const shown = names.slice(0, 5).join(",");
  const suffix = names.length > 5 ? `,+${names.length - 5}` : "";
  return `${shown}${suffix} (${names.length})`;
}

function requireBinaryContentType(value: string | string[] | undefined): void {
  const raw = headerString(value);
  const mediaType = raw?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/octet-stream") {
    throw new CloudError(
      415,
      "unsupported_media_type",
      "upload body must be raw binary data (Content-Type: application/octet-stream)",
    );
  }
}

function cloudAccess(request: FastifyRequest): CloudAccess {
  return request.account?.role === "reviewer"
    ? REVIEWER_CLOUD_ACCESS
    : FULL_CLOUD_ACCESS;
}

function actorId(request: FastifyRequest): string | null {
  return request.account?.id ?? null;
}

function jobActor(request: FastifyRequest): CloudJobActor {
  const account = request.account;
  if (!account) {
    throw new CloudError(401, "unauthorized", "account session required");
  }
  return { id: account.id, role: account.role };
}

function renamedPath(path: string, name: string): string {
  const index = path.lastIndexOf("/");
  const parent = index <= 0 ? "/" : path.slice(0, index);
  const base = parent === "/" ? "" : parent;
  return `${base}/${name}`;
}

function payloadNames(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  return value.filter((item): item is string => typeof item === "string");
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

function queryScope(value: string | undefined): 0 | 1 {
  return value === "1" || value === "recursive" ? 1 : 0;
}

function queryBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  return fallback;
}
