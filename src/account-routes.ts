import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AccountError, type AccountService, type AccountUser } from "./accounts.js";
import { parseBearerToken } from "./auth.js";

declare module "fastify" {
  interface FastifyRequest {
    account?: AccountUser;
    accountToken?: string;
  }
}

const CONFIG_BODY_LIMIT = 2 * 1024 * 1024;

export function registerAccountRoutes(app: FastifyInstance, accounts: AccountService): void {
  const guard = createAccountGuard(accounts);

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

export function createAccountGuard(accounts: AccountService) {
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
    request.account = user;
    request.accountToken = token;
  };
}
