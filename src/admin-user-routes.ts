import type { FastifyInstance } from "fastify";
import { createAccountGuard, requireRole } from "./account-routes.js";
import type { AccountService, AccountUser } from "./accounts.js";
import type { ServiceStateStore } from "./service-state.js";
import { parseListUsersQuery } from "./user-query.js";

export function registerAdminUserRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  serviceState: ServiceStateStore,
): void {
  const guard = createAccountGuard(accounts, serviceState);
  const adminGuard = [guard, requireRole("admin")];

  app.get("/api/admin/users", { preHandler: adminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return accounts.listUsers(parseListUsersQuery(request.query));
  });

  app.patch("/api/admin/users/:id/ban", { preHandler: adminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const actor = request.account as AccountUser;
    const userId = (request.params as { id: string }).id;
    return { user: accounts.banUser(actor, userId, request.body) };
  });

  app.patch("/api/admin/users/:id/unban", { preHandler: adminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const actor = request.account as AccountUser;
    const userId = (request.params as { id: string }).id;
    return { user: accounts.unbanUser(actor, userId) };
  });

  app.patch(
    "/api/admin/users/:id/profile",
    { preHandler: adminGuard },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const userId = (request.params as { id: string }).id;
      return { user: await accounts.updateUser(actor, userId, request.body) };
    },
  );

  app.delete("/api/admin/users/:id", { preHandler: adminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const actor = request.account as AccountUser;
    const userId = (request.params as { id: string }).id;
    accounts.deleteUser(actor, userId);
    return { ok: true };
  });
}
