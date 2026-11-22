import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hashPassword, verifyPassword } from "./password.js";
import {
  hasRoleAtLeast,
  isAccountRole,
  isAssignableRole,
  type AccountRole,
} from "./roles.js";
import {
  isValidEmail,
  isValidPassword,
  isValidUsername,
  normalizeEmail,
  normalizeUsername,
} from "./validation.js";

export type { AccountRole } from "./roles.js";

export const CONFIG_MAX_BYTES = 1024 * 1024;

const TOKEN_BYTES = 32;

export type AccountStatus = "active" | "disabled";

export function isAccountStatus(value: unknown): value is AccountStatus {
  return value === "active" || value === "disabled";
}

export interface AccountUser {
  id: string;
  username: string;
  email: string;
  role: AccountRole;
  status: AccountStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SessionResult {
  token: string;
  expiresAt: string;
  user: AccountUser;
}

export interface ConfigDocument {
  version: number;
  config: unknown;
  updatedAt: string | null;
}

export interface AccountServiceOptions {
  db: DatabaseSync;
  adminEmails: ReadonlySet<string>;
  superAdminEmails: ReadonlySet<string>;
  tokenTtlDays: number;
  now?: () => Date;
}

export interface ListUsersParams {
  search?: string;
  role?: AccountRole;
  page: number;
  perPage: number;
}

export interface ListUsersResult {
  users: AccountUser[];
  total: number;
  page: number;
  perPage: number;
}

export class AccountError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AccountError";
  }
}

interface UserRow {
  id: string;
  username: string;
  email: string;
  role: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface LoginUserRow extends UserRow {
  password_hash: string;
}

interface SessionUserRow extends UserRow {
  expires_at: string;
}

interface ConfigRow {
  version: number;
  data: string;
  updated_at: string;
}

export class AccountService {
  private readonly db: DatabaseSync;
  private readonly adminEmails: ReadonlySet<string>;
  private readonly superAdminEmails: ReadonlySet<string>;
  private readonly tokenTtlMs: number;
  private readonly now: () => Date;

  constructor(options: AccountServiceOptions) {
    this.db = options.db;
    this.adminEmails = options.adminEmails;
    this.superAdminEmails = options.superAdminEmails;
    this.tokenTtlMs = options.tokenTtlDays * 86_400_000;
    this.now = options.now ?? (() => new Date());
  }

  async register(body: unknown): Promise<SessionResult> {
    const input = requireObject(body);
    const username = requireString(input.username, "username").trim();
    if (!isValidUsername(username)) {
      throw new AccountError(
        400,
        "invalid_username",
        "username must be 3-32 characters of letters, digits or underscore",
      );
    }
    const email = requireString(input.email, "email").trim();
    if (!isValidEmail(email)) {
      throw new AccountError(400, "invalid_email", "email is not a valid address");
    }
    const password = requireString(input.password, "password");
    if (!isValidPassword(password)) {
      throw new AccountError(
        400,
        "invalid_password",
        "password must be 8-256 characters",
      );
    }

    const usernameLower = normalizeUsername(username);
    const emailLower = normalizeEmail(email);
    if (this.findUserId("username_lower", usernameLower)) {
      throw new AccountError(409, "account_exists", "username is already taken");
    }
    if (this.findUserId("email_lower", emailLower)) {
      throw new AccountError(409, "account_exists", "email is already registered");
    }

    const passwordHash = await hashPassword(password);
    const id = randomUUID();
    const timestamp = this.now().toISOString();
    const role: AccountRole = this.superAdminEmails.has(emailLower)
      ? "superadmin"
      : this.adminEmails.has(emailLower)
        ? "admin"
        : "user";

    try {
      this.db
        .prepare(
          `INSERT INTO users
             (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(id, username, usernameLower, email, emailLower, passwordHash, role, timestamp, timestamp);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountError(409, "account_exists", "username or email is already registered");
      }
      throw error;
    }

    return this.issueSession(this.getUserById(id));
  }

  async login(body: unknown): Promise<SessionResult> {
    const input = requireObject(body);
    const identifier = requireString(input.identifier, "identifier").trim();
    const password = requireString(input.password, "password");
    if (password.length > 256) {
      throw new AccountError(401, "invalid_credentials", "invalid username/email or password");
    }

    const lower = normalizeUsername(identifier);
    const row = this.db
      .prepare(
        `SELECT id, username, email, password_hash, role, status, created_at, updated_at
           FROM users
          WHERE username_lower = ? OR email_lower = ?
          LIMIT 1`,
      )
      .get(lower, lower) as unknown as LoginUserRow | undefined;

    if (!row) {
      // Keep the response time comparable to a real password check.
      await hashPassword(password);
      throw new AccountError(401, "invalid_credentials", "invalid username/email or password");
    }

    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) {
      throw new AccountError(401, "invalid_credentials", "invalid username/email or password");
    }
    if (row.status !== "active") {
      throw new AccountError(403, "account_disabled", "account is disabled");
    }

    return this.issueSession(toAccountUser(row));
  }

  logout(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  }

  authenticate(token: string): AccountUser | undefined {
    if (token.length < 16 || token.length > 512) return undefined;

    const tokenHash = hashToken(token);
    const row = this.db
      .prepare(
        `SELECT u.id, u.username, u.email, u.role, u.status, u.created_at, u.updated_at, s.expires_at
           FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as unknown as SessionUserRow | undefined;

    if (!row) return undefined;

    const now = this.now();
    if (row.status !== "active" || Date.parse(row.expires_at) <= now.getTime()) {
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      return undefined;
    }

    this.db
      .prepare("UPDATE sessions SET expires_at = ?, last_used_at = ? WHERE token_hash = ?")
      .run(new Date(now.getTime() + this.tokenTtlMs).toISOString(), now.toISOString(), tokenHash);

    return toAccountUser(row);
  }

  getConfig(userId: string): ConfigDocument {
    const row = this.db
      .prepare("SELECT version, data, updated_at FROM configs WHERE user_id = ?")
      .get(userId) as unknown as ConfigRow | undefined;

    if (!row) return { version: 0, config: null, updatedAt: null };
    return { version: row.version, config: JSON.parse(row.data), updatedAt: row.updated_at };
  }

  saveConfig(userId: string, body: unknown): ConfigDocument {
    const input = requireObject(body);
    const version = input.version;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
      throw new AccountError(400, "invalid_version", "version must be a non-negative integer");
    }
    if (!Object.hasOwn(input, "config")) {
      throw new AccountError(400, "invalid_config", "config is required");
    }

    const serialized = JSON.stringify(input.config);
    if (serialized === undefined) {
      throw new AccountError(400, "invalid_config", "config must be JSON-serializable");
    }
    if (Buffer.byteLength(serialized, "utf8") > CONFIG_MAX_BYTES) {
      throw new AccountError(
        413,
        "config_too_large",
        `config must not exceed ${CONFIG_MAX_BYTES} bytes`,
      );
    }

    const current = this.db
      .prepare("SELECT version FROM configs WHERE user_id = ?")
      .get(userId) as unknown as { version: number } | undefined;
    const currentVersion = current?.version ?? 0;
    if (version !== currentVersion) {
      throw new AccountError(
        409,
        "version_conflict",
        `version conflict: current version is ${currentVersion}`,
        { version: currentVersion },
      );
    }

    const nextVersion = currentVersion + 1;
    const timestamp = this.now().toISOString();
    if (current) {
      this.db
        .prepare("UPDATE configs SET version = ?, data = ?, updated_at = ? WHERE user_id = ?")
        .run(nextVersion, serialized, timestamp, userId);
    } else {
      this.db
        .prepare("INSERT INTO configs (user_id, version, data, updated_at) VALUES (?, ?, ?, ?)")
        .run(userId, nextVersion, serialized, timestamp);
    }

    return { version: nextVersion, config: input.config, updatedAt: timestamp };
  }

  updateProfile(userId: string, body: unknown): AccountUser {
    const input = requireObject(body);
    const hasUsername = Object.hasOwn(input, "username");
    const hasEmail = Object.hasOwn(input, "email");
    if (!hasUsername && !hasEmail) {
      throw new AccountError(400, "invalid_input", "username or email is required");
    }

    const assignments: string[] = [];
    const values: string[] = [];
    if (hasUsername) {
      const username = requireString(input.username, "username").trim();
      if (!isValidUsername(username)) {
        throw new AccountError(
          400,
          "invalid_username",
          "username must be 3-32 characters of letters, digits or underscore",
        );
      }
      const usernameLower = normalizeUsername(username);
      const existing = this.findUserId("username_lower", usernameLower);
      if (existing && existing !== userId) {
        throw new AccountError(409, "account_exists", "username is already taken");
      }
      assignments.push("username = ?", "username_lower = ?");
      values.push(username, usernameLower);
    }
    if (hasEmail) {
      const email = requireString(input.email, "email").trim();
      if (!isValidEmail(email)) {
        throw new AccountError(400, "invalid_email", "email is not a valid address");
      }
      const emailLower = normalizeEmail(email);
      const existing = this.findUserId("email_lower", emailLower);
      if (existing && existing !== userId) {
        throw new AccountError(409, "account_exists", "email is already registered");
      }
      assignments.push("email = ?", "email_lower = ?");
      values.push(email, emailLower);
    }

    assignments.push("updated_at = ?");
    values.push(this.now().toISOString(), userId);
    try {
      this.db
        .prepare(`UPDATE users SET ${assignments.join(", ")} WHERE id = ?`)
        .run(...values);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountError(409, "account_exists", "username or email is already registered");
      }
      throw error;
    }

    return this.getUserById(userId);
  }

  async changePassword(userId: string, currentToken: string, body: unknown): Promise<void> {
    const input = requireObject(body);
    const currentPassword = requireString(input.currentPassword, "currentPassword");
    const newPassword = requireString(input.newPassword, "newPassword");
    if (currentPassword.length > 256) {
      throw new AccountError(
        400,
        "invalid_current_password",
        "current password is incorrect",
      );
    }
    if (!isValidPassword(newPassword)) {
      throw new AccountError(
        400,
        "invalid_password",
        "new password must be 8-256 characters",
      );
    }

    const row = this.db
      .prepare("SELECT password_hash FROM users WHERE id = ?")
      .get(userId) as unknown as { password_hash: string } | undefined;
    if (!row) throw new AccountError(404, "user_not_found", "user not found");

    const valid = await verifyPassword(currentPassword, row.password_hash);
    if (!valid) {
      throw new AccountError(
        400,
        "invalid_current_password",
        "current password is incorrect",
      );
    }

    const passwordHash = await hashPassword(newPassword);
    this.db
      .prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
      .run(passwordHash, this.now().toISOString(), userId);
    this.db
      .prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
      .run(userId, hashToken(currentToken));
  }

  listUsers(params: ListUsersParams): ListUsersResult {
    const page = requirePageNumber(params.page, "page", Number.MAX_SAFE_INTEGER);
    const perPage = requirePageNumber(params.perPage, "perPage", 200);
    const search = params.search?.trim();
    if (search !== undefined && search.length > 128) {
      throw new AccountError(400, "invalid_input", "search must not exceed 128 characters");
    }
    if (params.role !== undefined && !isAccountRole(params.role)) {
      throw new AccountError(
        400,
        "invalid_role",
        "role must be superadmin, admin, reviewer or user",
      );
    }

    const conditions: string[] = [];
    const values: string[] = [];
    if (search) {
      const pattern = `%${escapeLike(search.toLowerCase())}%`;
      conditions.push(
        "(username_lower LIKE ? ESCAPE '\\' OR email_lower LIKE ? ESCAPE '\\')",
      );
      values.push(pattern, pattern);
    }
    if (params.role !== undefined) {
      conditions.push("role = ?");
      values.push(params.role);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM users ${where}`)
      .get(...values) as unknown as { count: number };
    const rows = this.db
      .prepare(
        `SELECT id, username, email, role, status, created_at, updated_at
           FROM users ${where}
          ORDER BY username_lower
          LIMIT ? OFFSET ?`,
      )
      .all(...values, perPage, (page - 1) * perPage) as unknown as UserRow[];

    return {
      users: rows.map(toAccountUser),
      total: totalRow.count,
      page,
      perPage,
    };
  }

  countUsers(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM users")
      .get() as unknown as { count: number };
    return row.count;
  }

  setStatus(actor: AccountUser, targetId: string, body: unknown): AccountUser {
    const input = requireObject(body);
    if (!isAccountStatus(input.status)) {
      throw new AccountError(400, "invalid_status", 'status must be "active" or "disabled"');
    }

    const target = this.db
      .prepare("SELECT id, role FROM users WHERE id = ?")
      .get(targetId) as unknown as { id: string; role: string } | undefined;
    if (!target) throw new AccountError(404, "user_not_found", "user not found");
    this.ensureCanManageAccount(actor, target);

    this.db
      .prepare("UPDATE users SET status = ?, updated_at = ? WHERE id = ?")
      .run(input.status, this.now().toISOString(), targetId);
    if (input.status === "disabled") {
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(targetId);
    }
    return this.getUserById(targetId);
  }

  deleteUser(actor: AccountUser, targetId: string): void {
    const target = this.db
      .prepare("SELECT id, role FROM users WHERE id = ?")
      .get(targetId) as unknown as { id: string; role: string } | undefined;
    if (!target) throw new AccountError(404, "user_not_found", "user not found");
    this.ensureCanManageAccount(actor, target);
    this.db.prepare("DELETE FROM users WHERE id = ?").run(targetId);
  }

  setRole(targetId: string, body: unknown): AccountUser {
    const input = requireObject(body);
    if (!isAssignableRole(input.role)) {
      throw new AccountError(
        400,
        "invalid_role",
        "role must be user, reviewer or admin",
      );
    }
    const target = this.db
      .prepare("SELECT id, role FROM users WHERE id = ?")
      .get(targetId) as unknown as { id: string; role: string } | undefined;
    if (!target) throw new AccountError(404, "user_not_found", "user not found");
    if (target.role === "superadmin") {
      throw new AccountError(
        403,
        "forbidden",
        "superadministrator roles cannot be changed",
      );
    }

    this.db
      .prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?")
      .run(input.role, this.now().toISOString(), targetId);
    return this.getUserById(targetId);
  }

  private ensureCanManageAccount(
    actor: AccountUser,
    target: { id: string; role: string },
  ): void {
    if (!hasRoleAtLeast(actor.role, "admin")) {
      throw new AccountError(403, "forbidden", "administrator role or higher required");
    }
    if (target.id === actor.id) {
      throw new AccountError(403, "forbidden", "you cannot modify your own account");
    }
    if (target.role === "superadmin") {
      throw new AccountError(403, "forbidden", "superadministrator accounts cannot be modified");
    }
    if (actor.role === "admin" && target.role !== "user") {
      throw new AccountError(403, "forbidden", "administrators can only manage user accounts");
    }
  }

  private findUserId(column: "username_lower" | "email_lower", value: string): string | undefined {
    const row = this.db
      .prepare(`SELECT id FROM users WHERE ${column} = ?`)
      .get(value) as unknown as { id: string } | undefined;
    return row?.id;
  }

  private getUserById(id: string): AccountUser {
    const row = this.db
      .prepare("SELECT id, username, email, role, status, created_at, updated_at FROM users WHERE id = ?")
      .get(id) as unknown as UserRow | undefined;
    if (!row) throw new Error(`user ${id} disappeared after creation`);
    return toAccountUser(row);
  }

  private issueSession(user: AccountUser): SessionResult {
    const now = this.now();
    const timestamp = now.toISOString();
    this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(timestamp);

    const token = randomBytes(TOKEN_BYTES).toString("base64url");
    const expiresAt = new Date(now.getTime() + this.tokenTtlMs).toISOString();
    this.db
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(hashToken(token), user.id, timestamp, expiresAt, timestamp);

    return { token, expiresAt, user };
  }
}

function toAccountUser(row: UserRow): AccountUser {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    role: row.role as AccountRole,
    status: row.status as AccountStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AccountError(400, "invalid_input", "request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new AccountError(400, "invalid_input", `${field} is required`);
  }
  return value;
}

function requirePageNumber(value: number, field: string, max: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new AccountError(
      400,
      "invalid_input",
      `${field} must be an integer between 1 and ${max}`,
    );
  }
  return value;
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
