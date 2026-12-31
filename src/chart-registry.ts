import type { DatabaseSync } from "node:sqlite";
import { normalizeUsername } from "./validation.js";

export type ChartStatus = "pending" | "published";

export interface ChartRecord {
  path: string;
  name: string;
  title: string;
  creator: string;
  ownerId: string | null;
  size: number;
  modified: string;
  status: ChartStatus;
}

export interface ChartRegistryOptions {
  db: DatabaseSync;
  now?: () => Date;
}

interface ChartRow {
  path: string;
  name: string;
  title: string;
  creator: string;
  owner_id: string | null;
  size: number;
  modified: string;
  status: string;
}

export function chartStatusForPath(chartPath: string): ChartStatus | null {
  if (chartPath.startsWith("/SongPackages/Pending/")) return "pending";
  if (chartPath.startsWith("/SongPackages/Sympathy/")) return "published";
  if (chartPath.startsWith("/SongPackages/Album/")) return "published";
  return null;
}

export class ChartRegistry {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: ChartRegistryOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
  }

  add(record: ChartRecord): void {
    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO charts
           (path, name, title, creator, creator_lower, owner_id, size, modified, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.path,
        record.name,
        record.title,
        record.creator,
        normalizeUsername(record.creator),
        record.ownerId ?? null,
        record.size,
        record.modified,
        record.status,
        timestamp,
        timestamp,
      );
  }

  findByPath(chartPath: string): ChartRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT path, name, title, creator, owner_id, size, modified, status FROM charts WHERE path = ?",
      )
      .get(chartPath) as unknown as ChartRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  listByOwner(ownerId: string): ChartRecord[] {
    const rows = this.db
      .prepare(
        `SELECT path, name, title, creator, owner_id, size, modified, status
           FROM charts
          WHERE owner_id = ?`,
      )
      .all(ownerId) as unknown as ChartRow[];
    return rows.map(toRecord);
  }

  remove(chartPath: string): void {
    this.db.prepare("DELETE FROM charts WHERE path = ?").run(chartPath);
  }

  renamePath(oldPath: string, newPath: string): void {
    const records = this.listUnder(oldPath);
    if (records.length === 0) return;
    const timestamp = this.now().toISOString();
    const update = this.db.prepare(
      `UPDATE OR REPLACE charts
          SET path = ?, name = ?, status = ?, updated_at = ?
        WHERE path = ?`,
    );
    const remove = this.db.prepare("DELETE FROM charts WHERE path = ?");
    for (const record of records) {
      const nextPath = `${newPath}${record.path.slice(oldPath.length)}`;
      const status = chartStatusForPath(nextPath);
      if (!status) {
        remove.run(record.path);
        continue;
      }
      update.run(nextPath, basename(nextPath), status, timestamp, record.path);
    }
  }

  copyPath(srcPath: string, dstPath: string): void {
    const records = this.listUnder(srcPath);
    if (records.length === 0) return;
    const timestamp = this.now().toISOString();
    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO charts
         (path, name, title, creator, creator_lower, owner_id, size, modified, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const record of records) {
      const nextPath = `${dstPath}${record.path.slice(srcPath.length)}`;
      const status = chartStatusForPath(nextPath);
      if (!status) continue;
      insert.run(
        nextPath,
        basename(nextPath),
        record.title,
        record.creator,
        normalizeUsername(record.creator),
        record.ownerId ?? null,
        record.size,
        record.modified,
        status,
        timestamp,
        timestamp,
      );
    }
  }

  removeTree(chartPath: string): void {
    for (const record of this.listUnder(chartPath)) {
      this.remove(record.path);
    }
  }

  private listUnder(prefixPath: string): ChartRecord[] {
    const rows = this.db
      .prepare("SELECT path, name, title, creator, owner_id, size, modified, status FROM charts")
      .all() as unknown as ChartRow[];
    return rows
      .filter(
        (row) => row.path === prefixPath || row.path.startsWith(`${prefixPath}/`),
      )
      .map(toRecord);
  }
}

function toRecord(row: ChartRow): ChartRecord {
  return {
    path: row.path,
    name: row.name,
    title: row.title,
    creator: row.creator,
    ownerId: row.owner_id ?? null,
    size: row.size,
    modified: row.modified,
    status: row.status === "published" ? "published" : "pending",
  };
}

function basename(chartPath: string): string {
  return chartPath.slice(chartPath.lastIndexOf("/") + 1);
}
