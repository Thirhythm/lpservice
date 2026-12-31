import type { FastifyInstance } from "fastify";
import type { AccountRole, AccountService, AccountUser } from "./accounts.js";
import { actorFromUser, NOOP_AUDIT, type AuditTrail } from "./audit.js";
import { sessionAccess } from "./auth.js";
import {
  banBodySchema,
  idParamsSchema,
  okSchema,
  profileBodySchema,
  userResponseSchema,
  usersListSchema,
  usersQuerySchema,
} from "./schemas.js";

const ADMIN_ACCESS = sessionAccess({ minRole: "admin" });
const PROFILE_FIELDS = ["username", "email", "password"] as const;

interface UsersQuery {
  q?: string;
  search?: string;
  role?: AccountRole;
  page?: number;
  perPage?: number;
}

export function registerAdminUserRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  audit: AuditTrail = NOOP_AUDIT,
): void {
  app.get(
    "/api/admin/users",
    {
      config: { access: ADMIN_ACCESS },
      schema: {
        querystring: usersQuerySchema,
        response: { 200: usersListSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const query = request.query as UsersQuery;
      return accounts.listUsers({
        search: query.search ?? query.q,
        role: query.role,
        page: query.page ?? 1,
        perPage: query.perPage ?? 50,
      });
    },
  );

  app.patch(
    "/api/admin/users/:id/ban",
    {
      config: { access: ADMIN_ACCESS },
      schema: {
        params: idParamsSchema,
        body: banBodySchema,
        response: { 200: userResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const userId = (request.params as { id: string }).id;
      const user = accounts.banUser(actor, userId, request.body);
      audit.record({
        actor: actorFromUser(actor),
        action: "user.ban",
        targetType: "user",
        targetId: userId,
        outcome: "success",
        detail: `durationDays=${banDurationDetail(request.body)}`,
        ip: request.ip,
      });
      return { user };
    },
  );

  app.patch(
    "/api/admin/users/:id/unban",
    {
      config: { access: ADMIN_ACCESS },
      schema: {
        params: idParamsSchema,
        response: { 200: userResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const userId = (request.params as { id: string }).id;
      const user = accounts.unbanUser(actor, userId);
      audit.record({
        actor: actorFromUser(actor),
        action: "user.unban",
        targetType: "user",
        targetId: userId,
        outcome: "success",
        ip: request.ip,
      });
      return { user };
    },
  );

  app.patch(
    "/api/admin/users/:id/profile",
    {
      config: { access: ADMIN_ACCESS },
      schema: {
        params: idParamsSchema,
        body: profileBodySchema,
        response: { 200: userResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const userId = (request.params as { id: string }).id;
      const user = await accounts.updateUser(actor, userId, request.body);
      audit.record({
        actor: actorFromUser(actor),
        action: "user.profile.update",
        targetType: "user",
        targetId: userId,
        outcome: "success",
        detail: `fields: ${changedProfileFields(request.body).join(",")}`,
        ip: request.ip,
      });
      return { user };
    },
  );

  app.delete(
    "/api/admin/users/:id",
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
      const userId = (request.params as { id: string }).id;
      const target = accounts.getUser(userId);
      accounts.deleteUser(actor, userId);
      audit.record({
        actor: actorFromUser(actor),
        action: "user.delete",
        targetType: "user",
        targetId: userId,
        outcome: "success",
        detail: target ? `username=${target.username}` : null,
        ip: request.ip,
      });
      return { ok: true };
    },
  );
}

function banDurationDetail(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "unknown";
  const durationDays = (body as Record<string, unknown>).durationDays;
  if (durationDays === null) return "permanent";
  if (typeof durationDays === "number") return String(durationDays);
  return "unknown";
}

function changedProfileFields(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  return PROFILE_FIELDS.filter((field) => Object.hasOwn(body, field));
}
