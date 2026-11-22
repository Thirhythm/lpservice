import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createAccountGuard } from "./account-routes.js";
import type { AccountService, AccountUser } from "./accounts.js";
import { MAIL_BODY_LIMIT, type MailService } from "./mails.js";

export function registerMailRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  mails: MailService,
): void {
  const guard = createAccountGuard(accounts);
  const adminGuard = [guard, requireAdmin];

  app.get("/api/mails", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = request.account as AccountUser;
    return { mails: mails.listForUser(user.id) };
  });

  app.post("/api/mails/:id/read", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = request.account as AccountUser;
    const mailId = (request.params as { id: string }).id;
    const result = mails.markRead(user.id, mailId);
    return { ok: true, readAt: result.readAt };
  });

  app.delete("/api/mails/:id", { preHandler: guard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = request.account as AccountUser;
    const mailId = (request.params as { id: string }).id;
    mails.deleteForUser(user.id, mailId);
    return { ok: true };
  });

  app.post(
    "/api/admin/mails",
    { preHandler: adminGuard, bodyLimit: MAIL_BODY_LIMIT },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return reply.code(201).send({ mail: mails.create(request.body) });
    },
  );

  app.get("/api/admin/mails", { preHandler: adminGuard }, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return { mails: mails.listAdmin() };
  });

  app.patch(
    "/api/admin/mails/:id",
    { preHandler: adminGuard, bodyLimit: MAIL_BODY_LIMIT },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const mailId = (request.params as { id: string }).id;
      return { mail: mails.update(mailId, request.body) };
    },
  );

  app.delete("/api/admin/mails/:id", { preHandler: adminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const mailId = (request.params as { id: string }).id;
    mails.delete(mailId);
    return { ok: true };
  });
}

async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.account?.role !== "admin") {
    await reply
      .code(403)
      .send({ error: "forbidden", message: "admin role required" });
  }
}
