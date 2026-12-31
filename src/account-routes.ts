import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AccountService, AccountUser } from "./accounts.js";
import {
  actorFromUser,
  NOOP_AUDIT,
  type AuditTrail,
} from "./audit.js";
import { PUBLIC_ACCESS, sessionAccess } from "./auth.js";
import {
  appendSetCookie,
  clearedCsrfCookie,
  clearedSessionCookie,
  csrfCookie,
  newCsrfToken,
  sessionCookie,
} from "./cookies.js";
import { AppError } from "./errors.js";
import type { RateLimiter } from "./rate-limit.js";
import {
  changePasswordBodySchema,
  codeRequestResultSchema,
  configBodySchema,
  configDocumentSchema,
  emailBodySchema,
  loginBodySchema,
  okSchema,
  passwordResetBodySchema,
  registerBodySchema,
  sessionSchema,
  updateProfileBodySchema,
  userResponseSchema,
} from "./schemas.js";
import { normalizeEmail } from "./validation.js";
import type { VerificationService } from "./verification.js";

declare module "fastify" {
  interface FastifyRequest {
    account?: AccountUser;
    accountToken?: string;
  }
}

const CONFIG_BODY_LIMIT = 2 * 1024 * 1024;

export interface AccountRateLimiters {
  auth: RateLimiter;
  code: RateLimiter;
}

const SELF_ACCESS = sessionAccess({ allowUserWithoutKey: true });

export function registerAccountRoutes(
  app: FastifyInstance,
  accounts: AccountService,
  verification: VerificationService,
  limiters: AccountRateLimiters,
  audit: AuditTrail = NOOP_AUDIT,
  sessionTtlSeconds = accounts.tokenTtlSeconds(),
): void {
  const authLimit = createRateLimitHandler(limiters.auth, "auth");
  const codeLimit = createRateLimitHandler(limiters.code, "code");

  app.post(
    "/api/account/register/code",
    {
      config: { access: PUBLIC_ACCESS },
      preHandler: codeLimit,
      schema: {
        body: emailBodySchema,
        response: { 200: codeRequestResultSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return verification.requestRegistrationCode(request.body);
    },
  );

  app.post(
    "/api/account/register",
    {
      config: { access: PUBLIC_ACCESS },
      preHandler: authLimit,
      schema: {
        body: registerBodySchema,
        response: { 201: sessionSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const input = request.body as { email: string; code: string };
      verification.assertCode("register", input.email, input.code);
      const session = await accounts.register(request.body);
      verification.clear("register", input.email);
      setAuthCookies(reply, request, session.token, sessionTtlSeconds);
      return reply.code(201).send(session);
    },
  );

  app.post(
    "/api/account/password-reset/code",
    {
      config: { access: PUBLIC_ACCESS },
      preHandler: codeLimit,
      schema: {
        body: emailBodySchema,
        response: { 200: codeRequestResultSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return verification.requestPasswordResetCode(request.body);
    },
  );

  app.post(
    "/api/account/password-reset",
    {
      config: { access: PUBLIC_ACCESS },
      preHandler: authLimit,
      schema: {
        body: passwordResetBodySchema,
        response: { 200: okSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const input = request.body as { email: string; code: string; newPassword: string };
      verification.assertCode("reset", input.email, input.code);
      await accounts.resetPassword(input.email, input.newPassword);
      verification.clear("reset", input.email);
      return { ok: true };
    },
  );

  app.post(
    "/api/account/login",
    {
      config: { access: PUBLIC_ACCESS },
      preHandler: authLimit,
      schema: {
        body: loginBodySchema,
        response: { 200: sessionSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const attempted = attemptedEmail(request.body as { email: string });
      try {
        const session = await accounts.login(request.body);
        audit.record({
          actor: actorFromUser(session.user),
          action: "auth.login",
          targetType: "user",
          targetId: session.user.id,
          outcome: "success",
          ip: request.ip,
        });
        setAuthCookies(reply, request, session.token, sessionTtlSeconds);
        return session;
      } catch (error) {
        audit.record({
          actor: { id: null, username: attempted, role: null },
          action: "auth.login_failed",
          targetType: "user",
          targetId: null,
          outcome: "failure",
          detail: error instanceof AppError ? error.code : "login_failed",
          ip: request.ip,
        });
        throw error;
      }
    },
  );

  app.post(
    "/api/account/logout",
    { config: { access: SELF_ACCESS }, schema: { response: { 200: okSchema } } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const account = request.account as AccountUser;
      accounts.logout(request.accountToken as string);
      clearAuthCookies(reply, request);
      audit.record({
        actor: actorFromUser(account),
        action: "auth.logout",
        targetType: "user",
        targetId: account.id,
        outcome: "success",
        ip: request.ip,
      });
      return { ok: true };
    },
  );

  app.get(
    "/api/account/me",
    {
      config: { access: SELF_ACCESS },
      schema: { response: { 200: userResponseSchema } },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return { user: request.account };
    },
  );

  app.post(
    "/api/account/email-change/code",
    {
      config: { access: SELF_ACCESS },
      preHandler: codeLimit,
      schema: {
        body: emailBodySchema,
        response: { 200: codeRequestResultSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return verification.requestEmailChangeCode(request.body);
    },
  );

  app.patch(
    "/api/account/me",
    {
      config: { access: SELF_ACCESS },
      schema: {
        body: updateProfileBodySchema,
        response: { 200: userResponseSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const account = request.account as AccountUser;
      const input = request.body as { email?: string; code?: string };
      const nextEmail = input.email;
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
    },
  );

  app.put(
    "/api/account/password",
    {
      config: { access: SELF_ACCESS },
      schema: {
        body: changePasswordBodySchema,
        response: { 200: okSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      await accounts.changePassword(
        (request.account as AccountUser).id,
        request.accountToken as string,
        request.body,
      );
      return { ok: true };
    },
  );

  app.get(
    "/api/account/config",
    {
      config: { access: SELF_ACCESS },
      schema: { response: { 200: configDocumentSchema } },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return accounts.getConfig((request.account as AccountUser).id);
    },
  );

  app.put(
    "/api/account/config",
    {
      config: { access: SELF_ACCESS },
      bodyLimit: CONFIG_BODY_LIMIT,
      schema: {
        body: configBodySchema,
        response: { 200: configDocumentSchema },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return accounts.saveConfig((request.account as AccountUser).id, request.body);
    },
  );
}

function setAuthCookies(
  reply: FastifyReply,
  request: FastifyRequest,
  token: string,
  maxAge: number,
): void {
  const attributes = { maxAge, secure: request.protocol === "https" };
  appendSetCookie(reply, sessionCookie(token, attributes));
  appendSetCookie(reply, csrfCookie(newCsrfToken(), attributes));
}

function clearAuthCookies(reply: FastifyReply, request: FastifyRequest): void {
  const secure = request.protocol === "https";
  appendSetCookie(reply, clearedSessionCookie(secure));
  appendSetCookie(reply, clearedCsrfCookie(secure));
}

function attemptedEmail(body: { email: string }): string {
  const normalized = normalizeEmail(body.email);
  if (normalized === "") return "unknown";
  return normalized.slice(0, 254);
}

function createRateLimitHandler(limiter: RateLimiter, bucket: string) {
  return async function rateLimitGuard(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const result = limiter.check(`${bucket}:${request.ip}`);
    if (result.allowed) return;
    await reply
      .code(429)
      .header("Cache-Control", "no-store")
      .header("Retry-After", String(result.retryAfterSeconds))
      .send({ error: "rate_limited", message: "too many requests, please try again later" });
  };
}
