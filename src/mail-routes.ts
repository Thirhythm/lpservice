import type { FastifyInstance } from "fastify";
import { createAccountGuard, requireRole } from "./account-routes.js";
import type { AccountService, AccountUser } from "./accounts.js";
import { MAIL_BODY_LIMIT, type MailActor, type MailService } from "./mails.js";
import type { ServiceStateStore } from "./service-state.js";

export function registerMailRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  mails: MailService,
  serviceState: ServiceStateStore,
): void {
  const guard = createAccountGuard(accounts, serviceState);
  const adminGuard = [guard, requireRole("admin")];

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
      const user = request.account as MailActor;
      return reply.code(201).send({ mail: mails.create(request.body, user.id) });
    },
  );

  app.get("/api/admin/mails", { preHandler: adminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return { mails: mails.listAdmin(request.account as MailActor) };
  });

  app.patch(
    "/api/admin/mails/:id",
    { preHandler: adminGuard, bodyLimit: MAIL_BODY_LIMIT },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const mailId = (request.params as { id: string }).id;
      return { mail: mails.update(mailId, request.body, request.account as MailActor) };
    },
  );

  app.delete("/api/admin/mails/:id", { preHandler: adminGuard }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const mailId = (request.params as { id: string }).id;
    mails.delete(mailId, request.account as MailActor);
    return { ok: true };
  });
}
