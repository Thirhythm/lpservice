import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MailSender } from "./email.js";
import { AppError } from "./errors.js";
import {
  ALLOWED_EMAIL_DOMAINS,
  isAllowedEmailDomain,
  isValidEmail,
  normalizeEmail,
} from "./validation.js";

export type VerificationPurpose = "register" | "reset" | "email-change";

export const CODE_LENGTH = 6;
export const CODE_TTL_MINUTES = 10;
export const RESEND_INTERVAL_SECONDS = 60;
export const MAX_ATTEMPTS = 5;
export const VERIFICATION_SITE_NAME = "LuoPulse Adornment Console";

const CODE_TTL_MS = CODE_TTL_MINUTES * 60_000;
const RESEND_INTERVAL_MS = RESEND_INTERVAL_SECONDS * 1000;

export interface VerificationServiceOptions {
  db: DatabaseSync;
  mail?: MailSender;
  emailExists: (email: string) => boolean;
  allowedDomains?: ReadonlySet<string>;
  secret?: string;
  now?: () => Date;
}

export interface CodeRequestResult {
  ok: true;
  retryAfterSeconds: number;
  expiresInSeconds: number;
}

export class VerificationError extends AppError {
  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(statusCode, code, message, details);
    this.name = "VerificationError";
  }
}

interface CodeRow {
  code_hash: string;
  attempts: number;
  sent_at: string;
  expires_at: string;
}

export class VerificationService {
  private readonly db: DatabaseSync;
  private readonly mail: MailSender | undefined;
  private readonly emailExists: (email: string) => boolean;
  private readonly allowedDomains: ReadonlySet<string>;
  private readonly secret: string;
  private readonly now: () => Date;

  constructor(options: VerificationServiceOptions) {
    this.db = options.db;
    this.mail = options.mail;
    this.emailExists = options.emailExists;
    this.allowedDomains = options.allowedDomains ?? ALLOWED_EMAIL_DOMAINS;
    this.secret = options.secret ?? randomBytes(32).toString("hex");
    this.now = options.now ?? (() => new Date());
  }

  get configured(): boolean {
    return this.mail?.configured === true;
  }

  async requestRegistrationCode(body: unknown): Promise<CodeRequestResult> {
    this.ensureConfigured();
    const email = normalizeEmail(requireEmail(body));

    if (!isAllowedEmailDomain(email, this.allowedDomains)) {
      throw new VerificationError(
        400,
        "email_not_allowed",
        "仅支持主流邮箱提供商的地址注册",
      );
    }
    if (this.emailExists(email)) return silentResult();

    return this.issueCode("register", email);
  }

  async requestEmailChangeCode(body: unknown): Promise<CodeRequestResult> {
    this.ensureConfigured();
    const email = normalizeEmail(requireEmail(body));

    if (!isAllowedEmailDomain(email, this.allowedDomains)) {
      throw new VerificationError(
        400,
        "email_not_allowed",
        "仅支持主流邮箱提供商的地址",
      );
    }
    if (this.emailExists(email)) return silentResult();

    return this.issueCode("email-change", email);
  }

  async requestPasswordResetCode(body: unknown): Promise<CodeRequestResult> {
    this.ensureConfigured();
    const email = normalizeEmail(requireEmail(body));

    // Do not reveal whether an address is registered.
    if (!this.emailExists(email)) return silentResult();

    return this.issueCode("reset", email);
  }

  assertCode(purpose: VerificationPurpose, email: string, code: unknown): string {
    if (typeof code !== "string" || !new RegExp(`^\\d{${CODE_LENGTH}}$`).test(code.trim())) {
      throw new VerificationError(400, "invalid_code", "验证码格式不正确");
    }
    const emailLower = normalizeEmail(email);
    const now = this.now();

    const row = this.db
      .prepare(
        `SELECT code_hash, attempts, sent_at, expires_at
           FROM verification_codes
          WHERE email_lower = ? AND purpose = ?`,
      )
      .get(emailLower, purpose) as unknown as CodeRow | undefined;

    if (!row) {
      throw new VerificationError(400, "code_not_found", "验证码不存在或已过期");
    }
    if (Date.parse(row.expires_at) <= now.getTime()) {
      this.clear(purpose, emailLower);
      throw new VerificationError(400, "code_expired", "验证码已过期，请重新获取");
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      this.clear(purpose, emailLower);
      throw new VerificationError(429, "too_many_attempts", "尝试次数过多，请重新获取验证码");
    }

    if (!hashesEqual(this.hashCode(emailLower, purpose, code.trim()), row.code_hash)) {
      const attempts = row.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        this.clear(purpose, emailLower);
        throw new VerificationError(429, "too_many_attempts", "尝试次数过多，请重新获取验证码");
      }
      this.db
        .prepare(
          "UPDATE verification_codes SET attempts = ? WHERE email_lower = ? AND purpose = ?",
        )
        .run(attempts, emailLower, purpose);
      throw new VerificationError(400, "invalid_code", "验证码不正确", {
        remainingAttempts: MAX_ATTEMPTS - attempts,
      });
    }

    return emailLower;
  }

  clear(purpose: VerificationPurpose, email: string): void {
    this.db
      .prepare("DELETE FROM verification_codes WHERE email_lower = ? AND purpose = ?")
      .run(normalizeEmail(email), purpose);
  }

  private async issueCode(
    purpose: VerificationPurpose,
    emailLower: string,
  ): Promise<CodeRequestResult> {
    const now = this.now();
    this.purgeExpired(now);

    const existing = this.db
      .prepare(
        "SELECT sent_at FROM verification_codes WHERE email_lower = ? AND purpose = ?",
      )
      .get(emailLower, purpose) as unknown as { sent_at: string } | undefined;

    if (existing) {
      const elapsed = now.getTime() - Date.parse(existing.sent_at);
      if (elapsed < RESEND_INTERVAL_MS) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((RESEND_INTERVAL_MS - elapsed) / 1000),
        );
        throw new VerificationError(
          429,
          "code_throttled",
          `请 ${retryAfterSeconds} 秒后再获取验证码`,
          { retryAfterSeconds },
        );
      }
    }

    const code = generateCode();
    const sentAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString();

    this.db
      .prepare(
        `INSERT INTO verification_codes
           (email_lower, purpose, code_hash, attempts, sent_at, expires_at)
         VALUES (?, ?, ?, 0, ?, ?)
         ON CONFLICT(email_lower, purpose)
         DO UPDATE SET code_hash = excluded.code_hash, attempts = 0,
                       sent_at = excluded.sent_at, expires_at = excluded.expires_at`,
      )
      .run(emailLower, purpose, this.hashCode(emailLower, purpose, code), sentAt, expiresAt);

    try {
      await this.mail?.sendVerificationCode({
        to: emailLower,
        code,
        purpose,
        minutes: CODE_TTL_MINUTES,
        siteName: VERIFICATION_SITE_NAME,
      });
    } catch {
      this.clear(purpose, emailLower);
      throw new VerificationError(502, "mail_send_failed", "验证码发送失败，请稍后重试");
    }

    return {
      ok: true,
      retryAfterSeconds: RESEND_INTERVAL_SECONDS,
      expiresInSeconds: CODE_TTL_MINUTES * 60,
    };
  }

  private ensureConfigured(): void {
    if (!this.configured) {
      throw new VerificationError(503, "mail_not_configured", "邮件服务未配置");
    }
  }

  private hashCode(emailLower: string, purpose: VerificationPurpose, code: string): string {
    return createHmac("sha256", this.secret)
      .update(`${emailLower}:${purpose}:${code}`)
      .digest("hex");
  }

  private purgeExpired(reference: Date): void {
    this.db
      .prepare("DELETE FROM verification_codes WHERE expires_at <= ?")
      .run(reference.toISOString());
  }
}

function requireEmail(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new VerificationError(400, "invalid_input", "请求内容必须是 JSON 对象");
  }
  const email = (body as Record<string, unknown>).email;
  if (typeof email !== "string" || email.trim() === "") {
    throw new VerificationError(400, "invalid_input", "email 不能为空");
  }
  const trimmed = email.trim();
  if (!isValidEmail(trimmed)) {
    throw new VerificationError(400, "invalid_email", "邮箱地址格式不正确");
  }
  return trimmed;
}

function silentResult(): CodeRequestResult {
  return {
    ok: true,
    retryAfterSeconds: RESEND_INTERVAL_SECONDS,
    expiresInSeconds: CODE_TTL_MINUTES * 60,
  };
}

function generateCode(): string {
  return randomInt(0, 10 ** CODE_LENGTH)
    .toString()
    .padStart(CODE_LENGTH, "0");
}

function hashesEqual(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, "hex");
  const right = Buffer.from(expected, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}
