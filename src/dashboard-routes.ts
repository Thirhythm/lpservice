import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { AccountService, AccountUser } from "./accounts.js";
import { sessionAccess } from "./auth.js";
import { dashboardOverviewSchema } from "./schemas.js";
import type { ServiceStateStore } from "./service-state.js";
import type { SystemMetricsService } from "./system-metrics.js";

const DASHBOARD_ROOT = path.resolve(import.meta.dirname, "..", "public", "dashboard");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "connect-src 'self'",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
].join("; ");

export function registerDashboardRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  serviceState: ServiceStateStore,
  systemMetrics: SystemMetricsService,
): void {
  app.get(
    "/api/dashboard/overview",
    {
      config: { access: sessionAccess({ minRole: "reviewer" }) },
      schema: { response: { 200: dashboardOverviewSchema } },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const account = request.account as AccountUser;
      const payload: Record<string, unknown> = {
        totalUsers: accounts.countUsers(),
        service: serviceState.get(),
        generatedAt: new Date().toISOString(),
      };
      if (account.role === "superadmin") {
        payload.system = await systemMetrics.get();
      }
      return payload;
    },
  );

  app.get("/dashboard", async (_request, reply) => {
    await sendDashboardFile(reply, "index.html");
  });

  app.get("/dashboard/*", async (request, reply) => {
    const params = request.params as { "*"?: string };
    const relative = params["*"] ?? "";
    if (relative === "" || relative === "/") {
      await sendDashboardFile(reply, "index.html");
      return;
    }
    await sendDashboardFile(reply, relative);
  });
}

async function sendDashboardFile(reply: FastifyReply, relative: string): Promise<void> {
  setDashboardHeaders(reply);

  const target = path.resolve(DASHBOARD_ROOT, relative);
  if (target !== DASHBOARD_ROOT && !target.startsWith(`${DASHBOARD_ROOT}${path.sep}`)) {
    await reply.code(404).send("not found");
    return;
  }

  let content: Buffer;
  try {
    content = await readFile(target);
  } catch {
    await reply.code(404).send("not found");
    return;
  }

  const extension = path.extname(target).toLowerCase();
  reply.type(MIME_TYPES[extension] ?? "application/octet-stream");
  await reply.send(content);
}

function setDashboardHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-cache");
  reply.header("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("X-Frame-Options", "DENY");
  reply.header("Referrer-Policy", "no-referrer");
}
