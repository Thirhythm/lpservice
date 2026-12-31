import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CloudChartTracker } from "./cloud.js";
import { AppError } from "./errors.js";
import {
  joinStoragePath,
  normalizeStoragePath,
  parentStoragePath,
} from "./paths.js";
import { StorageError, type StorageBackend } from "./storage.js";

export type CloudJobType = "rename" | "move" | "copy" | "remove";
export type CloudJobStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "rolled_back";

export interface CloudJobPayload {
  path?: string;
  name?: string;
  overwrite?: boolean;
  skipExisting?: boolean;
  merge?: boolean;
  srcDir?: string;
  dstDir?: string;
  dir?: string;
  names?: string[];
}

export type CloudJobStepKind = "copy" | "delete" | "delete-source";
export type CloudJobStepStatus = "pending" | "completed" | "skipped" | "failed";

export interface CloudJobStep {
  kind: CloudJobStepKind;
  source: string;
  dest: string | null;
  status: CloudJobStepStatus;
  existedBefore: boolean;
  overwrote: boolean;
  error: string | null;
}

export interface CloudJobView {
  id: string;
  type: CloudJobType;
  status: CloudJobStatus;
  processed: number;
  total: number;
  error: string | null;
  summary: string | null;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  payload: CloudJobPayload;
}

export interface CloudJobActor {
  id: string;
  role: string;
}

export interface CloudJobServiceOptions {
  db: DatabaseSync;
  storage: StorageBackend;
  basePath: string;
  chartTracker: CloudChartTracker;
  now?: () => Date;
  autoStart?: boolean;
}

interface CloudJobRow {
  id: string;
  type: string;
  status: string;
  payload: string;
  plan: string;
  processed: number;
  total: number;
  error: string | null;
  summary: string | null;
  created_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

const JOB_COLUMNS =
  "id, type, status, payload, plan, processed, total, error, summary, created_by, created_at, started_at, finished_at, updated_at";
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const INTERRUPTED_ERROR = "interrupted by server restart";

export class CloudJobError extends AppError {
  constructor(statusCode: number, code: string, message: string) {
    super(statusCode, code, message);
    this.name = "CloudJobError";
  }
}

export class CloudJobService {
  private readonly db: DatabaseSync;
  private readonly storage: StorageBackend;
  private readonly basePath: string;
  private readonly chartTracker: CloudChartTracker;
  private readonly now: () => Date;
  private readonly autoStart: boolean;
  private readonly queue: string[] = [];
  private running = false;
  private scheduled = false;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: CloudJobServiceOptions) {
    this.db = options.db;
    this.storage = options.storage;
    this.basePath = normalizeStoragePath(options.basePath);
    this.chartTracker = options.chartTracker;
    this.now = options.now ?? (() => new Date());
    this.autoStart = options.autoStart ?? true;
  }

  create(
    type: CloudJobType,
    payload: CloudJobPayload,
    createdBy: string | null,
  ): CloudJobView {
    const id = randomUUID();
    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO cloud_jobs
           (id, type, status, payload, plan, processed, total, error, summary, created_by, created_at, started_at, finished_at, updated_at)
         VALUES (?, ?, 'pending', ?, '[]', 0, 0, NULL, NULL, ?, ?, NULL, NULL, ?)`,
      )
      .run(id, type, JSON.stringify(payload), createdBy, timestamp, timestamp);
    if (this.autoStart) this.enqueue(id);
    return this.requireView(id);
  }

  get(id: string, actor: CloudJobActor): CloudJobView {
    return toView(this.requireAccessible(id, actor));
  }

  list(actor: CloudJobActor, options: { limit?: number } = {}): CloudJobView[] {
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new CloudJobError(
        400,
        "invalid_input",
        `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`,
      );
    }
    const rows = isPrivileged(actor)
      ? (this.db
          .prepare(
            `SELECT ${JOB_COLUMNS} FROM cloud_jobs
              ORDER BY created_at DESC, rowid DESC LIMIT ?`,
          )
          .all(limit) as unknown as CloudJobRow[])
      : (this.db
          .prepare(
            `SELECT ${JOB_COLUMNS} FROM cloud_jobs
              WHERE created_by = ?
              ORDER BY created_at DESC, rowid DESC LIMIT ?`,
          )
          .all(actor.id, limit) as unknown as CloudJobRow[]);
    return rows.map(toView);
  }

  async retry(id: string, actor: CloudJobActor): Promise<CloudJobView> {
    const row = this.requireAccessible(id, actor);
    if (row.status !== "failed") {
      throw new CloudJobError(
        409,
        "invalid_state",
        `cloud job is ${row.status} and cannot be retried`,
      );
    }
    const steps = parseSteps(row.plan).map((step) =>
      step.status === "failed"
        ? { ...step, status: "pending" as const, error: null }
        : step,
    );
    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE cloud_jobs
            SET status = 'pending', error = NULL, summary = NULL, plan = ?,
                processed = ?, total = ?, finished_at = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        JSON.stringify(steps),
        countProcessed(steps),
        steps.length,
        timestamp,
        id,
      );
    if (this.autoStart) this.enqueue(id);
    return this.requireView(id);
  }

  async rollback(id: string, actor: CloudJobActor): Promise<CloudJobView> {
    const row = this.requireAccessible(id, actor);
    if (row.type === "remove") {
      throw new CloudJobError(
        409,
        "job_not_rollbackable",
        "remove jobs cannot be rolled back",
      );
    }
    if (row.status !== "failed") {
      throw new CloudJobError(
        409,
        "invalid_state",
        `cloud job is ${row.status} and cannot be rolled back`,
      );
    }
    const steps = parseSteps(row.plan);
    const actionable = steps.some(
      (step) =>
        step.status === "completed" &&
        (step.kind === "copy" || step.kind === "delete-source" || step.kind === "delete"),
    );
    if (!actionable) {
      throw new CloudJobError(
        409,
        "job_not_rollbackable",
        "cloud job has no completed steps to roll back",
      );
    }

    let deleted = 0;
    let restored = 0;
    const unrestorable: string[] = [];
    const failures: string[] = [];
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index] as CloudJobStep;
      if (step.status !== "completed") continue;
      if (step.kind === "copy") {
        if (!step.dest) continue;
        if (step.existedBefore || step.overwrote) {
          unrestorable.push(step.dest);
          continue;
        }
        try {
          await this.storage.deleteFile(this.toStorage(step.dest));
          deleted += 1;
        } catch (error) {
          failures.push(`${step.dest}: ${errorMessage(error)}`);
        }
        continue;
      }
      if (step.kind === "delete-source") {
        if (!step.dest) continue;
        try {
          await this.storage.copyFile(
            this.toStorage(step.dest),
            this.toStorage(step.source),
            { overwrite: true },
          );
          restored += 1;
        } catch (error) {
          failures.push(`${step.source}: ${errorMessage(error)}`);
        }
        continue;
      }
      unrestorable.push(step.source);
    }

    const parts = [`deleted=${deleted}`, `restored=${restored}`];
    if (unrestorable.length > 0) parts.push(`unrestorable=${unrestorable.join(", ")}`);
    if (failures.length > 0) parts.push(`errors=${failures.join("; ")}`);
    const summary = `rollback: ${parts.join("; ")}`;
    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE cloud_jobs
            SET status = 'rolled_back', summary = ?, finished_at = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(summary, timestamp, timestamp, id);
    return this.requireView(id);
  }

  recoverInterrupted(): number {
    const timestamp = this.now().toISOString();
    const result = this.db
      .prepare(
        `UPDATE cloud_jobs
            SET status = 'failed', error = ?, finished_at = ?, updated_at = ?
          WHERE status = 'running'`,
      )
      .run(INTERRUPTED_ERROR, timestamp, timestamp);
    return Number(result.changes);
  }

  async runPending(): Promise<void> {
    const rows = this.db
      .prepare(
        `SELECT id FROM cloud_jobs
          WHERE status = 'pending'
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as unknown as Array<{ id: string }>;
    for (const row of rows) {
      if (!this.queue.includes(row.id)) this.queue.push(row.id);
    }
    if (this.queue.length > 0) this.schedulePump();
    await this.whenIdle();
  }

  whenIdle(): Promise<void> {
    if (!this.running && !this.scheduled && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private enqueue(id: string): void {
    if (!this.queue.includes(id)) this.queue.push(id);
    this.schedulePump();
  }

  private schedulePump(): void {
    if (this.running || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const id = this.queue.shift() as string;
        try {
          await this.execute(id);
        } catch {
          // execute persists terminal state; a failing job must not stall the queue.
        }
      }
    } finally {
      this.running = false;
      if (this.queue.length > 0) {
        this.schedulePump();
      } else {
        this.resolveIdle();
      }
    }
  }

  private resolveIdle(): void {
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const resolve of waiters) resolve();
  }

  private async execute(id: string): Promise<void> {
    const row = this.findRow(id);
    if (!row || row.status !== "pending") return;
    const payload = parsePayload(row.payload);
    const startedAt = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE cloud_jobs
            SET status = 'running', error = NULL, started_at = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(startedAt, startedAt, id);

    let steps = parseSteps(row.plan);
    try {
      if (steps.length === 0) {
        steps = await this.buildPlan(row.type as CloudJobType, payload);
        this.saveProgress(id, steps);
      }
      for (const step of steps) {
        if (step.status === "completed" || step.status === "skipped") continue;
        if (step.status === "failed") {
          step.status = "pending";
          step.error = null;
        }
        try {
          await this.runStep(step);
          step.status = "completed";
          step.error = null;
          this.saveProgress(id, steps);
        } catch (error) {
          step.status = "failed";
          step.error = errorMessage(error);
          this.failJob(id, step.error, steps);
          return;
        }
      }
      this.applyChartUpdates(row.type as CloudJobType, payload);
      const timestamp = this.now().toISOString();
      this.db
        .prepare(
          `UPDATE cloud_jobs
              SET status = 'completed', error = NULL, plan = ?, processed = ?, total = ?,
                  finished_at = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(
          JSON.stringify(steps),
          countProcessed(steps),
          steps.length,
          timestamp,
          timestamp,
          id,
        );
    } catch (error) {
      this.failJob(id, errorMessage(error), steps);
    }
  }

  private async runStep(step: CloudJobStep): Promise<void> {
    if (step.kind === "copy") {
      if (!step.dest) throw new Error("copy step is missing a destination");
      // Planning already authorized overwrites, so retries can resume idempotently.
      await this.storage.copyFile(
        this.toStorage(step.source),
        this.toStorage(step.dest),
        { overwrite: true },
      );
      return;
    }
    await this.storage.deleteFile(this.toStorage(step.source));
  }

  private async buildPlan(
    type: CloudJobType,
    payload: CloudJobPayload,
  ): Promise<CloudJobStep[]> {
    switch (type) {
      case "rename":
        return this.buildRenamePlan(payload);
      case "move":
        return this.buildTransferPlan(payload, true);
      case "copy":
        return this.buildTransferPlan(payload, false);
      case "remove":
        return this.buildRemovePlan(payload);
    }
  }

  private async buildRenamePlan(payload: CloudJobPayload): Promise<CloudJobStep[]> {
    const source = normalizeStoragePath(String(payload.path ?? "/"));
    const name = String(payload.name ?? "");
    const overwrite = payload.overwrite === true;
    const dest = joinStoragePath(parentStoragePath(source), `/${name}`);
    if (source === dest) return [];

    const info = await this.storage.getInfo(this.toStorage(source));
    const copySteps: CloudJobStep[] = [];
    const deleteSteps: CloudJobStep[] = [];
    if (!info.is_dir) {
      const destExists = await this.exists(this.toStorage(dest));
      if (destExists && !overwrite) {
        throw new CloudJobError(409, "conflict", `destination already exists: ${dest}`);
      }
      copySteps.push(makeCopyStep(source, dest, destExists));
      deleteSteps.push(makeDeleteSourceStep(source, dest));
      return [...copySteps, ...deleteSteps];
    }

    const sourceStorage = this.toStorage(source);
    const files = await this.storage.listFilePaths(sourceStorage);
    if (files.length === 0) {
      throw new CloudJobError(404, "not_found", `storage path not found: ${source}`);
    }
    for (const file of files) {
      const relative = relativeFromStorage(sourceStorage, file);
      const fileSource = joinStoragePath(source, `/${relative}`);
      const fileDest = joinStoragePath(dest, `/${relative}`);
      const destExists = await this.exists(this.toStorage(fileDest));
      if (destExists && !overwrite) {
        throw new CloudJobError(409, "conflict", `destination already exists: ${dest}`);
      }
      copySteps.push(makeCopyStep(fileSource, fileDest, destExists));
      deleteSteps.push(makeDeleteSourceStep(fileSource, fileDest));
    }
    return [...copySteps, ...deleteSteps];
  }

  private async buildTransferPlan(
    payload: CloudJobPayload,
    move: boolean,
  ): Promise<CloudJobStep[]> {
    const srcDir = normalizeStoragePath(String(payload.srcDir ?? "/"));
    const dstDir = normalizeStoragePath(String(payload.dstDir ?? "/"));
    const names = Array.isArray(payload.names) ? payload.names.map(String) : [];
    const allowOverwrite = payload.overwrite === true || payload.merge === true;
    const skipExisting = payload.skipExisting === true;
    const copySteps: CloudJobStep[] = [];
    const deleteSteps: CloudJobStep[] = [];

    for (const name of names) {
      const source = joinStoragePath(srcDir, name);
      const dest = joinStoragePath(dstDir, name);
      const info = await this.storage.getInfo(this.toStorage(source));
      if (!info.is_dir) {
        await this.planFileCopy(
          source,
          dest,
          dest,
          allowOverwrite,
          skipExisting,
          move,
          copySteps,
          deleteSteps,
        );
        continue;
      }
      const sourceStorage = this.toStorage(source);
      const files = await this.storage.listFilePaths(sourceStorage);
      if (files.length === 0) continue;
      for (const file of files) {
        const relative = relativeFromStorage(sourceStorage, file);
        const fileSource = joinStoragePath(source, `/${relative}`);
        const fileDest = joinStoragePath(dest, `/${relative}`);
        await this.planFileCopy(
          fileSource,
          fileDest,
          dest,
          allowOverwrite,
          skipExisting,
          move,
          copySteps,
          deleteSteps,
        );
      }
    }
    return [...copySteps, ...deleteSteps];
  }

  private async buildRemovePlan(payload: CloudJobPayload): Promise<CloudJobStep[]> {
    const dir = normalizeStoragePath(String(payload.dir ?? "/"));
    const names = Array.isArray(payload.names) ? payload.names.map(String) : [];
    const steps: CloudJobStep[] = [];
    for (const name of names) {
      const source = joinStoragePath(dir, name);
      const info = await this.getInfoOrNull(this.toStorage(source));
      if (!info) continue;
      if (!info.is_dir) {
        steps.push(makeDeleteStep(source));
        continue;
      }
      const sourceStorage = this.toStorage(source);
      const files = await this.storage.listFilePaths(sourceStorage);
      for (const file of files) {
        const relative = relativeFromStorage(sourceStorage, file);
        steps.push(makeDeleteStep(joinStoragePath(source, `/${relative}`)));
      }
    }
    return steps;
  }

  private async planFileCopy(
    source: string,
    dest: string,
    conflictLabel: string,
    allowOverwrite: boolean,
    skipExisting: boolean,
    move: boolean,
    copySteps: CloudJobStep[],
    deleteSteps: CloudJobStep[],
  ): Promise<void> {
    const destExists = await this.exists(this.toStorage(dest));
    if (destExists) {
      if (skipExisting) {
        copySteps.push({
          kind: "copy",
          source,
          dest,
          status: "skipped",
          existedBefore: true,
          overwrote: false,
          error: null,
        });
        return;
      }
      if (!allowOverwrite) {
        throw new CloudJobError(
          409,
          "conflict",
          `destination already exists: ${conflictLabel}`,
        );
      }
    }
    copySteps.push(makeCopyStep(source, dest, destExists));
    if (move) deleteSteps.push(makeDeleteSourceStep(source, dest));
  }

  private applyChartUpdates(type: CloudJobType, payload: CloudJobPayload): void {
    const names = Array.isArray(payload.names) ? payload.names.map(String) : [];
    if (type === "move" || type === "copy") {
      const srcDir = normalizeStoragePath(String(payload.srcDir ?? "/"));
      const dstDir = normalizeStoragePath(String(payload.dstDir ?? "/"));
      for (const name of names) {
        const from = joinStoragePath(srcDir, name);
        const to = joinStoragePath(dstDir, name);
        if (type === "move") this.chartTracker.renamePath(from, to);
        else this.chartTracker.copyPath(from, to);
      }
      return;
    }
    if (type === "rename") {
      const source = normalizeStoragePath(String(payload.path ?? "/"));
      const dest = joinStoragePath(
        parentStoragePath(source),
        `/${String(payload.name ?? "")}`,
      );
      this.chartTracker.renamePath(source, dest);
      return;
    }
    if (type === "remove") {
      const dir = normalizeStoragePath(String(payload.dir ?? "/"));
      for (const name of names) {
        this.chartTracker.removeTree(joinStoragePath(dir, name));
      }
    }
  }

  private saveProgress(id: string, steps: CloudJobStep[]): void {
    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE cloud_jobs
            SET plan = ?, processed = ?, total = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        JSON.stringify(steps),
        countProcessed(steps),
        steps.length,
        timestamp,
        id,
      );
  }

  private failJob(id: string, error: string, steps: CloudJobStep[]): void {
    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE cloud_jobs
            SET status = 'failed', error = ?, plan = ?, processed = ?, total = ?,
                finished_at = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        error,
        JSON.stringify(steps),
        countProcessed(steps),
        steps.length,
        timestamp,
        timestamp,
        id,
      );
  }

  private requireAccessible(id: string, actor: CloudJobActor): CloudJobRow {
    const row = this.findRow(id);
    if (!row) throw new CloudJobError(404, "job_not_found", "cloud job not found");
    if (!isPrivileged(actor) && row.created_by !== actor.id) {
      throw new CloudJobError(
        403,
        "forbidden",
        "you may only access your own cloud jobs",
      );
    }
    return row;
  }

  private requireView(id: string): CloudJobView {
    const row = this.findRow(id);
    if (!row) throw new CloudJobError(404, "job_not_found", "cloud job not found");
    return toView(row);
  }

  private findRow(id: string): CloudJobRow | undefined {
    return this.db
      .prepare(`SELECT ${JOB_COLUMNS} FROM cloud_jobs WHERE id = ?`)
      .get(id) as unknown as CloudJobRow | undefined;
  }

  private async exists(storagePath: string): Promise<boolean> {
    return (await this.getInfoOrNull(storagePath)) !== null;
  }

  private async getInfoOrNull(storagePath: string) {
    try {
      return await this.storage.getInfo(storagePath);
    } catch (error) {
      if (error instanceof StorageError && error.status === 404) return null;
      throw error;
    }
  }

  private toStorage(displayPath: string): string {
    return joinStoragePath(this.basePath, displayPath);
  }
}

function isPrivileged(actor: CloudJobActor): boolean {
  return actor.role === "admin" || actor.role === "superadmin";
}

function makeCopyStep(
  source: string,
  dest: string,
  existedBefore: boolean,
): CloudJobStep {
  return {
    kind: "copy",
    source,
    dest,
    status: "pending",
    existedBefore,
    overwrote: existedBefore,
    error: null,
  };
}

function makeDeleteSourceStep(source: string, dest: string): CloudJobStep {
  return {
    kind: "delete-source",
    source,
    dest,
    status: "pending",
    existedBefore: false,
    overwrote: false,
    error: null,
  };
}

function makeDeleteStep(source: string): CloudJobStep {
  return {
    kind: "delete",
    source,
    dest: null,
    status: "pending",
    existedBefore: false,
    overwrote: false,
    error: null,
  };
}

function countProcessed(steps: CloudJobStep[]): number {
  let count = 0;
  for (const step of steps) {
    if (step.status === "completed" || step.status === "skipped") count += 1;
  }
  return count;
}

function relativeFromStorage(rootStorage: string, filePath: string): string {
  const root = normalizeStoragePath(rootStorage);
  const full = normalizeStoragePath(filePath);
  const prefix = root === "/" ? "/" : `${root}/`;
  if (!full.startsWith(prefix)) {
    throw new Error(`storage path ${full} is outside ${root}`);
  }
  return full.slice(prefix.length);
}

function parsePayload(raw: string): CloudJobPayload {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as CloudJobPayload)
      : {};
  } catch {
    return {};
  }
}

function parseSteps(raw: string): CloudJobStep[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CloudJobStep[]) : [];
  } catch {
    return [];
  }
}

function toView(row: CloudJobRow): CloudJobView {
  return {
    id: row.id,
    type: row.type as CloudJobType,
    status: row.status as CloudJobStatus,
    processed: Number(row.processed),
    total: Number(row.total),
    error: row.error ?? null,
    summary: row.summary ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
    updatedAt: row.updated_at,
    payload: parsePayload(row.payload),
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}
