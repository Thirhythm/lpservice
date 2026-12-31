import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface HashCacheEntry {
  size: number;
  modified: string;
  sha256: string;
  updatedAt: string;
}

interface CacheFile {
  version: 1;
  entries: Record<string, HashCacheEntry>;
}

export class HashCache {
  private readonly entries = new Map<string, HashCacheEntry>();
  private saveChain: Promise<void> = Promise.resolve();
  private revision = 0;
  private dirty = false;

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.dirty = false;
        return;
      }
      throw error;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<CacheFile>;
      if (parsed.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null) {
        throw new Error("unsupported cache format");
      }
      for (const [key, value] of Object.entries(parsed.entries)) {
        if (isCacheEntry(value)) this.entries.set(key, value);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`ignoring invalid hash cache ${this.filePath}: ${reason}`);
      this.entries.clear();
    }
    this.dirty = false;
  }

  get(key: string, size: number, modified: string): string | undefined {
    const entry = this.entries.get(key);
    if (!entry || entry.size !== size || entry.modified !== modified) return undefined;
    return entry.sha256;
  }

  set(key: string, size: number, modified: string, sha256: string): void {
    this.entries.set(key, {
      size,
      modified,
      sha256,
      updatedAt: new Date().toISOString(),
    });
    this.markDirty();
  }

  prune(prefix: string, keep: ReadonlySet<string>): void {
    const directory = prefix.endsWith("/") ? prefix : `${prefix}/`;
    let removed = false;
    for (const key of this.entries.keys()) {
      if (key.startsWith(directory) && !keep.has(key)) {
        this.entries.delete(key);
        removed = true;
      }
    }
    if (removed) this.markDirty();
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    const revision = this.revision;
    const snapshot = JSON.stringify({
      version: 1,
      entries: Object.fromEntries(this.entries),
    } satisfies CacheFile);

    this.saveChain = this.saveChain
      .catch(() => undefined)
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const temporary = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(temporary, snapshot, "utf8");
        await rename(temporary, this.filePath);
        if (this.revision === revision) this.dirty = false;
      });

    return this.saveChain;
  }

  private markDirty(): void {
    this.revision += 1;
    this.dirty = true;
  }
}

function isCacheEntry(value: unknown): value is HashCacheEntry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<HashCacheEntry>;
  return (
    typeof candidate.size === "number" &&
    typeof candidate.modified === "string" &&
    typeof candidate.sha256 === "string" &&
    /^[a-f0-9]{64}$/i.test(candidate.sha256)
  );
}
