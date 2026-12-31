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
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-migrate-"));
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

  const userColumns = db.prepare("PRAGMA table_info(users)").all() as unknown as Array<{
    name: string;
  }>;
  assert.ok(userColumns.some((column) => column.name === "banned_until"));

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

test("a v3 database gains the banned_until column", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-migrate-v3-"));
  const dbPath = path.join(directory, "accounts.db");
  const timestamp = "2026-01-01T00:00:00.000Z";

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(
    LEGACY_SCHEMA.replace(
      "CHECK (role IN ('admin', 'reviewer', 'user'))",
      "CHECK (role IN ('superadmin', 'admin', 'reviewer', 'user'))",
    ),
  );
  legacy.exec("PRAGMA user_version = 3");
  legacy
    .prepare(
      `INSERT INTO users
         (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'superadmin', 'active', ?, ?)`,
    )
    .run("root-1", "root", "root", "root@example.com", "root@example.com", "hash", timestamp, timestamp);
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

  const columns = db.prepare("PRAGMA table_info(users)").all() as unknown as Array<{
    name: string;
  }>;
  assert.ok(columns.some((column) => column.name === "banned_until"));

  const user = db
    .prepare("SELECT role, banned_until FROM users WHERE id = ?")
    .get("root-1") as unknown as { role: string; banned_until: string | null };
  assert.equal(user.role, "superadmin");
  assert.equal(user.banned_until, null);
});

test("charts gain an owner_id column backfilled from the creator username", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-migrate-charts-"));
  const dbPath = path.join(directory, "accounts.db");
  const timestamp = "2026-01-01T00:00:00.000Z";

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(
    LEGACY_SCHEMA.replace(
      "CHECK (role IN ('admin', 'reviewer', 'user'))",
      "CHECK (role IN ('superadmin', 'admin', 'reviewer', 'user'))",
    ),
  );
  legacy.exec(`
    CREATE TABLE charts (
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
  `);
  legacy.exec("PRAGMA user_version = 7");
  legacy
    .prepare(
      `INSERT INTO users
         (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'user', 'active', ?, ?)`,
    )
    .run("user-1", "Alice", "alice", "alice@example.com", "alice@example.com", "hash", timestamp, timestamp);
  const insertChart = legacy.prepare(
    `INSERT INTO charts
       (path, name, title, creator, creator_lower, size, modified, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 10, ?, 'pending', ?, ?)`,
  );
  insertChart.run("/SongPackages/Pending/a.lpz", "a.lpz", "A", "ALICE", "alice", timestamp, timestamp, timestamp);
  insertChart.run("/SongPackages/Pending/b.lpz", "b.lpz", "B", "ghost", "ghost", timestamp, timestamp, timestamp);
  legacy.close();

  const db = openDatabase(dbPath);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const columns = db.prepare("PRAGMA table_info(charts)").all() as unknown as Array<{
    name: string;
  }>;
  assert.ok(columns.some((column) => column.name === "owner_id"));

  const owned = db
    .prepare("SELECT owner_id FROM charts WHERE path = ?")
    .get("/SongPackages/Pending/a.lpz") as unknown as { owner_id: string | null };
  assert.equal(owned.owner_id, "user-1");

  const orphan = db
    .prepare("SELECT owner_id FROM charts WHERE path = ?")
    .get("/SongPackages/Pending/b.lpz") as unknown as { owner_id: string | null };
  assert.equal(orphan.owner_id, null);

  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a v5 verification table accepts email-change codes", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-db-"));
  const dbPath = path.join(directory, "accounts.db");

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE verification_codes (
      email_lower TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('register', 'reset')),
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (email_lower, purpose)
    );
    CREATE INDEX idx_verification_expires ON verification_codes(expires_at);
  `);
  legacy
    .prepare("INSERT INTO verification_codes VALUES (?, ?, ?, ?, ?, ?)")
    .run("alice@qq.com", "register", "hash", 0, "2026-01-01T00:00:00.000Z", "2026-01-01T00:10:00.000Z");
  legacy.exec("PRAGMA user_version = 5");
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

  const existing = db
    .prepare("SELECT purpose FROM verification_codes WHERE email_lower = ?")
    .get("alice@qq.com") as unknown as { purpose: string };
  assert.equal(existing.purpose, "register");

  db.prepare("INSERT INTO verification_codes VALUES (?, ?, ?, ?, ?, ?)").run(
    "bob@qq.com",
    "email-change",
    "hash",
    0,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:10:00.000Z",
  );

  const index = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get("idx_verification_expires");
  assert.ok(index);
});

test("a fresh database is created at the current schema version with chart ownership support", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-fresh-"));
  const dbPath = path.join(directory, "accounts.db");

  const db = openDatabase(dbPath);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const version = db.prepare("PRAGMA user_version").get() as unknown as {
    user_version: number;
  };
  assert.equal(version.user_version, SCHEMA_VERSION);

  const columns = db.prepare("PRAGMA table_info(charts)").all() as unknown as Array<{
    name: string;
  }>;
  assert.ok(columns.some((column) => column.name === "owner_id"));

  const index = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get("idx_charts_owner");
  assert.ok(index);
});

test("a fresh database includes the audit_logs table with indexes and outcome check", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-fresh-audit-"));
  const dbPath = path.join(directory, "accounts.db");

  const db = openDatabase(dbPath);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const version = db.prepare("PRAGMA user_version").get() as unknown as {
    user_version: number;
  };
  assert.equal(version.user_version, SCHEMA_VERSION);

  const columns = db.prepare("PRAGMA table_info(audit_logs)").all() as unknown as Array<{
    name: string;
  }>;
  const names = columns.map((column) => column.name);
  for (const expected of [
    "id",
    "actor_id",
    "actor_username",
    "actor_role",
    "action",
    "target_type",
    "target_id",
    "outcome",
    "detail",
    "ip",
    "created_at",
  ]) {
    assert.ok(names.includes(expected), `missing column ${expected}`);
  }

  for (const indexName of [
    "idx_audit_logs_created",
    "idx_audit_logs_actor",
    "idx_audit_logs_action",
  ]) {
    const index = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(indexName);
    assert.ok(index, `missing index ${indexName}`);
  }

  assert.throws(() => {
    db.prepare(
      `INSERT INTO audit_logs
         (id, actor_id, actor_username, actor_role, action, target_type, target_id, outcome, detail, ip, created_at)
       VALUES (?, NULL, ?, NULL, ?, NULL, NULL, ?, NULL, NULL, ?)`,
    ).run("log-1", "alice", "auth.login", "unknown", "2026-01-01T00:00:00.000Z");
  });

  db.prepare(
    `INSERT INTO audit_logs
       (id, actor_id, actor_username, actor_role, action, target_type, target_id, outcome, detail, ip, created_at)
     VALUES (?, NULL, ?, NULL, ?, NULL, NULL, ?, NULL, NULL, ?)`,
  ).run("log-2", "alice", "auth.login_failed", "failure", "2026-01-01T00:00:00.000Z");
});

test("a v8 database gains the audit_logs table", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-migrate-v8-"));
  const dbPath = path.join(directory, "accounts.db");
  const timestamp = "2026-01-01T00:00:00.000Z";

  const seeded = openDatabase(dbPath);
  seeded
    .prepare(
      `INSERT INTO users
         (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'superadmin', 'active', ?, ?)`,
    )
    .run("root-1", "root", "root", "root@example.com", "root@example.com", "hash", timestamp, timestamp);
  seeded.exec("DROP TABLE audit_logs");
  seeded.exec("PRAGMA user_version = 8");
  seeded.close();

  const db = openDatabase(dbPath);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const version = db.prepare("PRAGMA user_version").get() as unknown as {
    user_version: number;
  };
  assert.equal(version.user_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 10);

  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get("audit_logs");
  assert.ok(table);

  const index = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get("idx_audit_logs_created");
  assert.ok(index);

  db.prepare(
    `INSERT INTO audit_logs
       (id, actor_id, actor_username, actor_role, action, target_type, target_id, outcome, detail, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "log-1",
    "root-1",
    "root",
    "superadmin",
    "service.mode.set",
    "service",
    null,
    "success",
    "mode=running",
    "127.0.0.1",
    timestamp,
  );

  db.prepare("DELETE FROM users WHERE id = ?").run("root-1");
  const row = db
    .prepare("SELECT actor_id, actor_username, actor_role FROM audit_logs WHERE id = ?")
    .get("log-1") as unknown as {
    actor_id: string | null;
    actor_username: string;
    actor_role: string | null;
  };
  assert.equal(row.actor_id, null);
  assert.equal(row.actor_username, "root");
  assert.equal(row.actor_role, "superadmin");

  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a fresh database includes the cloud_jobs table with indexes and checks", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-fresh-jobs-"));
  const dbPath = path.join(directory, "accounts.db");

  const db = openDatabase(dbPath);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const columns = db.prepare("PRAGMA table_info(cloud_jobs)").all() as unknown as Array<{
    name: string;
  }>;
  const names = columns.map((column) => column.name);
  for (const expected of [
    "id",
    "type",
    "status",
    "payload",
    "plan",
    "processed",
    "total",
    "error",
    "summary",
    "created_by",
    "created_at",
    "started_at",
    "finished_at",
    "updated_at",
  ]) {
    assert.ok(names.includes(expected), `missing column ${expected}`);
  }

  for (const indexName of ["idx_cloud_jobs_created", "idx_cloud_jobs_status"]) {
    const index = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(indexName);
    assert.ok(index, `missing index ${indexName}`);
  }

  const timestamp = "2026-01-01T00:00:00.000Z";
  assert.throws(() => {
    db.prepare(
      `INSERT INTO cloud_jobs
         (id, type, status, payload, plan, created_at, updated_at)
       VALUES (?, ?, ?, '{}', '[]', ?, ?)`,
    ).run("job-1", "mkdir", "pending", timestamp, timestamp);
  });
  assert.throws(() => {
    db.prepare(
      `INSERT INTO cloud_jobs
         (id, type, status, payload, plan, created_at, updated_at)
       VALUES (?, ?, ?, '{}', '[]', ?, ?)`,
    ).run("job-1", "move", "unknown", timestamp, timestamp);
  });

  db.prepare(
    `INSERT INTO cloud_jobs
       (id, type, status, payload, plan, created_at, updated_at)
     VALUES (?, ?, ?, '{}', '[]', ?, ?)`,
  ).run("job-1", "move", "pending", timestamp, timestamp);
  const row = db
    .prepare("SELECT processed, total, error, summary, created_by FROM cloud_jobs WHERE id = ?")
    .get("job-1") as unknown as {
    processed: number;
    total: number;
    error: string | null;
    summary: string | null;
    created_by: string | null;
  };
  assert.equal(row.processed, 0);
  assert.equal(row.total, 0);
  assert.equal(row.error, null);
  assert.equal(row.summary, null);
  assert.equal(row.created_by, null);
});

test("a v9 database gains the cloud_jobs table", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-migrate-v9-"));
  const dbPath = path.join(directory, "accounts.db");
  const timestamp = "2026-01-01T00:00:00.000Z";

  const seeded = openDatabase(dbPath);
  seeded
    .prepare(
      `INSERT INTO users
         (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active', ?, ?)`,
    )
    .run("user-1", "alice", "alice", "alice@example.com", "alice@example.com", "hash", timestamp, timestamp);
  seeded.exec("DROP TABLE cloud_jobs");
  seeded.exec("PRAGMA user_version = 9");
  seeded.close();

  const db = openDatabase(dbPath);
  t.after(async () => {
    db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const version = db.prepare("PRAGMA user_version").get() as unknown as {
    user_version: number;
  };
  assert.equal(version.user_version, SCHEMA_VERSION);

  const columns = db.prepare("PRAGMA table_info(cloud_jobs)").all() as unknown as Array<{
    name: string;
  }>;
  assert.ok(columns.some((column) => column.name === "created_by"));
  assert.ok(columns.some((column) => column.name === "summary"));

  const index = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get("idx_cloud_jobs_status");
  assert.ok(index);

  db.prepare(
    `INSERT INTO cloud_jobs
       (id, type, status, payload, plan, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("job-1", "copy", "pending", "{}", "[]", "user-1", timestamp, timestamp);

  db.prepare("DELETE FROM users WHERE id = ?").run("user-1");
  const row = db
    .prepare("SELECT created_by FROM cloud_jobs WHERE id = ?")
    .get("job-1") as unknown as { created_by: string | null };
  assert.equal(row.created_by, null);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("reopening an up-to-date database is safe", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-reopen-"));
  const dbPath = path.join(directory, "accounts.db");
  const timestamp = "2026-01-01T00:00:00.000Z";

  const first = openDatabase(dbPath);
  first
    .prepare(
      `INSERT INTO users
         (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active', ?, ?)`,
    )
    .run("user-1", "Alice", "alice", "alice@example.com", "alice@example.com", "hash", timestamp, timestamp);
  first.close();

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
    .prepare("SELECT username FROM users WHERE id = ?")
    .get("user-1") as unknown as { username: string };
  assert.equal(user.username, "Alice");

  const foreignKeys = db.prepare("PRAGMA foreign_keys").get() as unknown as {
    foreign_keys: number;
  };
  assert.equal(foreignKeys.foreign_keys, 1);

  db.prepare(
    `INSERT INTO users
       (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'superadmin', 'active', ?, ?)`,
  ).run("root-1", "root", "root", "root@example.com", "root@example.com", "hash", timestamp, timestamp);
});

test("a current schema with a stale user_version migrates idempotently", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-stale-version-"));
  const dbPath = path.join(directory, "accounts.db");
  const timestamp = "2026-01-01T00:00:00.000Z";

  const seeded = openDatabase(dbPath);
  seeded
    .prepare(
      `INSERT INTO users
         (id, username, username_lower, email, email_lower, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'superadmin', 'active', ?, ?)`,
    )
    .run("root-1", "root", "root", "root@example.com", "root@example.com", "hash", timestamp, timestamp);
  seeded.close();

  const legacy = new DatabaseSync(dbPath);
  legacy.exec("PRAGMA user_version = 0");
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
    .prepare("SELECT role FROM users WHERE id = ?")
    .get("root-1") as unknown as { role: string };
  assert.equal(user.role, "superadmin");

  const chartColumns = db.prepare("PRAGMA table_info(charts)").all() as unknown as Array<{
    name: string;
  }>;
  assert.ok(chartColumns.some((column) => column.name === "owner_id"));

  const ownerIndex = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get("idx_charts_owner");
  assert.ok(ownerIndex);

  const mailColumns = db.prepare("PRAGMA table_info(mails)").all() as unknown as Array<{
    name: string;
  }>;
  assert.ok(mailColumns.some((column) => column.name === "created_by"));

  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
