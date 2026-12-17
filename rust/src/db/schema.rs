use rusqlite::Connection;

use crate::db::DbError;

pub const SCHEMA_VERSION: i64 = 6;

pub const USERS_COLUMNS: &str = "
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
";

pub const VERIFICATION_CODES_TABLE: &str = "
CREATE TABLE IF NOT EXISTS verification_codes (
  email_lower TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'reset', 'email-change')),
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (email_lower, purpose)
);
";

pub const VERIFICATION_CODES_INDEX: &str =
    "CREATE INDEX IF NOT EXISTS idx_verification_expires ON verification_codes(expires_at);";

pub fn schema_sql() -> String {
    format!(
        "
CREATE TABLE IF NOT EXISTS users ({USERS_COLUMNS});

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

{VERIFICATION_CODES_TABLE}
{VERIFICATION_CODES_INDEX}
"
    )
}

pub fn migrate(conn: &mut Connection) -> Result<(), DbError> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if current > SCHEMA_VERSION {
        return Err(DbError::SchemaTooNew { current });
    }

    rebuild_users_for_super_admin(conn)?;
    conn.execute_batch(&schema_sql())?;
    add_mail_creator_column(conn)?;
    add_user_banned_until_column(conn)?;
    add_email_change_verification_purpose(conn)?;

    if current < SCHEMA_VERSION {
        conn.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    }
    Ok(())
}

fn table_sql(conn: &Connection, table: &str) -> Result<Option<String>, DbError> {
    let mut statement =
        conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1")?;
    let mut rows = statement.query([table])?;
    match rows.next()? {
        Some(row) => Ok(row.get::<_, Option<String>>(0)?),
        None => Ok(None),
    }
}

fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>, DbError> {
    let mut statement = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(columns)
}

fn rebuild_users_for_super_admin(conn: &mut Connection) -> Result<(), DbError> {
    let existing = table_sql(conn, "users")?;
    let needs_rebuild = match existing {
        Some(sql) => !sql.contains("'superadmin'"),
        None => false,
    };
    if !needs_rebuild {
        return Ok(());
    }

    conn.execute_batch("PRAGMA foreign_keys = OFF")?;
    let result = (|| -> Result<(), DbError> {
        conn.execute_batch("DROP TABLE IF EXISTS users_v3")?;
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let migrated = (|| -> Result<(), DbError> {
            conn.execute_batch(&format!("CREATE TABLE users_v3 ({USERS_COLUMNS})"))?;
            conn.execute_batch(
                "INSERT INTO users_v3
                   (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
                 SELECT
                   id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at
                   FROM users",
            )?;
            conn.execute_batch("DROP TABLE users")?;
            conn.execute_batch("ALTER TABLE users_v3 RENAME TO users")?;
            conn.execute_batch("COMMIT")?;
            Ok(())
        })();
        if let Err(error) = migrated {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(error);
        }
        Ok(())
    })();
    let restored = conn.execute_batch("PRAGMA foreign_keys = ON");
    result?;
    restored?;
    Ok(())
}

fn add_user_banned_until_column(conn: &Connection) -> Result<(), DbError> {
    let columns = table_columns(conn, "users")?;
    if columns.is_empty() || columns.iter().any(|column| column == "banned_until") {
        return Ok(());
    }
    conn.execute_batch("ALTER TABLE users ADD COLUMN banned_until TEXT")?;
    Ok(())
}

fn add_email_change_verification_purpose(conn: &mut Connection) -> Result<(), DbError> {
    let existing = table_sql(conn, "verification_codes")?;
    let needs_rebuild = match existing {
        Some(sql) => !sql.contains("'email-change'"),
        None => false,
    };
    if !needs_rebuild {
        return Ok(());
    }

    conn.execute_batch("BEGIN IMMEDIATE")?;
    let migrated = (|| -> Result<(), DbError> {
        conn.execute_batch("DROP INDEX IF EXISTS idx_verification_expires")?;
        conn.execute_batch("ALTER TABLE verification_codes RENAME TO verification_codes_v5")?;
        conn.execute_batch(VERIFICATION_CODES_TABLE)?;
        conn.execute_batch(
            "INSERT INTO verification_codes
               (email_lower, purpose, code_hash, attempts, sent_at, expires_at)
             SELECT email_lower, purpose, code_hash, attempts, sent_at, expires_at
               FROM verification_codes_v5",
        )?;
        conn.execute_batch("DROP TABLE verification_codes_v5")?;
        conn.execute_batch(VERIFICATION_CODES_INDEX)?;
        conn.execute_batch("COMMIT")?;
        Ok(())
    })();
    if let Err(error) = migrated {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(error);
    }
    Ok(())
}

fn add_mail_creator_column(conn: &Connection) -> Result<(), DbError> {
    let columns = table_columns(conn, "mails")?;
    if columns.is_empty() || columns.iter().any(|column| column == "created_by") {
        return Ok(());
    }
    conn.execute_batch(
        "ALTER TABLE mails ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL",
    )?;
    Ok(())
}
