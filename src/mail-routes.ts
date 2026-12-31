import type { FastifyInstance } from "fastify";
import type { AccountUser } from "./accounts.js";
import { actorFromUser, NOOP_AUDIT, type AuditTrail } from "./audit.js";
import { sessionAccess } from "./auth.js";
import {
  MAIL_BODY_LIMIT,
  type MailActor,
  type MailService,
} from "./mails.js";
import {
  adminMailListResponseSchema,
  adminMailResponseSchema,
  idParamsSchema,
  mailCreateBodySchema,
  mailListQuerySchema,
  mailReadResponseSchema,
  mailUpdateBodySchema,
  okSchema,
  userMailsResponseSchema,
} from "./schemas.js";

const USER_ACCESS = sessionAccess();
const ADMIN_ACCESS = sessionAccess({ minRole: "admin" });
const DEFAULT_PAGE = 1;
const DEFAULT_PER_PAGE = 50;
const MAIL_UPDATE_FIELDS = ["title", "content", "sender", "pinned"] as const;

export function registerMailRoutes(
  app: FastifyInstance,
  mails: MailService,
  audit: AuditTrail = NOOP_AUDIT,
): void {
  app.get(
    "/api/mails",
    {
      config: { access: USER_ACCESS },
      schema: {
        querystring: mailListQuerySchema,
        response: { 200: userMailsResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const user = request.account as AccountUser;
      const query = (request.query ?? {}) as { page?: number; perPage?: number };
      if (query.page === undefined && query.perPage === undefined) {
        const all = mails.listForUser(user.id);
        return { mails: all, total: all.length };
      }
      const page = query.page ?? DEFAULT_PAGE;
      const perPage = query.perPage ?? DEFAULT_PER_PAGE;
      const result = mails.listForUserPage(user.id, page, perPage);
      return { mails: result.mails, total: result.total, page, perPage };
    },
  );

  app.post(
    "/api/mails/:id/read",
    {
      config: { access: USER_ACCESS },
      schema: {
        params: idParamsSchema,
        response: { 200: mailReadResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const user = request.account as AccountUser;
      const mailId = (request.params as { id: string }).id;
      const result = mails.markRead(user.id, mailId);
      return { ok: true, readAt: result.readAt };
    },
  );

  app.delete(
    "/api/mails/:id",
    {
      config: { access: USER_ACCESS },
      schema: {
        params: idParamsSchema,
        response: { 200: okSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const user = request.account as AccountUser;
      const mailId = (request.params as { id: string }).id;
      mails.deleteForUser(user.id, mailId);
      return { ok: true };
    },
  );

  app.post(
    "/api/admin/mails",
    {
      config: { access: ADMIN_ACCESS },
      bodyLimit: MAIL_BODY_LIMIT,
      schema: {
        body: mailCreateBodySchema,
        response: { 201: adminMailResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const mail = mails.create(request.body, actor.id);
      audit.record({
        actor: actorFromUser(actor),
        action: "mail.create",
        targetType: "mail",
        targetId: mail.id,
        outcome: "success",
        detail: `audience=${mail.audience}, pinned=${mail.pinned}`,
        ip: request.ip,
      });
      return reply.code(201).send({ mail });
    },
  );

  app.get(
    "/api/admin/mails",
    {
      config: { access: ADMIN_ACCESS },
      schema: { response: { 200: adminMailListResponseSchema } },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return { mails: mails.listAdmin(request.account as MailActor) };
    },
  );

  app.patch(
    "/api/admin/mails/:id",
    {
      config: { access: ADMIN_ACCESS },
      bodyLimit: MAIL_BODY_LIMIT,
      schema: {
        params: idParamsSchema,
        body: mailUpdateBodySchema,
        response: { 200: adminMailResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const mailId = (request.params as { id: string }).id;
      const mail = mails.update(mailId, request.body, actor);
      audit.record({
        actor: actorFromUser(actor),
        action: "mail.update",
        targetType: "mail",
        targetId: mailId,
        outcome: "success",
        detail: `fields: ${changedMailFields(request.body).join(",")}`,
        ip: request.ip,
      });
      return { mail };
    },
  );

  app.delete(
    "/api/admin/mails/:id",
    {
      config: { access: ADMIN_ACCESS },
      schema: {
        params: idParamsSchema,
        response: { 200: okSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const mailId = (request.params as { id: string }).id;
      mails.delete(mailId, actor);
      audit.record({
        actor: actorFromUser(actor),
        action: "mail.delete",
        targetType: "mail",
        targetId: mailId,
        outcome: "success",
        ip: request.ip,
      });
      return { ok: true };
    },
  );
}

function changedMailFields(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  return MAIL_UPDATE_FIELDS.filter((field) => Object.hasOwn(body, field));
}
