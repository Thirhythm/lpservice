process.env.LOG_LEVEL = "silent";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openDatabase, SCHEMA_VERSION } from "../src/database.js";

const LEGACY_SCHEMA = `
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
`;

test("a v2 database is migrated to the superadmin schema", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpserver-migrate-"));
  const dbPath = path.join(directory, "accounts.db");
  const timestamp = "2026-01-01T00:00:00.000Z";

  const legacy = new DatabaseSync(dbPath);
  legacy.exec("PRAGMA foreign_keys = ON");
  legacy.exec(LEGACY_SCHEMA);
  legacy.exec("PRAGMA user_version = 2");
  legacy
    .prepare(
      `INSERT INTO users
         (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .run("user-1", "Alice", "alice", "alice@example.com", "alice@example.com", "hash", "admin", timestamp, timestamp);
  legacy
    .prepare(
      `INSERT INTO mails
         (id, title, content, sender, pinned, audience, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, 0, 'all', ?, ?, ?)`,
    )
    .run("mail-1", "legacy", "hello", "system", timestamp, timestamp, timestamp);
  legacy
    .prepare(
      "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run("token-1", "user-1", timestamp, timestamp, timestamp);
  legacy.close();

  const db = openDatabase(dbPath);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const version = db.prepare("PRAGMA user_version").get() as unknown as {
    user_version: number;
  };
  assert.equal(version.user_version, SCHEMA_VERSION);

  const user = db
    .prepare("SELECT username, role FROM users WHERE id = ?")
    .get("user-1") as unknown as { username: string; role: string };
  assert.equal(user.username, "Alice");
  assert.equal(user.role, "admin");

  db.prepare(
    `INSERT INTO users
       (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'superadmin', 'active', ?, ?)`,
  ).run("root-1", "root", "root", "root@example.com", "root@example.com", "hash", timestamp, timestamp);

  const mailColumns = db.prepare("PRAGMA table_info(mails)").all() as unknown as Array<{
    name: string;
  }>;
  assert.ok(mailColumns.some((column) => column.name === "created_by"));

  const legacyMail = db
    .prepare("SELECT created_by FROM mails WHERE id = ?")
    .get("mail-1") as unknown as { created_by: string | null };
  assert.equal(legacyMail.created_by, null);

  const session = db
    .prepare("SELECT user_id FROM sessions WHERE token_hash = ?")
    .get("token-1") as unknown as { user_id: string };
  assert.equal(session.user_id, "user-1");

  const foreignKeys = db.prepare("PRAGMA foreign_keys").get() as unknown as {
    foreign_keys: number;
  };
  assert.equal(foreignKeys.foreign_keys, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('service_mode', 'running', ?)",
  ).run(timestamp);
});
