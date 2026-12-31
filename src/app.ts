import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import type { AccountService } from "./accounts.js";
import {
  registerAccountRoutes,
  type AccountRateLimiters,
} from "./account-routes.js";
import { registerAdminUserRoutes } from "./admin-user-routes.js";
import { NOOP_AUDIT, type AuditTrail } from "./audit.js";
import { API_KEY_ACCESS, createAccessHook } from "./auth.js";
import { registerChartRoutes } from "./chart-routes.js";
import type { ChartService } from "./charts.js";
import type { CloudService } from "./cloud.js";
import { registerCloudRoutes } from "./cloud-routes.js";
import type { Config } from "./config.js";
import { registerDashboardRoutes } from "./dashboard-routes.js";
import { AppError } from "./errors.js";
import { headerString, noStore } from "./http-helpers.js";
import { registerMailRoutes } from "./mail-routes.js";
import type { MailService } from "./mails.js";
import { ModuleError, resolveModule } from "./modules.js";
import {
  buildDownloadUrl,
  displayStoragePath,
  joinStoragePath,
  normalizeStoragePath,
  stripStorageBasePath,
} from "./paths.js";
import { RateLimiter } from "./rate-limit.js";
import { resolveDownloadBase } from "./request-url.js";
import {
  downloadResponseSchema,
  healthResponseSchema,
  idParamsSchema,
  moduleQuerySchema,
  sha256JobResponseSchema,
  sha256ResponseSchema,
} from "./schemas.js";
import type { ServiceStateStore } from "./service-state.js";
import { HashComputationError, type Sha256Service } from "./sha256.js";
import { Sha256JobService } from "./sha256-jobs.js";
import { StorageError, type StorageBackend } from "./storage.js";
import { registerSuperAdminRoutes } from "./superadmin-routes.js";
import { withIdleTimeout } from "./stream-watchdog.js";
import { SystemMetricsService } from "./system-metrics.js";
import type { VerificationService } from "./verification.js";

export interface AppDependencies {
  config: Config;
  storage: StorageBackend;
  sha256: Sha256Service;
  sha256Jobs?: Sha256JobService;
  accounts: AccountService;
  verification: VerificationService;
  mails: MailService;
  cloud: CloudService;
  charts: ChartService;
  serviceState: ServiceStateStore;
  audit?: AuditTrail;
  systemMetrics?: SystemMetricsService;
  rateLimiters?: Partial<AccountRateLimiters>;
}

interface ModuleQuery {
  module: string;
}

export async function buildApp(dependencies: AppDependencies): Promise<FastifyInstance> {
  const { config, storage, sha256, accounts, verification, mails, cloud, charts, serviceState } =
    dependencies;
  const audit = dependencies.audit ?? NOOP_AUDIT;
  const sha256Jobs =
    dependencies.sha256Jobs ??
    new Sha256JobService({ storage, sha256, basePath: config.storage.basePath });
  const systemMetrics =
    dependencies.systemMetrics ??
    new SystemMetricsService({ diskRoot: config.metricsDiskRoot });
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: {
        paths: ['req.headers.authorization', 'req.headers["x-api-key"]'],
        censor: "[REDACTED]",
      },
    },
    trustProxy: config.trustProxy,
    requestTimeout: 0,
  });

  app.addHook(
    "onRequest",
    createAccessHook(
      config.apiKey,
      accounts,
      serviceState,
      config.accounts.tokenTtlDays * 86_400,
    ),
  );

  // Cloud uploads stream raw binary bodies straight to object storage instead
  // of buffering them in memory.
  app.addContentTypeParser("*", (_request, payload, done) => {
    done(null, payload);
  });

  app.get(
    "/healthz",
    { schema: { response: { 200: healthResponseSchema } } },
    async () => ({ status: "ok" }),
  );

  const rateLimiters: AccountRateLimiters = {
    auth:
      dependencies.rateLimiters?.auth ??
      new RateLimiter({
        windowMs: config.authRateLimit.windowSeconds * 1000,
        maxRequests: config.authRateLimit.maxRequests,
      }),
    code:
      dependencies.rateLimiters?.code ??
      new RateLimiter({
        windowMs: config.codeRateLimit.windowSeconds * 1000,
        maxRequests: config.codeRateLimit.maxRequests,
      }),
  };

  registerAccountRoutes(
    app,
    accounts,
    verification,
    rateLimiters,
    audit,
    config.accounts.tokenTtlDays * 86_400,
  );
  registerMailRoutes(app, mails, audit);
  registerCloudRoutes(
    app,
    cloud,
    config.cloud.uploadMaxBytes,
    config.storage.publicUrl,
    audit,
  );
  registerChartRoutes(
    app,
    charts,
    config.cloud.uploadMaxBytes,
    config.storage.publicUrl,
  );
  registerAdminUserRoutes(app, accounts, audit);
  registerSuperAdminRoutes(app, accounts, serviceState, audit);
  registerDashboardRoutes(app, accounts, serviceState, systemMetrics);

  app.get("/d/*", async (request, reply) => {
    if (serviceState.isMaintenance()) {
      return reply
        .code(503)
        .header("Cache-Control", "no-store")
        .send({ error: "service_maintenance", message: "service is under maintenance" });
    }
    const fullPath = resolveDownloadPath(request.raw.url, config.storage.basePath);
    const range = headerString(request.headers.range);
    const controller = new AbortController();
    request.raw.once("aborted", () => controller.abort());
    reply.raw.once("close", () => {
      if (!reply.raw.writableEnded) controller.abort();
    });

    const download = await storage.download(fullPath, {
      range,
      signal: controller.signal,
    });
    reply.header("Cache-Control", "private, max-age=0");
    reply.header("Accept-Ranges", "bytes");
    if (download.contentType) reply.header("Content-Type", download.contentType);
    if (download.contentLength) reply.header("Content-Length", download.contentLength);
    if (download.contentRange) reply.header("Content-Range", download.contentRange);
    if (download.etag) reply.header("ETag", download.etag);
    if (download.lastModified) reply.header("Last-Modified", download.lastModified);
    const body = withIdleTimeout(download.body, {
      timeoutMs: config.streamIdleTimeoutMs ?? 60_000,
      onTimeout: () => controller.abort(),
      createError: () => new Error("download stream timed out"),
    });
    return reply.code(download.status).send(body);
  });

  app.get(
    "/api/download",
    {
      config: { access: API_KEY_ACCESS },
      schema: {
        querystring: moduleQuerySchema,
        response: { 200: downloadResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const module = resolveModule(
        (request.query as ModuleQuery).module,
        config.storage.basePath,
      );

      const siteUrl = resolveDownloadBase(request, config.storage.publicUrl);
      const files = await storage.listFiles(module.storagePath);

      const items = files
        .filter((file) => !file.is_dir)
        .map((file) => {
          const fullPath = joinStoragePath(module.storagePath, file.name);
          return {
            name: file.name,
            path: displayStoragePath(fullPath),
            size: file.size,
            modified: file.modified ?? "",
            url: buildDownloadUrl(siteUrl, fullPath),
          };
        })
        .sort(compareByName);

      return { module: module.name, files: items };
    },
  );

  app.get(
    "/api/sha256",
    {
      config: { access: API_KEY_ACCESS },
      schema: {
        querystring: moduleQuerySchema,
        response: { 200: sha256ResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const module = resolveModule(
        (request.query as ModuleQuery).module,
        config.storage.basePath,
      );

      const files = (await storage.listFiles(module.storagePath)).filter(
        (file) => !file.is_dir,
      );
      const inputs = files.map((file) => ({
        path: joinStoragePath(module.storagePath, file.name),
        file,
      }));

      const results = await sha256.getHashesDetailed(inputs);
      try {
        await sha256.finalize(
          module.storagePath,
          inputs.map((input) => input.path),
        );
      } catch (error) {
        request.log.warn({ err: error }, "failed to persist SHA256 cache");
      }

      const items = inputs
        .map(({ path, file }) => {
          const result = results.get(path);
          const item = {
            name: file.name,
            path: displayStoragePath(path),
            size: file.size,
            modified: file.modified ?? "",
            sha256: result && "sha256" in result ? result.sha256 : "",
          };
          return result && "error" in result ? { ...item, error: result.error } : item;
        })
        .sort(compareByName);

      return { module: module.name, files: items };
    },
  );

  app.post(
    "/api/sha256/jobs",
    {
      config: { access: API_KEY_ACCESS },
      schema: {
        querystring: moduleQuerySchema,
        response: { 202: sha256JobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const job = sha256Jobs.start((request.query as ModuleQuery).module);
      return reply.code(202).send({ job });
    },
  );

  app.get(
    "/api/sha256/jobs/:id",
    {
      config: { access: API_KEY_ACCESS },
      schema: {
        params: idParamsSchema,
        response: { 200: sha256JobResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const { id } = request.params as { id: string };
      const job = sha256Jobs.get(id);
      if (!job) {
        return (reply as FastifyReply)
          .code(404)
          .send({ error: "not_found", message: "sha256 job not found" });
      }
      return { job };
    },
  );

  app.setErrorHandler((error, request, reply) => {
    const candidate = error as { validation?: unknown; code?: unknown; message?: unknown };
    if (candidate.validation || candidate.code === "FST_ERR_VALIDATION") {
      return reply.code(400).send({
        statusCode: 400,
        error: "Bad Request",
        message:
          typeof candidate.message === "string" ? candidate.message : "validation failed",
      });
    }
    if (error instanceof AppError) {
      return reply
        .code(error.statusCode)
        .send({ error: error.code, message: error.message, ...error.details });
    }
    if (error instanceof ModuleError) {
      return reply.code(400).send({ error: "invalid_module", message: error.message });
    }
    if (error instanceof StorageError) {
      const status = error.status >= 400 && error.status <= 599 ? error.status : 502;
      return reply.code(status).send({
        error: status === 404 ? "not_found" : "storage_error",
        message: error.message,
      });
    }
    if (error instanceof HashComputationError) {
      request.log.error({ err: error }, "SHA256 computation failed");
      return reply.code(502).send({ error: "hash_failed", message: error.message });
    }
    const errorCode = (error as { code?: unknown } | null)?.code;
    if (errorCode === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.code(413).send({ error: "body_too_large", message: "request body is too large" });
    }
    if (errorCode === "FST_ERR_CTP_INVALID_JSON_BODY") {
      return reply
        .code(400)
        .send({ error: "invalid_json", message: "request body is not valid JSON" });
    }

    request.log.error({ err: error }, "unhandled request error");
    return reply
      .code(500)
      .send({ error: "internal_error", message: "internal server error" });
  });

  return app;
}

function resolveDownloadPath(rawUrl: string | undefined, basePath: string): string {
  const pathname = (rawUrl ?? "").split("?", 1)[0] ?? "";
  if (!pathname.startsWith("/d/")) {
    throw new StorageError("invalid download path", 400);
  }
  const encoded = pathname.slice("/d/".length);
  if (encoded === "") throw new StorageError("invalid download path", 400);

  let decoded: string;
  try {
    decoded = encoded
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  } catch {
    throw new StorageError("invalid download path", 400);
  }

  let full: string;
  try {
    full = normalizeStoragePath(`/${decoded}`);
  } catch {
    throw new StorageError("invalid download path", 400);
  }
  if (full === "/") throw new StorageError("invalid download path", 400);
  let relative: string;
  try {
    relative = stripStorageBasePath(basePath, full);
  } catch {
    throw new StorageError("file not found", 404);
  }
  const prefix = "/SongPackages/";
  if (!relative.startsWith(prefix) || relative.length === prefix.length) {
    throw new StorageError("file not found", 404);
  }
  return full;
}

function compareByName<T extends { name: string }>(left: T, right: T): number {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}
