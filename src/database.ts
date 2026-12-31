import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 7;

const USERS_COLUMNS = `
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  email_lower TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('superadmin', 'admin', 'reviewer', 'user')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  banned_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
`;

const VERIFICATION_CODES_TABLE = `
CREATE TABLE IF NOT EXISTS verification_codes (
  email_lower TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'reset', 'email-change')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (email_lower, purpose)
);
`;

const VERIFICATION_CODES_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_verification_expires ON verification_codes(expires_at);";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (${USERS_COLUMNS});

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

CREATE TABLE IF NOT EXISTS mails (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  sender TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  audience TEXT NOT NULL CHECK (audience IN ('all', 'users')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mails_expires ON mails(expires_at);

CREATE TABLE IF NOT EXISTS mail_recipients (
  mail_id TEXT NOT NULL REFERENCES mails(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (mail_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_mail_recipients_user ON mail_recipients(user_id);

CREATE TABLE IF NOT EXISTS mail_states (
  mail_id TEXT NOT NULL REFERENCES mails(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at TEXT,
  deleted_at TEXT,
  PRIMARY KEY (mail_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_mail_states_user ON mail_states(user_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS charts (
  path TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  creator TEXT NOT NULL,
  creator_lower TEXT NOT NULL,
  size INTEGER NOT NULL,
  modified TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'published')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_charts_creator ON charts(creator_lower);

${VERIFICATION_CODES_TABLE}
${VERIFICATION_CODES_INDEX}
`;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as unknown as
    | { user_version: number }
    | undefined;
  const current = row?.user_version ?? 0;
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `database schema version ${current} is newer than supported version ${SCHEMA_VERSION}`,
    );
  }
  rebuildUsersForSuperAdmin(db);
  db.exec(SCHEMA);
  addMailCreatorColumn(db);
  addUserBannedUntilColumn(db);
  addEmailChangeVerificationPurpose(db);
  if (current < SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
}

function rebuildUsersForSuperAdmin(db: DatabaseSync): void {
  const existing = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'")
    .get() as unknown as { sql: string } | undefined;
  if (!existing || existing.sql.includes("'superadmin'")) return;

  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("DROP TABLE IF EXISTS users_v3");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE users_v3 (${USERS_COLUMNS})`);
      db.exec(
        `INSERT INTO users_v3
           (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
         SELECT
           id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at
           FROM users`,
      );
      db.exec("DROP TABLE users");
      db.exec("ALTER TABLE users_v3 RENAME TO users");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function addUserBannedUntilColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(users)").all() as unknown as Array<{
    name: string;
  }>;
  if (columns.length === 0) return;
  if (columns.some((column) => column.name === "banned_until")) return;
  db.exec("ALTER TABLE users ADD COLUMN banned_until TEXT");
}

function addEmailChangeVerificationPurpose(db: DatabaseSync): void {
  const existing = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'verification_codes'",
    )
    .get() as unknown as { sql: string } | undefined;
  if (!existing || existing.sql.includes("'email-change'")) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DROP INDEX IF EXISTS idx_verification_expires");
    db.exec("ALTER TABLE verification_codes RENAME TO verification_codes_v5");
    db.exec(VERIFICATION_CODES_TABLE);
    db.exec(
      `INSERT INTO verification_codes
         (email_lower, purpose, code_hash, attempts, sent_at, expires_at)
       SELECT email_lower, purpose, code_hash, attempts, sent_at, expires_at
         FROM verification_codes_v5`,
    );
    db.exec("DROP TABLE verification_codes_v5");
    db.exec(VERIFICATION_CODES_INDEX);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function addMailCreatorColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(mails)").all() as unknown as Array<{
    name: string;
  }>;
  if (columns.length === 0) return;
  if (columns.some((column) => column.name === "created_by")) return;
  db.exec(
    "ALTER TABLE mails ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL",
  );
}
