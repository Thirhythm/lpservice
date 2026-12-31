import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";
import { queryString } from "./http-helpers.js";

export type AuditOutcome = "success" | "failure";

export interface AuditActor {
  id: string | null;
  username: string;
  role: string | null;
}

export interface AuditActorSource {
  id: string;
  username: string;
  role: string;
}

export interface AuditEntryInput {
  actor?: AuditActor | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  outcome?: AuditOutcome;
  detail?: string | null;
  ip?: string | null;
}

export interface AuditLog {
  id: string;
  actorId: string | null;
  actorUsername: string;
  actorRole: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  outcome: AuditOutcome;
  detail: string | null;
  ip: string | null;
  createdAt: string;
}

export interface ListAuditParams {
  page?: number;
  perPage?: number;
  action?: string;
  actor?: string;
  outcome?: AuditOutcome;
}

export interface ListAuditResult {
  logs: AuditLog[];
  total: number;
  page: number;
  perPage: number;
}

export interface AuditServiceOptions {
  db: DatabaseSync;
  now?: () => Date;
}

export interface AuditTrail {
  record(entry: AuditEntryInput): void;
  list(params?: ListAuditParams): ListAuditResult;
}

export class AuditError extends AppError {
  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(statusCode, code, message, details);
    this.name = "AuditError";
  }
}

interface AuditRow {
  id: string;
  actor_id: string | null;
  actor_username: string;
  actor_role: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  outcome: string;
  detail: string | null;
  ip: string | null;
  created_at: string;
}

const DEFAULT_PER_PAGE = 50;
const MAX_PER_PAGE = 200;
const MAX_DETAIL_LENGTH = 1000;
const MAX_FILTER_LENGTH = 128;

export function actorFromUser(user: AuditActorSource): AuditActor {
  return { id: user.id, username: user.username, role: user.role };
}

export class AuditService implements AuditTrail {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: AuditServiceOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
  }

  record(entry: AuditEntryInput): void {
    try {
      const actor = entry.actor ?? null;
      const detail =
        entry.detail === undefined || entry.detail === null
          ? null
          : entry.detail.slice(0, MAX_DETAIL_LENGTH);
      this.db
        .prepare(
          `INSERT INTO audit_logs
             (id, actor_id, actor_username, actor_role, action, target_type, target_id, outcome, detail, ip, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          actor?.id ?? null,
          actor?.username || "unknown",
          actor?.role ?? null,
          entry.action,
          entry.targetType ?? null,
          entry.targetId ?? null,
          entry.outcome ?? "success",
          detail,
          entry.ip ?? null,
          this.now().toISOString(),
        );
    } catch (error) {
      // Audit logging must never break the business operation it observes.
      console.error("failed to write audit log", error);
    }
  }

  list(params: ListAuditParams = {}): ListAuditResult {
    const page = requireInteger(params.page ?? 1, "page", Number.MAX_SAFE_INTEGER);
    const perPage = requireInteger(params.perPage ?? DEFAULT_PER_PAGE, "perPage", MAX_PER_PAGE);
    const action = optionalFilter(params.action, "action");
    const actor = optionalFilter(params.actor, "actor");
    const outcome = params.outcome ?? undefined;
    if (outcome !== undefined && outcome !== "success" && outcome !== "failure") {
      throw new AuditError(400, "invalid_input", "outcome must be success or failure");
    }

    const conditions: string[] = [];
    const values: string[] = [];
    if (action) {
      conditions.push("action = ?");
      values.push(action);
    }
    if (actor) {
      const pattern = `%${escapeLike(actor)}%`;
      conditions.push(
        "(actor_username LIKE ? ESCAPE '\\' OR actor_id LIKE ? ESCAPE '\\')",
      );
      values.push(pattern, pattern);
    }
    if (outcome) {
      conditions.push("outcome = ?");
      values.push(outcome);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM audit_logs ${where}`)
      .get(...values) as unknown as { count: number };
    const rows = this.db
      .prepare(
        `SELECT id, actor_id, actor_username, actor_role, action, target_type, target_id,
                outcome, detail, ip, created_at
           FROM audit_logs ${where}
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...values, perPage, (page - 1) * perPage) as unknown as AuditRow[];

    return {
      logs: rows.map(toAuditLog),
      total: Number(totalRow.count),
      page,
      perPage,
    };
  }
}

export const NOOP_AUDIT: AuditTrail = {
  record() {},
  list(params: ListAuditParams = {}): ListAuditResult {
    return {
      logs: [],
      total: 0,
      page: params.page ?? 1,
      perPage: params.perPage ?? DEFAULT_PER_PAGE,
    };
  },
};

export function parseAuditQuery(query: unknown): ListAuditParams {
  const input = (query ?? {}) as Record<string, unknown>;
  const pageRaw = queryString(input.page);
  const perPageRaw = queryString(input.perPage);
  const outcomeRaw = queryString(input.outcome)?.trim();
  return {
    page: pageRaw === undefined || pageRaw.trim() === "" ? 1 : Number(pageRaw),
    perPage:
      perPageRaw === undefined || perPageRaw.trim() === ""
        ? DEFAULT_PER_PAGE
        : Number(perPageRaw),
    action: queryString(input.action)?.trim() || undefined,
    actor: queryString(input.actor)?.trim() || undefined,
    outcome: outcomeRaw ? (outcomeRaw as AuditOutcome) : undefined,
  };
}

function toAuditLog(row: AuditRow): AuditLog {
  return {
    id: row.id,
    actorId: row.actor_id,
    actorUsername: row.actor_username,
    actorRole: row.actor_role,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    outcome: row.outcome as AuditOutcome,
    detail: row.detail,
    ip: row.ip,
    createdAt: row.created_at,
  };
}

function requireInteger(value: number, field: string, max: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new AuditError(
      400,
      "invalid_input",
      `${field} must be an integer between 1 and ${max}`,
    );
  }
  return value;
}

function optionalFilter(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new AuditError(400, "invalid_input", `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (trimmed.length > MAX_FILTER_LENGTH) {
    throw new AuditError(
      400,
      "invalid_input",
      `${field} must not exceed ${MAX_FILTER_LENGTH} characters`,
    );
  }
  return trimmed;
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}
