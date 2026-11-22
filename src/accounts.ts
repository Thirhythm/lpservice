import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashPassword, verifyPassword } from "./password.js";
import {
  isValidEmail,
  isValidPassword,
  isValidUsername,
  normalizeEmail,
  normalizeUsername,
} from "./validation.js";

export const CONFIG_MAX_BYTES = 1024 * 1024;

const SCHEMA_VERSION = 1;
const TOKEN_BYTES = 32;

export type AccountRole = "admin" | "reviewer" | "user";
export type AccountStatus = "active" | "disabled";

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
  dbPath: string;
  adminEmails: ReadonlySet<string>;
  tokenTtlDays: number;
  now?: () => Date;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  email_lower TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'reviewer', 'user')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS configs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export class AccountService {
  private readonly db: DatabaseSync;
  private readonly adminEmails: ReadonlySet<string>;
  private readonly tokenTtlMs: number;
  private readonly now: () => Date;

  constructor(options: AccountServiceOptions) {
    this.adminEmails = options.adminEmails;
    this.tokenTtlMs = options.tokenTtlDays * 86_400_000;
    this.now = options.now ?? (() => new Date());

    if (options.dbPath !== ":memory:") {
      mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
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
    const role: AccountRole = this.adminEmails.has(emailLower) ? "admin" : "user";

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

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as unknown as
      | { user_version: number }
      | undefined;
    const current = row?.user_version ?? 0;
    if (current > SCHEMA_VERSION) {
      throw new Error(
        `account database schema version ${current} is newer than supported version ${SCHEMA_VERSION}`,
      );
    }
    this.db.exec(SCHEMA);
    if (current < SCHEMA_VERSION) {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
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

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
