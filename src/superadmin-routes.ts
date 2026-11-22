import type { FastifyInstance } from "fastify";
import { createAccountGuard, requireRole } from "./account-routes.js";
import {
  AccountError,
  type AccountRole,
  type AccountService,
} from "./accounts.js";
import { isAccountRole } from "./roles.js";
import {
  isServiceMode,
  type ServiceStateStore,
} from "./service-state.js";

interface UsersQuery {
  q?: unknown;
  search?: unknown;
  role?: unknown;
  page?: unknown;
  perPage?: unknown;
}

export function registerSuperAdminRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  serviceState: ServiceStateStore,
): void {
  const guard = createAccountGuard(accounts, serviceState);
  const superAdminGuard = [guard, requireRole("superadmin")];

  app.get("/api/superadmin/users", { preHandler: superAdminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const query = request.query as UsersQuery;
    return accounts.listUsers({
      search: queryString(query.search) ?? queryString(query.q),
      role: optionalRole(query.role),
      page: queryInteger(query.page, 1, "page"),
      perPage: queryInteger(query.perPage, 50, "perPage"),
    });
  });

  app.patch(
    "/api/superadmin/users/:id/role",
    { preHandler: superAdminGuard },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const userId = (request.params as { id: string }).id;
      return { user: accounts.setRole(userId, request.body) };
    },
  );

  app.get(
    "/api/superadmin/service-state",
    { preHandler: superAdminGuard },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      return serviceState.get();
    },
  );

  app.put(
    "/api/superadmin/service-state",
    { preHandler: superAdminGuard },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const body = request.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new AccountError(
          400,
          "invalid_input",
          "request body must be a JSON object",
        );
      }
      const mode = (body as Record<string, unknown>).mode;
      if (!isServiceMode(mode)) {
        throw new AccountError(
          400,
          "invalid_service_mode",
          'mode must be "running" or "maintenance"',
        );
      }
      return serviceState.setMode(mode);
    },
  );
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
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new AccountError(400, "invalid_input", `${field} must be a positive integer`);
  }
  return parsed;
}

function optionalRole(value: unknown): AccountRole | undefined {
  const raw = queryString(value);
  if (raw === undefined || raw === "") return undefined;
  if (!isAccountRole(raw)) {
    throw new AccountError(
      400,
      "invalid_role",
      "role must be superadmin, admin, reviewer or user",
    );
  }
  return raw;
}
