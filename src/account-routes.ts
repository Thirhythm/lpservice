import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type AccountService, type AccountUser, type AccountRole } from "./accounts.js";
import { parseBearerToken } from "./auth.js";
import { hasRoleAtLeast } from "./roles.js";
import type { ServiceStateStore } from "./service-state.js";

declare module "fastify" {
  interface FastifyRequest {
    account?: AccountUser;
    accountToken?: string;
  }
}

const CONFIG_BODY_LIMIT = 2 * 1024 * 1024;

export function registerAccountRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  serviceState: ServiceStateStore,
): void {
  const guard = createAccountGuard(accounts, serviceState);

  app.post("/api/account/register", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return reply.code(201).send(await accounts.register(request.body));
  });

  app.post("/api/account/login", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return accounts.login(request.body);
  });

  app.post("/api/account/logout", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    accounts.logout(request.accountToken as string);
    return { ok: true };
  });

  app.get("/api/account/me", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return { user: request.account };
  });

  app.patch("/api/account/me", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return {
      user: accounts.updateProfile((request.account as AccountUser).id, request.body),
    };
  });

  app.put("/api/account/password", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    await accounts.changePassword(
      (request.account as AccountUser).id,
      request.accountToken as string,
      request.body,
    );
    return { ok: true };
  });

  app.get("/api/account/config", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return accounts.getConfig((request.account as AccountUser).id);
  });

  app.put(
    "/api/account/config",
    { preHandler: guard, bodyLimit: CONFIG_BODY_LIMIT },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return accounts.saveConfig((request.account as AccountUser).id, request.body);
    },
  );
}

export function requireRole(minimum: AccountRole) {
  return async function roleGuard(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    if (!request.account || !hasRoleAtLeast(request.account.role, minimum)) {
      await reply
        .code(403)
        .send({ error: "forbidden", message: `${minimum} role or higher required` });
    }
  };
}

export function createAccountGuard(
  accounts: AccountService,
  serviceState: ServiceStateStore,
) {
  return async function accountGuard(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const token = parseBearerToken(request.headers.authorization);
    const user = token ? accounts.authenticate(token) : undefined;
    if (!token || !user) {
      await reply
        .code(401)
        .header("WWW-Authenticate", 'Bearer realm="lpserver"')
        .send({ error: "unauthorized", message: "missing or invalid account token" });
      return;
    }
    if (serviceState.isMaintenance() && user.role === "user") {
      await reply
        .code(503)
        .header("Cache-Control", "no-store")
        .send({ error: "service_maintenance", message: "service is under maintenance" });
      return;
    }
    request.account = user;
    request.accountToken = token;
  };
}
