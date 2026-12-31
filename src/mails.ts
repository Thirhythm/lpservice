import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";
import type { AccountRole } from "./roles.js";
import { normalizeEmail, normalizeUsername } from "./validation.js";

export const MAIL_RETENTION_DAYS = 30;
export const MAIL_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
export const MAIL_BODY_LIMIT = 256 * 1024;

const TITLE_MAX_LENGTH = 120;
const SENDER_MAX_LENGTH = 64;
const CONTENT_MAX_BYTES = 64 * 1024;
const RECIPIENTS_MAX = 500;
const RECIPIENT_QUERY_CHUNK = 500;
const DAY_MS = 86_400_000;

export type MailAudience = "all" | "users";

export interface MailRecipient {
  id: string;
  username: string;
  email: string;
}

export interface MailView {
  id: string;
  title: string;
  content: string;
  sender: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface ClientMailView extends MailView {
  read: boolean;
  readAt: string | null;
}

export interface AdminMailView extends MailView {
  audience: MailAudience;
  recipients: MailRecipient[];
  createdBy: string | null;
}

export interface MailActor {
  id: string;
  role: AccountRole;
}

export interface MailServiceOptions {
  db: DatabaseSync;
  now?: () => Date;
}

export class MailError extends AppError {
  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(statusCode, code, message, details);
    this.name = "MailError";
  }
}

interface MailRow {
  id: string;
  title: string;
  content: string;
  sender: string;
  pinned: number;
  audience: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

interface AdminMailRow extends MailRow {
  created_by: string | null;
}

interface MailStateRow {
  read_at: string | null;
  deleted_at: string | null;
}

interface ClientMailRow extends MailRow {
  read_at: string | null;
}

interface RecipientRow extends MailRecipient {
  mail_id: string;
}

export class MailService {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: MailServiceOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
  }

  create(body: unknown, creatorId: string): AdminMailView {
    const input = requireObject(body);
    const title = requireText(input.title, "title", TITLE_MAX_LENGTH);
    const sender = requireText(input.sender, "sender", SENDER_MAX_LENGTH);
    const content = requireContent(input.content);
    const pinned = optionalBoolean(input.pinned, "pinned");
    const ttlDays = parseTtlDays(input.ttlDays);

    const audience = parseAudience(input.audience);
    const recipients =
      audience === "users" ? this.resolveRecipients(input.recipients) : [];

    const now = this.now();
    this.purgeExpired(now);

    const id = randomUUID();
    const timestamp = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlDays * DAY_MS).toISOString();

    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO mails
             (id, title, content, sender, pinned, audience, created_by, created_at, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          title,
          content,
          sender,
          pinned ? 1 : 0,
          audience,
          creatorId,
          timestamp,
          timestamp,
          expiresAt,
        );

      const insertRecipient = this.db.prepare(
        "INSERT INTO mail_recipients (mail_id, user_id) VALUES (?, ?)",
      );
      for (const recipient of recipients) {
        insertRecipient.run(id, recipient.id);
      }
    });

    return this.getAdminMail(id);
  }

  listForUser(userId: string): ClientMailView[] {
    const now = this.now();
    this.purgeExpired(now);
    return this.selectVisibleMails(userId, now.toISOString()).map(toClientMailView);
  }

  listForUserPage(
    userId: string,
    page: number,
    perPage: number,
  ): { mails: ClientMailView[]; total: number } {
    const now = this.now();
    const nowIso = now.toISOString();
    this.purgeExpired(now);

    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count
           FROM mails m
           LEFT JOIN mail_states s ON s.mail_id = m.id AND s.user_id = ?
          WHERE ${VISIBLE_MAIL_WHERE}`,
      )
      .get(userId, nowIso, userId) as unknown as { count: number };

    const rows = this.selectVisibleMails(userId, nowIso, perPage, (page - 1) * perPage);
    return {
      mails: rows.map(toClientMailView),
      total: Number(totalRow.count),
    };
  }

  private selectVisibleMails(
    userId: string,
    nowIso: string,
    limit?: number,
    offset?: number,
  ): ClientMailRow[] {
    const pagination = limit === undefined ? "" : "LIMIT ? OFFSET ?";
    const parameters = limit === undefined ? [userId, nowIso, userId] : [userId, nowIso, userId, limit, offset ?? 0];
    return this.db
      .prepare(
        `SELECT m.id, m.title, m.content, m.sender, m.pinned, m.audience,
                m.created_at, m.updated_at, m.expires_at, s.read_at
           FROM mails m
           LEFT JOIN mail_states s ON s.mail_id = m.id AND s.user_id = ?
          WHERE ${VISIBLE_MAIL_WHERE}
          ORDER BY m.pinned DESC, m.created_at DESC, m.id
          ${pagination}`,
      )
      .all(...parameters) as unknown as ClientMailRow[];
  }

  markRead(userId: string, mailId: string): { readAt: string } {
    const now = this.now();
    const nowIso = now.toISOString();
    this.purgeExpired(now);

    const state = this.findVisibleState(userId, mailId, nowIso);
    if (!state || state.deleted_at !== null) {
      throw mailNotFound();
    }
    if (state.read_at !== null) {
      return { readAt: state.read_at };
    }

    this.db
      .prepare(
        `INSERT INTO mail_states (mail_id, user_id, read_at, deleted_at)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(mail_id, user_id)
         DO UPDATE SET read_at = COALESCE(mail_states.read_at, excluded.read_at)`,
      )
      .run(mailId, userId, nowIso);

    return { readAt: nowIso };
  }

  deleteForUser(userId: string, mailId: string): void {
    const now = this.now();
    const nowIso = now.toISOString();
    this.purgeExpired(now);

    const state = this.findVisibleState(userId, mailId, nowIso);
    if (!state) {
      throw mailNotFound();
    }
    if (state.deleted_at !== null) return;

    this.db
      .prepare(
        `INSERT INTO mail_states (mail_id, user_id, read_at, deleted_at)
         VALUES (?, ?, NULL, ?)
         ON CONFLICT(mail_id, user_id)
         DO UPDATE SET deleted_at = excluded.deleted_at`,
      )
      .run(mailId, userId, nowIso);
  }

  listAdmin(actor: MailActor): AdminMailView[] {
    this.purgeExpired();

    const where = actor.role === "superadmin" ? "" : "WHERE created_by = ?";
    const parameters = actor.role === "superadmin" ? [] : [actor.id];
    const rows = this.db
      .prepare(
        `SELECT id, title, content, sender, pinned, audience, created_by,
                created_at, updated_at, expires_at
           FROM mails
           ${where}
          ORDER BY pinned DESC, created_at DESC, id`,
      )
      .all(...parameters) as unknown as AdminMailRow[];

    const recipientsByMail = this.getRecipientsForMails(
      rows.filter((row) => row.audience === "users").map((row) => row.id),
    );
    return rows.map((row) =>
      this.toAdminMail(
        row,
        row.audience === "users" ? (recipientsByMail.get(row.id) ?? []) : [],
      ),
    );
  }

  update(mailId: string, body: unknown, actor: MailActor): AdminMailView {
    const input = requireObject(body);
    const columns: Array<{ name: string; value: string | number }> = [];

    if (Object.hasOwn(input, "title")) {
      columns.push({
        name: "title",
        value: requireText(input.title, "title", TITLE_MAX_LENGTH),
      });
    }
    if (Object.hasOwn(input, "content")) {
      columns.push({ name: "content", value: requireContent(input.content) });
    }
    if (Object.hasOwn(input, "sender")) {
      columns.push({
        name: "sender",
        value: requireText(input.sender, "sender", SENDER_MAX_LENGTH),
      });
    }
    if (Object.hasOwn(input, "pinned")) {
      columns.push({ name: "pinned", value: optionalBoolean(input.pinned, "pinned") ? 1 : 0 });
    }
    if (columns.length === 0) {
      throw new MailError(
        400,
        "invalid_input",
        "at least one of title, content, sender or pinned is required",
      );
    }

    this.purgeExpired();
    const owner = this.getMailOwner(mailId);
    this.ensureCanManage(owner.created_by, actor);

    const assignments = columns.map((column) => `${column.name} = ?`).join(", ");
    this.db
      .prepare(`UPDATE mails SET ${assignments}, updated_at = ? WHERE id = ?`)
      .run(...columns.map((column) => column.value), this.now().toISOString(), mailId);

    return this.getAdminMail(mailId);
  }

  delete(mailId: string, actor: MailActor): void {
    this.purgeExpired();
    const owner = this.getMailOwner(mailId);
    this.ensureCanManage(owner.created_by, actor);
    this.db.prepare("DELETE FROM mails WHERE id = ?").run(mailId);
  }

  purgeExpired(reference: Date = this.now()): number {
    const result = this.db
      .prepare("DELETE FROM mails WHERE expires_at <= ?")
      .run(reference.toISOString());
    return Number(result.changes);
  }

  private findVisibleState(
    userId: string,
    mailId: string,
    nowIso: string,
  ): MailStateRow | undefined {
    return this.db
      .prepare(
        `SELECT s.read_at, s.deleted_at
           FROM mails m
           LEFT JOIN mail_states s ON s.mail_id = m.id AND s.user_id = ?
          WHERE m.id = ?
            AND m.expires_at > ?
            AND (m.audience = 'all' OR EXISTS (
                  SELECT 1 FROM mail_recipients r
                   WHERE r.mail_id = m.id AND r.user_id = ?
                ))`,
      )
      .get(userId, mailId, nowIso, userId) as unknown as MailStateRow | undefined;
  }

  private getMailOwner(mailId: string): { created_by: string | null } {
    const row = this.db
      .prepare("SELECT created_by FROM mails WHERE id = ?")
      .get(mailId) as unknown as { created_by: string | null } | undefined;
    if (!row) throw mailNotFound();
    return row;
  }

  private ensureCanManage(createdBy: string | null, actor: MailActor): void {
    if (actor.role === "superadmin" || createdBy === actor.id) return;
    throw new MailError(
      403,
      "forbidden",
      "you can only manage mails you created",
    );
  }

  private getAdminMail(mailId: string): AdminMailView {
    const row = this.db
      .prepare(
        `SELECT id, title, content, sender, pinned, audience, created_by,
                created_at, updated_at, expires_at
           FROM mails
          WHERE id = ?`,
      )
      .get(mailId) as unknown as AdminMailRow | undefined;
    if (!row) throw mailNotFound();
    const recipients =
      row.audience === "users"
        ? (this.getRecipientsForMails([row.id]).get(row.id) ?? [])
        : [];
    return this.toAdminMail(row, recipients);
  }

  private toAdminMail(row: AdminMailRow, recipients: MailRecipient[]): AdminMailView {
    return {
      ...toMailView(row),
      audience: row.audience as MailAudience,
      recipients,
      createdBy: row.created_by,
    };
  }

  private getRecipientsForMails(mailIds: string[]): Map<string, MailRecipient[]> {
    const grouped = new Map<string, MailRecipient[]>();
    for (let start = 0; start < mailIds.length; start += RECIPIENT_QUERY_CHUNK) {
      const chunk = mailIds.slice(start, start + RECIPIENT_QUERY_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT r.mail_id, u.id, u.username, u.email
             FROM mail_recipients r
             JOIN users u ON u.id = r.user_id
            WHERE r.mail_id IN (${placeholders})
            ORDER BY u.username_lower`,
        )
        .all(...chunk) as unknown as RecipientRow[];
      for (const row of rows) {
        const recipient = { id: row.id, username: row.username, email: row.email };
        const list = grouped.get(row.mail_id);
        if (list) list.push(recipient);
        else grouped.set(row.mail_id, [recipient]);
      }
    }
    return grouped;
  }

  private resolveRecipients(value: unknown): MailRecipient[] {
    if (!Array.isArray(value) || value.length === 0) {
      throw new MailError(
        400,
        "invalid_input",
        "recipients is required when audience is users",
      );
    }
    if (value.length > RECIPIENTS_MAX) {
      throw new MailError(
        400,
        "invalid_input",
        `recipients must not contain more than ${RECIPIENTS_MAX} entries`,
      );
    }

    const recipients = new Map<string, MailRecipient>();
    for (const entry of value) {
      if (typeof entry !== "string" || entry.trim() === "") {
        throw new MailError(400, "invalid_input", "recipients must be non-empty strings");
      }
      const identifier = entry.trim();
      const usernameKey = normalizeUsername(identifier);
      const emailKey = normalizeEmail(identifier);
      const row = this.db
        .prepare(
          "SELECT id, username, email FROM users WHERE username_lower = ? OR email_lower = ? LIMIT 1",
        )
        .get(usernameKey, emailKey) as unknown as MailRecipient | undefined;
      if (!row) {
        throw new MailError(400, "unknown_recipient", `recipient not found: ${identifier}`, {
          recipient: identifier,
        });
      }
      recipients.set(row.id, { id: row.id, username: row.username, email: row.email });
    }
    return [...recipients.values()];
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

const VISIBLE_MAIL_WHERE = `m.expires_at > ?
            AND (m.audience = 'all' OR EXISTS (
                  SELECT 1 FROM mail_recipients r
                   WHERE r.mail_id = m.id AND r.user_id = ?
                ))
            AND (s.deleted_at IS NULL)`;

function toClientMailView(row: ClientMailRow): ClientMailView {
  return {
    ...toMailView(row),
    read: row.read_at !== null,
    readAt: row.read_at,
  };
}

function toMailView(row: MailRow): MailView {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    sender: row.sender,
    pinned: row.pinned === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MailError(400, "invalid_input", "request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new MailError(400, "invalid_input", `${field} is required`);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new MailError(
      400,
      "invalid_input",
      `${field} must not exceed ${maxLength} characters`,
    );
  }
  return text;
}

function requireContent(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new MailError(400, "invalid_input", "content is required");
  }
  if (Buffer.byteLength(value, "utf8") > CONTENT_MAX_BYTES) {
    throw new MailError(
      400,
      "invalid_input",
      `content must not exceed ${CONTENT_MAX_BYTES} bytes`,
    );
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new MailError(400, "invalid_input", `${field} must be a boolean`);
  }
  return value;
}

function parseTtlDays(value: unknown): number {
  if (value === undefined) return MAIL_RETENTION_DAYS;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAIL_RETENTION_DAYS
  ) {
    throw new MailError(
      400,
      "invalid_input",
      `ttlDays must be an integer between 1 and ${MAIL_RETENTION_DAYS}`,
    );
  }
  return value;
}

function parseAudience(value: unknown): MailAudience {
  if (value === undefined) return "all";
  if (value !== "all" && value !== "users") {
    throw new MailError(400, "invalid_input", 'audience must be "all" or "users"');
  }
  return value;
}

function mailNotFound(): MailError {
  return new MailError(404, "mail_not_found", "mail not found");
}
