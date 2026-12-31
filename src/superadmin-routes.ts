import type { FastifyInstance } from "fastify";
import type { AccountRole, AccountService, AccountUser } from "./accounts.js";
import {
  actorFromUser,
  NOOP_AUDIT,
  type AuditOutcome,
  type AuditTrail,
} from "./audit.js";
import { sessionAccess } from "./auth.js";
import {
  auditLogsQuerySchema,
  auditLogsResponseSchema,
  idParamsSchema,
  roleBodySchema,
  serviceModeBodySchema,
  serviceStateSchema,
  userResponseSchema,
  usersListSchema,
  usersQuerySchema,
} from "./schemas.js";
import type { ServiceMode, ServiceStateStore } from "./service-state.js";

const SUPERADMIN_ACCESS = sessionAccess({ minRole: "superadmin" });

interface UsersQuery {
  q?: string;
  search?: string;
  role?: AccountRole;
  page?: number;
  perPage?: number;
}

interface AuditLogsQuery {
  page?: number;
  perPage?: number;
  action?: string;
  actor?: string;
  outcome?: AuditOutcome;
}

export function registerSuperAdminRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  serviceState: ServiceStateStore,
  audit: AuditTrail = NOOP_AUDIT,
): void {
  app.get(
    "/api/superadmin/users",
    {
      config: { access: SUPERADMIN_ACCESS },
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
    "/api/superadmin/users/:id/role",
    {
      config: { access: SUPERADMIN_ACCESS },
      schema: {
        params: idParamsSchema,
        body: roleBodySchema,
        response: { 200: userResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = request.account as AccountUser;
      const userId = (request.params as { id: string }).id;
      const previous = accounts.getUser(userId);
      const user = accounts.setRole(userId, request.body, actor.id);
      audit.record({
        actor: actorFromUser(actor),
        action: "user.role.set",
        targetType: "user",
        targetId: userId,
        outcome: "success",
        detail: `${previous?.role ?? "unknown"} -> ${user.role}`,
        ip: request.ip,
      });
      return { user };
    },
  );

  app.get(
    "/api/superadmin/audit-logs",
    {
      config: { access: SUPERADMIN_ACCESS },
      schema: {
        querystring: auditLogsQuerySchema,
        response: { 200: auditLogsResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const query = request.query as AuditLogsQuery;
      return audit.list({
        page: query.page ?? 1,
        perPage: query.perPage ?? 50,
        action: query.action?.trim() || undefined,
        actor: query.actor?.trim() || undefined,
        outcome: query.outcome,
      });
    },
  );

  app.get(
    "/api/superadmin/service-state",
    {
      config: { access: SUPERADMIN_ACCESS },
      schema: { response: { 200: serviceStateSchema } },
    },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      return serviceState.get();
    },
  );

  app.put(
    "/api/superadmin/service-state",
    {
      config: { access: SUPERADMIN_ACCESS },
      schema: {
        body: serviceModeBodySchema,
        response: { 200: serviceStateSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const { mode } = request.body as { mode: ServiceMode };
      const state = serviceState.setMode(mode);
      const actor = request.account as AccountUser;
      audit.record({
        actor: actorFromUser(actor),
        action: "service.mode.set",
        targetType: "service",
        targetId: null,
        outcome: "success",
        detail: `mode=${state.mode}`,
        ip: request.ip,
      });
      return state;
    },
  );
}
