import { randomUUID } from "node:crypto";
import { type ModuleName, resolveModule } from "./modules.js";
import { joinStoragePath } from "./paths.js";
import type { Sha256Service } from "./sha256.js";
import type { StorageBackend } from "./storage.js";

export type Sha256JobStatus = "pending" | "running" | "completed" | "failed";

export interface Sha256JobView {
  id: string;
  module: ModuleName;
  status: Sha256JobStatus;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Sha256JobServiceOptions {
  storage: StorageBackend;
  sha256: Sha256Service;
  basePath: string;
  now?: () => Date;
  retentionMs?: number;
  maxEntries?: number;
}

interface Sha256JobRecord {
  id: string;
  module: ModuleName;
  modulePath: string;
  status: Sha256JobStatus;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

const DEFAULT_RETENTION_MS = 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 100;

// In-memory job registry: jobs are lost on restart.
export class Sha256JobService {
  private readonly storage: StorageBackend;
  private readonly sha256: Sha256Service;
  private readonly basePath: string;
  private readonly now: () => Date;
  private readonly retentionMs: number;
  private readonly maxEntries: number;
  private readonly jobs = new Map<string, Sha256JobRecord>();
  private readonly queue: string[] = [];
  private running = false;
  private scheduled = false;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: Sha256JobServiceOptions) {
    this.storage = options.storage;
    this.sha256 = options.sha256;
    this.basePath = options.basePath;
    this.now = options.now ?? (() => new Date());
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  start(rawModule: unknown): Sha256JobView {
    const module = resolveModule(rawModule, this.basePath);
    this.prune();
    const active = this.findActive(module.name);
    if (active) return toView(active);

    const id = randomUUID();
    const job: Sha256JobRecord = {
      id,
      module: module.name,
      modulePath: module.storagePath,
      status: "pending",
      total: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      error: null,
      createdAt: this.now().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    this.jobs.set(id, job);
    this.enqueue(id);
    return toView(job);
  }

  get(id: string): Sha256JobView | undefined {
    this.prune();
    const job = this.jobs.get(id);
    return job ? toView(job) : undefined;
  }

  whenIdle(): Promise<void> {
    if (!this.running && !this.scheduled && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private findActive(module: ModuleName): Sha256JobRecord | undefined {
    for (const job of this.jobs.values()) {
      if (job.module !== module) continue;
      if (job.status === "pending" || job.status === "running") return job;
    }
    return undefined;
  }

  private prune(): void {
    const cutoff = this.now().getTime() - this.retentionMs;
    for (const [id, job] of this.jobs) {
      if (job.finishedAt === null) continue;
      if (Date.parse(job.finishedAt) < cutoff) this.jobs.delete(id);
    }
    if (this.jobs.size <= this.maxEntries) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= this.maxEntries) break;
      if (job.status === "pending" || job.status === "running") continue;
      this.jobs.delete(id);
    }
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
          // execute records terminal state; a failing job must not stall the queue.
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
    const job = this.jobs.get(id);
    if (!job || job.status !== "pending") return;
    job.status = "running";
    job.startedAt = this.now().toISOString();
    try {
      const files = (await this.storage.listFiles(job.modulePath)).filter(
        (file) => !file.is_dir,
      );
      const inputs = files.map((file) => ({
        path: joinStoragePath(job.modulePath, file.name),
        file,
      }));
      job.total = inputs.length;
      await this.sha256.getHashesDetailed(inputs, (_path, result) => {
        job.processed += 1;
        if ("sha256" in result) job.succeeded += 1;
        else job.failed += 1;
      });
      try {
        await this.sha256.finalize(
          job.modulePath,
          inputs.map((input) => input.path),
        );
      } catch {
        job.error = "failed to persist SHA256 cache";
        job.status = "failed";
        return;
      }
      job.status = "completed";
    } catch (error) {
      job.error = errorMessage(error);
      job.status = "failed";
    } finally {
      job.finishedAt = this.now().toISOString();
    }
  }
}

function toView(job: Sha256JobRecord): Sha256JobView {
  return {
    id: job.id,
    module: job.module,
    status: job.status,
    total: job.total,
    processed: job.processed,
    succeeded: job.succeeded,
    failed: job.failed,
    error: job.error,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "failed to refresh SHA256 cache";
}
