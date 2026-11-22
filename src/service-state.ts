import type { DatabaseSync } from "node:sqlite";

export type ServiceMode = "running" | "maintenance";

export interface ServiceState {
  mode: ServiceMode;
  updatedAt: string | null;
}

export interface ServiceStateStoreOptions {
  db: DatabaseSync;
  now?: () => Date;
}

const SERVICE_MODE_KEY = "service_mode";

export function isServiceMode(value: unknown): value is ServiceMode {
  return value === "running" || value === "maintenance";
}

export class ServiceStateStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: ServiceStateStoreOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
  }

  get(): ServiceState {
    const row = this.db
      .prepare("SELECT value, updated_at FROM settings WHERE key = ?")
      .get(SERVICE_MODE_KEY) as unknown as
      | { value: string; updated_at: string }
      | undefined;
    if (!row || !isServiceMode(row.value)) {
      return { mode: "running", updatedAt: null };
    }
    return { mode: row.value, updatedAt: row.updated_at };
  }

  isMaintenance(): boolean {
    return this.get().mode === "maintenance";
  }

  setMode(mode: ServiceMode): ServiceState {
    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(SERVICE_MODE_KEY, mode, timestamp);
    return { mode, updatedAt: timestamp };
  }
}
