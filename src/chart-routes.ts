import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply } from "fastify";
import { createAccountGuard } from "./account-routes.js";
import type { AccountService, AccountUser } from "./accounts.js";
import { ChartError, type ChartService } from "./charts.js";
import { resolveDownloadBase } from "./request-url.js";
import type { ServiceStateStore } from "./service-state.js";

interface UploadQuery {
  name?: unknown;
}

export function registerChartRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  charts: ChartService,
  serviceState: ServiceStateStore,
  uploadMaxBytes: number,
  publicUrl?: string,
): void {
  const guard = createAccountGuard(accounts, serviceState);

  app.get("/api/charts/mine", { preHandler: guard }, async (request, reply) => {
    noStore(reply);
    return charts.listMine(
      (request.account as AccountUser).username,
      resolveDownloadBase(request, publicUrl),
    );
  });

  app.put(
    "/api/charts/upload",
    { preHandler: guard, bodyLimit: uploadMaxBytes },
    async (request, reply) => {
      noStore(reply);
      const source = request.body;
      if (!isReadable(source)) {
        throw new ChartError(
          415,
          "unsupported_media_type",
          "上传请求必须是二进制数据（Content-Type: application/octet-stream）",
        );
      }
      const query = request.query as UploadQuery;
      return charts.upload({
        username: (request.account as AccountUser).username,
        name: queryString(query.name),
        length: parseContentLength(request.headers["content-length"]),
        source,
      });
    },
  );

  app.post("/api/charts/remove", { preHandler: guard }, async (request, reply) => {
    noStore(reply);
    return charts.remove((request.account as AccountUser).username, request.body);
  });
}

function noStore(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
}

function isReadable(value: unknown): value is Readable {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Readable;
  return typeof candidate.pipe === "function" && typeof candidate.on === "function";
}

function parseContentLength(value: string | string[] | undefined): number {
  const raw = headerString(value);
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new ChartError(411, "length_required", "缺少 Content-Length 请求头");
  }
  const length = Number(raw);
  if (!Number.isSafeInteger(length)) {
    throw new ChartError(400, "invalid_input", "Content-Length 请求头无效");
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
