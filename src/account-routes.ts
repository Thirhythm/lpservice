import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type AccountService, type AccountUser, type AccountRole } from "./accounts.js";
import { parseBearerToken } from "./auth.js";
import { hasRoleAtLeast } from "./roles.js";
import type { ServiceStateStore } from "./service-state.js";
import { normalizeEmail } from "./validation.js";
import type { VerificationService } from "./verification.js";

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
  verification: VerificationService,
  serviceState: ServiceStateStore,
): void {
  const guard = createAccountGuard(accounts, serviceState);

  app.post("/api/account/register/code", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return verification.requestRegistrationCode(request.body);
  });

  app.post("/api/account/register", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const input = asObject(request.body);
    const email = typeof input.email === "string" ? input.email : "";
    verification.assertCode("register", email, input.code);
    const session = await accounts.register(request.body);
    verification.clear("register", email);
    return reply.code(201).send(session);
  });

  app.post("/api/account/password-reset/code", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return verification.requestPasswordResetCode(request.body);
  });

  app.post("/api/account/password-reset", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const input = asObject(request.body);
    const email = typeof input.email === "string" ? input.email : "";
    verification.assertCode("reset", email, input.code);
    await accounts.resetPassword(email, input.newPassword);
    verification.clear("reset", email);
    return { ok: true };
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

  app.post("/api/account/email-change/code", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return verification.requestEmailChangeCode(request.body);
  });

  app.patch("/api/account/me", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const account = request.account as AccountUser;
    const input = asObject(request.body);
    const nextEmail = typeof input.email === "string" ? input.email : undefined;
    const changesEmail =
      nextEmail !== undefined && normalizeEmail(nextEmail) !== normalizeEmail(account.email);

    if (changesEmail) {
      verification.assertCode("email-change", nextEmail, input.code);
    }

    const user = accounts.updateProfile(account.id, request.body);
    if (changesEmail) {
      verification.clear("email-change", nextEmail);
    }
    return { user };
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

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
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
        .header("WWW-Authenticate", 'Bearer realm="lpservice"')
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
