import Fastify, { type FastifyInstance } from "fastify";
import { AccountError, type AccountService } from "./accounts.js";
import { registerAccountRoutes } from "./account-routes.js";
import { registerAdminUserRoutes } from "./admin-user-routes.js";
import { createApiKeyGuard, createGlobalApiKeyGuard } from "./auth.js";
import { registerChartRoutes } from "./chart-routes.js";
import { ChartError, type ChartService } from "./charts.js";
import { CloudError, type CloudService } from "./cloud.js";
import { registerCloudRoutes } from "./cloud-routes.js";
import type { Config } from "./config.js";
import { registerDashboardRoutes } from "./dashboard-routes.js";
import { registerMailRoutes } from "./mail-routes.js";
import { MailError, type MailService } from "./mails.js";
import { ModuleError, resolveModule } from "./modules.js";
import {
  buildDownloadUrl,
  displayStoragePath,
  joinStoragePath,
  normalizeStoragePath,
  stripStorageBasePath,
} from "./paths.js";
import { resolveDownloadBase } from "./request-url.js";
import type { ServiceStateStore } from "./service-state.js";
import { HashComputationError, type Sha256Service } from "./sha256.js";
import { StorageError, type StorageBackend } from "./storage.js";
import { registerSuperAdminRoutes } from "./superadmin-routes.js";
import { SystemMetricsService } from "./system-metrics.js";
import { VerificationError, type VerificationService } from "./verification.js";

export interface AppDependencies {
  config: Config;
  storage: StorageBackend;
  sha256: Sha256Service;
  accounts: AccountService;
  verification: VerificationService;
  mails: MailService;
  cloud: CloudService;
  charts: ChartService;
  serviceState: ServiceStateStore;
  systemMetrics?: SystemMetricsService;
}

interface ModuleQuery {
  module?: unknown;
}

export async function buildApp(dependencies: AppDependencies): Promise<FastifyInstance> {
  const { config, storage, sha256, accounts, verification, mails, cloud, charts, serviceState } =
    dependencies;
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
    trustProxy: true,
    requestTimeout: 0,
  });

  const guard = createApiKeyGuard(config.apiKey, serviceState);
  app.addHook("onRequest", createGlobalApiKeyGuard(config.apiKey, accounts));

  // Cloud uploads stream raw binary bodies straight to object storage instead
  // of buffering them in memory.
  app.addContentTypeParser("*", (_request, payload, done) => {
    done(null, payload);
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  registerAccountRoutes(app, accounts, verification, serviceState);
  registerMailRoutes(app, accounts, mails, serviceState);
  registerCloudRoutes(
    app,
    accounts,
    cloud,
    serviceState,
    config.cloud.uploadMaxBytes,
    config.storage.publicUrl,
  );
  registerChartRoutes(
    app,
    accounts,
    charts,
    serviceState,
    config.cloud.uploadMaxBytes,
    config.storage.publicUrl,
  );
  registerAdminUserRoutes(app, accounts, serviceState);
  registerSuperAdminRoutes(app, accounts, serviceState);
  registerDashboardRoutes(app, accounts, serviceState, systemMetrics);

  app.get("/d/*", async (request, reply) => {
    const fullPath = resolveDownloadPath(request.raw.url, config.storage.basePath);
    const range = headerString(request.headers.range);
    const controller = new AbortController();
    request.raw.once("aborted", () => controller.abort());
    request.raw.once("close", () => {
      if (!request.raw.readableEnded) controller.abort();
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
    return reply.code(download.status).send(download.body);
  });

  app.get("/api/download", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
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
  });

  app.get("/api/sha256", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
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

    const hashes = await sha256.getHashes(inputs);
    try {
      await sha256.finalize(
        module.storagePath,
        inputs.map((input) => input.path),
      );
    } catch (error) {
      request.log.warn({ err: error }, "failed to persist SHA256 cache");
    }

    const items = inputs
      .map(({ path, file }) => ({
        name: file.name,
        path: displayStoragePath(path),
        size: file.size,
        modified: file.modified ?? "",
        sha256: hashes.get(path) ?? "",
      }))
      .sort(compareByName);

    return { module: module.name, files: items };
  });

  app.setErrorHandler((error, request, reply) => {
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
    if (error instanceof AccountError) {
      return reply
        .code(error.statusCode)
        .send({ error: error.code, message: error.message, ...error.details });
    }
    if (error instanceof VerificationError) {
      return reply
        .code(error.statusCode)
        .send({ error: error.code, message: error.message, ...error.details });
    }
    if (error instanceof MailError) {
      return reply
        .code(error.statusCode)
        .send({ error: error.code, message: error.message, ...error.details });
    }
    if (error instanceof CloudError) {
      return reply
        .code(error.statusCode)
        .send({ error: error.code, message: error.message });
    }
    if (error instanceof ChartError) {
      return reply
        .code(error.statusCode)
        .send({ error: error.code, message: error.message });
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

  const full = normalizeStoragePath(`/${decoded}`);
  if (full === "/") throw new StorageError("invalid download path", 400);
  try {
    stripStorageBasePath(basePath, full);
  } catch {
    throw new StorageError("file not found", 404);
  }
  return full;
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function compareByName<T extends { name: string }>(left: T, right: T): number {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}
