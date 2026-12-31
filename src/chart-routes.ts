import type { FastifyInstance } from "fastify";
import type { AccountUser } from "./accounts.js";
import { sessionAccess } from "./auth.js";
import { ChartError, type ChartService } from "./charts.js";
import { headerString, isReadable, noStore } from "./http-helpers.js";
import { resolveDownloadBase } from "./request-url.js";
import {
  chartListResponseSchema,
  chartRemoveBodySchema,
  chartRemoveResponseSchema,
  chartUploadQuerySchema,
  chartUploadResponseSchema,
} from "./schemas.js";

// Ordinary users manage their own charts from the dashboard without the shared
// API key; every chart operation is scoped to request.account.
const SELF_ACCESS = sessionAccess({ allowUserWithoutKey: true });

export function registerChartRoutes(
  app: FastifyInstance,
  charts: ChartService,
  uploadMaxBytes: number,
  publicUrl?: string,
): void {
  app.get(
    "/api/charts/mine",
    {
      config: { access: SELF_ACCESS },
      schema: { response: { 200: chartListResponseSchema } },
    },
    async (request, reply) => {
      noStore(reply);
      return charts.listMine(
        request.account as AccountUser,
        resolveDownloadBase(request, publicUrl),
      );
    },
  );

  app.put(
    "/api/charts/upload",
    {
      config: { access: SELF_ACCESS },
      bodyLimit: uploadMaxBytes,
      schema: {
        querystring: chartUploadQuerySchema,
        response: { 200: chartUploadResponseSchema },
      },
      onRequest: async (request) => {
        requireBinaryContentType(request.headers["content-type"]);
      },
    },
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
      const query = request.query as { name?: string };
      const account = request.account as AccountUser;
      return charts.upload({
        userId: account.id,
        username: account.username,
        name: query.name,
        length: parseContentLength(request.headers["content-length"]),
        source,
      });
    },
  );

  app.post(
    "/api/charts/remove",
    {
      config: { access: SELF_ACCESS },
      schema: {
        body: chartRemoveBodySchema,
        response: { 200: chartRemoveResponseSchema },
      },
    },
    async (request, reply) => {
      noStore(reply);
      return charts.remove(request.account as AccountUser, request.body);
    },
  );
}

function requireBinaryContentType(value: string | string[] | undefined): void {
  const raw = headerString(value);
  const mediaType = raw?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/octet-stream") {
    throw new ChartError(
      415,
      "unsupported_media_type",
      "上传请求必须是二进制数据（Content-Type: application/octet-stream）",
    );
  }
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
