import { createHash } from "node:crypto";
import type { HashCache } from "./hash.js";
import type { StorageBackend, StorageFileObject } from "./storage.js";

export interface Sha256ServiceOptions {
  cache: HashCache;
  storage: StorageBackend;
  concurrency: number;
}

export interface HashInput {
  path: string;
  file: StorageFileObject;
}

export type HashResult = { sha256: string } | { error: string };
export type HashProgressCallback = (path: string, result: HashResult) => void;

export class HashComputationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HashComputationError";
  }
}

export class Sha256Service {
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(private readonly options: Sha256ServiceOptions) {}

  async getHashesDetailed(
    inputs: readonly HashInput[],
    onProgress?: HashProgressCallback,
  ): Promise<Map<string, HashResult>> {
    const results = new Map<string, HashResult>();
    await mapLimit(inputs, this.options.concurrency, async (input) => {
      let result: HashResult;
      try {
        result = { sha256: await this.getHash(input.path, input.file) };
      } catch (error) {
        result = { error: describeHashError(error, input.file.name) };
      }
      results.set(input.path, result);
      if (onProgress) {
        try {
          onProgress(input.path, result);
        } catch {
          // Progress listeners must not break hashing.
        }
      }
    });
    return results;
  }

  async finalize(modulePath: string, keys: readonly string[]): Promise<void> {
    this.options.cache.prune(modulePath, new Set(keys));
    await this.options.cache.save();
  }

  private async getHash(storagePath: string, file: StorageFileObject): Promise<string> {
    const modified = file.modified ?? "";
    const cached = this.options.cache.get(storagePath, file.size, modified);
    if (cached) return cached;

    const dedupeKey = `${storagePath}|${file.size}|${modified}`;
    const running = this.inflight.get(dedupeKey);
    if (running) return running;

    const task = (async () => {
      let computed: { sha256: string; size: number };
      try {
        computed = await sha256StorageObject(this.options.storage, storagePath);
      } catch (error) {
        throw new HashComputationError(`failed to compute SHA256 for ${file.name}`, {
          cause: error,
        });
      }

      if (computed.size !== file.size) {
        throw new HashComputationError(
          `file changed while hashing ${file.name} (expected ${file.size} bytes, read ${computed.size})`,
        );
      }

      this.options.cache.set(storagePath, file.size, modified, computed.sha256);
      return computed.sha256;
    })();

    this.inflight.set(dedupeKey, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(dedupeKey);
    }
  }
}

async function sha256StorageObject(
  storage: StorageBackend,
  storagePath: string,
): Promise<{ sha256: string; size: number }> {
  const download = await storage.download(storagePath);
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of download.body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    hash.update(buffer);
    size += buffer.length;
  }
  return { sha256: hash.digest("hex"), size };
}

function describeHashError(error: unknown, name: string): string {
  if (error instanceof HashComputationError) return error.message;
  return `failed to compute SHA256 for ${name}`;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  operation: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await operation(items[index] as T);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
