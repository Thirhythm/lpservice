import type { FastifyInstance } from "fastify";
import { createAccountGuard, requireRole } from "./account-routes.js";
import { AccountError, type AccountService, type AccountUser } from "./accounts.js";
import {
  isServiceMode,
  type ServiceStateStore,
} from "./service-state.js";
import { parseListUsersQuery } from "./user-query.js";

export function registerSuperAdminRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  serviceState: ServiceStateStore,
): void {
  const guard = createAccountGuard(accounts, serviceState);
  const superAdminGuard = [guard, requireRole("superadmin")];

  app.get("/api/superadmin/users", { preHandler: superAdminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return accounts.listUsers(parseListUsersQuery(request.query));
  });

  app.patch(
    "/api/superadmin/users/:id/role",
    { preHandler: superAdminGuard },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const userId = (request.params as { id: string }).id;
      return { user: accounts.setRole(userId, request.body, actor.id) };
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
