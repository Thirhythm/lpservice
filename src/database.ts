import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 10;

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

const SETTINGS_TABLE = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const CHARTS_TABLE = `
CREATE TABLE IF NOT EXISTS charts (
  path TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  creator TEXT NOT NULL,
  creator_lower TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  size INTEGER NOT NULL,
  modified TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'published')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const CHARTS_CREATOR_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_charts_creator ON charts(creator_lower);";
const CHARTS_OWNER_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_charts_owner ON charts(owner_id);";

const AUDIT_LOGS_TABLE = `
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_username TEXT NOT NULL,
  actor_role TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
  detail TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);
`;

const CLOUD_JOBS_TABLE = `
CREATE TABLE IF NOT EXISTS cloud_jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('rename', 'move', 'copy', 'remove')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'rolled_back')),
  payload TEXT NOT NULL,
  plan TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  summary TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
`;

const CLOUD_JOBS_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_cloud_jobs_created ON cloud_jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cloud_jobs_status ON cloud_jobs(status);
`;

const BASE_SCHEMA = `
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

${SETTINGS_TABLE}
${CHARTS_TABLE}
${CHARTS_CREATOR_INDEX}

${VERIFICATION_CODES_TABLE}
${VERIFICATION_CODES_INDEX}

${AUDIT_LOGS_TABLE}
${CLOUD_JOBS_TABLE}
${CLOUD_JOBS_INDEXES}
`;

const SCHEMA = `${BASE_SCHEMA}
${CHARTS_OWNER_INDEX}
`;

interface Migration {
  version: number;
  up(db: DatabaseSync): void;
}

const MIGRATIONS: Migration[] = [
  { version: 1, up: applySchema },
  // Legacy version-2 databases already skip this step, so step 8 re-ensures the table.
  { version: 2, up: ensureChartsTable },
  { version: 3, up: rebuildUsersForSuperAdmin },
  { version: 4, up: ensureSettingsTable },
  { version: 5, up: addMailCreatorColumn },
  { version: 6, up: addEmailChangeVerificationPurpose },
  { version: 7, up: addUserBannedUntilColumn },
  { version: 8, up: addChartOwnerColumn },
  { version: 9, up: ensureAuditLogsTable },
  { version: 10, up: ensureCloudJobsTable },
];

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
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    migration.up(db);
    db.exec(`PRAGMA user_version = ${migration.version}`);
  }
}

function withTransaction(db: DatabaseSync, fn: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function tableColumns(db: DatabaseSync, table: string): Array<{ name: string }> {
  return db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
    name: string;
  }>;
}

function hasColumn(columns: Array<{ name: string }>, name: string): boolean {
  return columns.some((column) => column.name === name);
}

function tableSql(db: DatabaseSync, table: string): string | undefined {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as unknown as { sql: string } | undefined;
  return row?.sql;
}

function applySchema(db: DatabaseSync): void {
  const charts = tableColumns(db, "charts");
  // Legacy charts tables may predate owner_id, so the owner index is left to step 8.
  const legacyCharts = charts.length > 0 && !hasColumn(charts, "owner_id");
  withTransaction(db, () => {
    db.exec(legacyCharts ? BASE_SCHEMA : SCHEMA);
  });
}

function rebuildUsersForSuperAdmin(db: DatabaseSync): void {
  const existing = tableSql(db, "users");
  if (!existing || existing.includes("'superadmin'")) return;

  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("DROP TABLE IF EXISTS users_v3");
    withTransaction(db, () => {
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
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function addMailCreatorColumn(db: DatabaseSync): void {
  const columns = tableColumns(db, "mails");
  if (columns.length === 0) return;
  if (hasColumn(columns, "created_by")) return;
  withTransaction(db, () => {
    db.exec(
      "ALTER TABLE mails ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL",
    );
  });
}

function addUserBannedUntilColumn(db: DatabaseSync): void {
  const columns = tableColumns(db, "users");
  if (columns.length === 0) return;
  if (hasColumn(columns, "banned_until")) return;
  withTransaction(db, () => {
    db.exec("ALTER TABLE users ADD COLUMN banned_until TEXT");
  });
}

function ensureSettingsTable(db: DatabaseSync): void {
  withTransaction(db, () => {
    db.exec(SETTINGS_TABLE);
  });
}

function addEmailChangeVerificationPurpose(db: DatabaseSync): void {
  const existing = tableSql(db, "verification_codes");
  if (existing?.includes("'email-change'")) return;
  if (!existing) {
    withTransaction(db, () => {
      db.exec(VERIFICATION_CODES_TABLE);
      db.exec(VERIFICATION_CODES_INDEX);
    });
    return;
  }

  withTransaction(db, () => {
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
  });
}

function ensureChartsTable(db: DatabaseSync): void {
  withTransaction(db, () => {
    db.exec(CHARTS_TABLE);
    db.exec(CHARTS_CREATOR_INDEX);
  });
}

function ensureAuditLogsTable(db: DatabaseSync): void {
  withTransaction(db, () => {
    db.exec(AUDIT_LOGS_TABLE);
  });
}

function ensureCloudJobsTable(db: DatabaseSync): void {
  withTransaction(db, () => {
    db.exec(CLOUD_JOBS_TABLE);
    db.exec(CLOUD_JOBS_INDEXES);
  });
}

function addChartOwnerColumn(db: DatabaseSync): void {
  ensureChartsTable(db);
  const columns = tableColumns(db, "charts");
  withTransaction(db, () => {
    if (!hasColumn(columns, "owner_id")) {
      db.exec(
        "ALTER TABLE charts ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE SET NULL",
      );
      db.exec(
        `UPDATE charts
            SET owner_id = (SELECT id FROM users WHERE username_lower = charts.creator_lower)`,
      );
    }
    db.exec(CHARTS_OWNER_INDEX);
  });
}
