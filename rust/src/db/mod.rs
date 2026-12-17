pub mod schema;

use std::fmt;
use std::fs;
use std::path::Path;

use r2d2_sqlite::SqliteConnectionManager;

pub type DbPool = r2d2::Pool<SqliteConnectionManager>;

pub const MEMORY_PATH: &str = ":memory:";

#[derive(Debug)]
pub enum DbError {
    Sqlite(rusqlite::Error),
    Pool(r2d2::Error),
    Io(std::io::Error),
    SchemaTooNew { current: i64 },
}

impl fmt::Display for DbError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DbError::Sqlite(error) => write!(formatter, "sqlite error: {error}"),
            DbError::Pool(error) => write!(formatter, "database pool error: {error}"),
            DbError::Io(error) => write!(formatter, "database io error: {error}"),
            DbError::SchemaTooNew { current } => write!(
                formatter,
                "database schema version {current} is newer than supported version {}",
                schema::SCHEMA_VERSION
            ),
        }
    }
}

impl std::error::Error for DbError {}

impl From<rusqlite::Error> for DbError {
    fn from(error: rusqlite::Error) -> Self {
        DbError::Sqlite(error)
    }
}

impl From<r2d2::Error> for DbError {
    fn from(error: r2d2::Error) -> Self {
        DbError::Pool(error)
    }
}

impl From<std::io::Error> for DbError {
    fn from(error: std::io::Error) -> Self {
        DbError::Io(error)
    }
}

pub fn open_database(db_path: &Path) -> Result<DbPool, DbError> {
    let is_memory = db_path == Path::new(MEMORY_PATH);
    if !is_memory {
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        // WAL is a persistent database property, so switching it once before
        // opening the pool avoids lock contention between pool connections.
        let connection = rusqlite::Connection::open(db_path)?;
        connection.execute_batch("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000")?;
    }

    let manager = if is_memory {
        SqliteConnectionManager::memory()
    } else {
        SqliteConnectionManager::file(db_path)
    };
    let manager = manager.with_init(|connection| {
        connection.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000")
    });

    let pool = r2d2::Pool::builder()
        .max_size(if is_memory { 1 } else { 8 })
        .build(manager)?;

    {
        let mut connection = pool.get()?;
        schema::migrate(&mut connection)?;
    }
    Ok(pool)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    const LEGACY_SCHEMA: &str = "
CREATE TABLE users (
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

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);

CREATE TABLE configs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE mails (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  sender TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  audience TEXT NOT NULL CHECK (audience IN ('all', 'users')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE mail_recipients (
  mail_id TEXT NOT NULL REFERENCES mails(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (mail_id, user_id)
);

CREATE TABLE mail_states (
  mail_id TEXT NOT NULL REFERENCES mails(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at TEXT,
  deleted_at TEXT,
  PRIMARY KEY (mail_id, user_id)
);
";

    const TIMESTAMP: &str = "2026-01-01T00:00:00.000Z";

    #[test]
    fn fresh_database_uses_schema_v6() {
        let pool = open_database(Path::new(MEMORY_PATH)).unwrap();
        let connection = pool.get().unwrap();

        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, schema::SCHEMA_VERSION);

        let mut statement = connection
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .unwrap();
        let tables: Vec<String> = statement
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        for expected in [
            "configs",
            "mail_recipients",
            "mail_states",
            "mails",
            "sessions",
            "settings",
            "users",
            "verification_codes",
        ] {
            assert!(tables.iter().any(|table| table == expected), "{expected}");
        }

        let foreign_keys: i64 = connection
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        assert_eq!(foreign_keys, 1);
    }

    #[test]
    fn migrates_v2_database_to_superadmin_schema() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("accounts.db");

        let legacy = Connection::open(&db_path).unwrap();
        legacy.execute_batch("PRAGMA foreign_keys = ON").unwrap();
        legacy.execute_batch(LEGACY_SCHEMA).unwrap();
        legacy.execute_batch("PRAGMA user_version = 2").unwrap();
        legacy
            .execute(
                "INSERT INTO users
                   (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'admin', 'active', ?7, ?7)",
                rusqlite::params![
                    "user-1",
                    "Alice",
                    "alice",
                    "alice@example.com",
                    "alice@example.com",
                    "hash",
                    TIMESTAMP
                ],
            )
            .unwrap();
        legacy
            .execute(
                "INSERT INTO mails
                   (id, title, content, sender, pinned, audience, created_at, updated_at, expires_at)
                 VALUES (?1, 'legacy', 'hello', 'system', 0, 'all', ?2, ?2, ?2)",
                rusqlite::params!["mail-1", TIMESTAMP],
            )
            .unwrap();
        legacy
            .execute(
                "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at)
                 VALUES (?1, 'user-1', ?2, ?2, ?2)",
                rusqlite::params!["token-1", TIMESTAMP],
            )
            .unwrap();
        drop(legacy);

        let pool = open_database(&db_path).unwrap();
        let connection = pool.get().unwrap();

        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, schema::SCHEMA_VERSION);

        let (username, role): (String, String) = connection
            .query_row(
                "SELECT username, role FROM users WHERE id = 'user-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(username, "Alice");
        assert_eq!(role, "admin");

        connection
            .execute(
                "INSERT INTO users
                   (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
                 VALUES ('root-1', 'root', 'root', 'root@example.com', 'root@example.com', 'hash', 'superadmin', 'active', ?1, ?1)",
                rusqlite::params![TIMESTAMP],
            )
            .unwrap();

        let columns: Vec<String> = connection
            .prepare("PRAGMA table_info(users)")
            .unwrap()
            .query_map([], |row| row.get(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(columns.iter().any(|column| column == "banned_until"));

        let mail_columns: Vec<String> = connection
            .prepare("PRAGMA table_info(mails)")
            .unwrap()
            .query_map([], |row| row.get(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(mail_columns.iter().any(|column| column == "created_by"));

        let created_by: Option<String> = connection
            .query_row(
                "SELECT created_by FROM mails WHERE id = 'mail-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(created_by.is_none());

        let user_id: String = connection
            .query_row(
                "SELECT user_id FROM sessions WHERE token_hash = 'token-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(user_id, "user-1");

        let foreign_keys: i64 = connection
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        assert_eq!(foreign_keys, 1);

        let violations: i64 = connection
            .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(violations, 0);
    }

    #[test]
    fn migrates_v3_database_to_add_banned_until() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("accounts.db");

        let legacy = Connection::open(&db_path).unwrap();
        let schema = LEGACY_SCHEMA.replace(
            "CHECK (role IN ('admin', 'reviewer', 'user'))",
            "CHECK (role IN ('superadmin', 'admin', 'reviewer', 'user'))",
        );
        legacy.execute_batch(&schema).unwrap();
        legacy.execute_batch("PRAGMA user_version = 3").unwrap();
        legacy
            .execute(
                "INSERT INTO users
                   (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
                 VALUES ('root-1', 'root', 'root', 'root@example.com', 'root@example.com', 'hash', 'superadmin', 'active', ?1, ?1)",
                rusqlite::params![TIMESTAMP],
            )
            .unwrap();
        drop(legacy);

        let pool = open_database(&db_path).unwrap();
        let connection = pool.get().unwrap();

        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, schema::SCHEMA_VERSION);

        let columns: Vec<String> = connection
            .prepare("PRAGMA table_info(users)")
            .unwrap()
            .query_map([], |row| row.get(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(columns.iter().any(|column| column == "banned_until"));

        let (role, banned_until): (String, Option<String>) = connection
            .query_row(
                "SELECT role, banned_until FROM users WHERE id = 'root-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(role, "superadmin");
        assert!(banned_until.is_none());
    }

    #[test]
    fn migrates_v5_verification_codes_to_email_change() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("accounts.db");

        let legacy = Connection::open(&db_path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE verification_codes (
                   email_lower TEXT NOT NULL,
                   purpose TEXT NOT NULL CHECK (purpose IN ('register', 'reset')),
                   code_hash TEXT NOT NULL,
                   attempts INTEGER NOT NULL DEFAULT 0,
                   sent_at TEXT NOT NULL,
                   expires_at TEXT NOT NULL,
                   PRIMARY KEY (email_lower, purpose)
                 );
                 CREATE INDEX idx_verification_expires ON verification_codes(expires_at);
                 INSERT INTO verification_codes VALUES ('alice@qq.com', 'register', 'hash', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z');
                 PRAGMA user_version = 5;",
            )
            .unwrap();
        drop(legacy);

        let pool = open_database(&db_path).unwrap();
        let connection = pool.get().unwrap();

        let purpose: String = connection
            .query_row(
                "SELECT purpose FROM verification_codes WHERE email_lower = 'alice@qq.com'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(purpose, "register");

        connection
            .execute(
                "INSERT INTO verification_codes VALUES ('bob@qq.com', 'email-change', 'hash', 0, ?1, ?1)",
                rusqlite::params![TIMESTAMP],
            )
            .unwrap();
    }

    #[test]
    fn reopening_an_existing_database_keeps_the_schema() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("accounts.db");

        let first = open_database(&db_path).unwrap();
        let schema_version: i64 = {
            let connection = first.get().unwrap();
            connection
                .query_row("PRAGMA schema_version", [], |row| row.get(0))
                .unwrap()
        };
        drop(first);

        let second = open_database(&db_path).unwrap();
        let connection = second.get().unwrap();
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, schema::SCHEMA_VERSION);

        let reopened_schema_version: i64 = connection
            .query_row("PRAGMA schema_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(reopened_schema_version, schema_version);
    }
}
