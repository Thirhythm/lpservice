import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { HashCache } from "../src/hash.js";
import { Sha256Service } from "../src/sha256.js";
import type { StorageBackend } from "../src/storage.js";

const HELLO_SHA256 = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

test("HashCache invalidates entries when size or modified time changes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-cache-"));
  const cachePath = path.join(directory, "nested", "hash-cache.json");
  const cache = new HashCache(cachePath);

  cache.set("/SongPackages/Sympathy/a.zip", 10, "2026-01-01T00:00:00Z", HELLO_SHA256);
  assert.equal(
    cache.get("/SongPackages/Sympathy/a.zip", 10, "2026-01-01T00:00:00Z"),
    HELLO_SHA256,
  );
  assert.equal(cache.get("/SongPackages/Sympathy/a.zip", 11, "2026-01-01T00:00:00Z"), undefined);
  assert.equal(cache.get("/SongPackages/Sympathy/a.zip", 10, "2026-01-02T00:00:00Z"), undefined);

  await cache.save();
  const persisted = JSON.parse(await readFile(cachePath, "utf8")) as {
    entries: Record<string, { sha256: string }>;
  };
  assert.equal(persisted.entries["/SongPackages/Sympathy/a.zip"]?.sha256, HELLO_SHA256);

  const reloaded = new HashCache(cachePath);
  await reloaded.load();
  assert.equal(
    reloaded.get("/SongPackages/Sympathy/a.zip", 10, "2026-01-01T00:00:00Z"),
    HELLO_SHA256,
  );
});

test("HashCache prunes files that disappeared from a module", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-prune-"));
  const cache = new HashCache(path.join(directory, "hash-cache.json"));
  cache.set("/SongPackages/Sympathy/a.zip", 1, "m1", HELLO_SHA256);
  cache.set("/SongPackages/Sympathy/b.zip", 2, "m2", HELLO_SHA256);
  cache.set("/SongPackages/Other/c.zip", 3, "m3", HELLO_SHA256);

  cache.prune("/SongPackages/Sympathy", new Set(["/SongPackages/Sympathy/a.zip"]));

  assert.equal(cache.get("/SongPackages/Sympathy/a.zip", 1, "m1"), HELLO_SHA256);
  assert.equal(cache.get("/SongPackages/Sympathy/b.zip", 2, "m2"), undefined);
  assert.equal(cache.get("/SongPackages/Other/c.zip", 3, "m3"), HELLO_SHA256);
});

test("HashCache skips rewriting the file when nothing changed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "lpservice-clean-"));
  const cachePath = path.join(directory, "hash-cache.json");
  const cache = new HashCache(cachePath);
  await cache.load();

  await cache.save();
  await assert.rejects(readFile(cachePath, "utf8"));

  cache.set("/SongPackages/Sympathy/a.zip", 10, "m1", HELLO_SHA256);
  await cache.save();
  const saved = await readFile(cachePath, "utf8");
  assert.match(saved, /a\.zip/);

  await writeFile(cachePath, "sentinel", "utf8");
  await cache.save();
  assert.equal(await readFile(cachePath, "utf8"), "sentinel");

  cache.prune("/SongPackages/Sympathy", new Set(["/SongPackages/Sympathy/a.zip"]));
  await cache.save();
  assert.equal(await readFile(cachePath, "utf8"), "sentinel");

  cache.prune("/SongPackages/Sympathy", new Set());
  await cache.save();
  assert.notEqual(await readFile(cachePath, "utf8"), "sentinel");

  const reloaded = new HashCache(cachePath);
  await reloaded.load();
  await writeFile(cachePath, "sentinel-2", "utf8");
  await reloaded.save();
  assert.equal(await readFile(cachePath, "utf8"), "sentinel-2");
});

test("Sha256Service isolates per-file failures and keeps hashing the rest", async () => {
  const calls: string[] = [];
  const storage = {
    async download(storagePath: string) {
      calls.push(storagePath);
      if (storagePath.endsWith("/a.zip")) throw new Error("storage offline");
      if (storagePath.endsWith("/b.zip")) {
        return { status: 200, body: Readable.from([Buffer.from("bb")]) };
      }
      return { status: 200, body: Readable.from([Buffer.from("cc")]) };
    },
  } as unknown as StorageBackend;
  const cache = new HashCache(path.join(tmpdir(), `lpservice-sha-${process.pid}-${Date.now()}.json`));
  const service = new Sha256Service({ cache, storage, concurrency: 1 });
  const inputs = ["a.zip", "b.zip", "c.zip"].map((name) => ({
    path: `/m/${name}`,
    file: { name, size: 2, is_dir: false, modified: "m1" },
  }));
  const progress: string[] = [];

  const results = await service.getHashesDetailed(inputs, (storagePath) => {
    progress.push(storagePath);
  });

  assert.deepEqual(calls, ["/m/a.zip", "/m/b.zip", "/m/c.zip"]);
  assert.deepEqual(progress, ["/m/a.zip", "/m/b.zip", "/m/c.zip"]);
  const failed = results.get("/m/a.zip") as { error?: string };
  assert.match(failed.error ?? "", /a\.zip/);
  assert.deepEqual(results.get("/m/b.zip"), { sha256: sha256Hex("bb") });
  assert.deepEqual(results.get("/m/c.zip"), { sha256: sha256Hex("cc") });
  assert.equal(cache.get("/m/a.zip", 2, "m1"), undefined);
  assert.equal(cache.get("/m/b.zip", 2, "m1"), sha256Hex("bb"));
});

test("Sha256Service dedupes in-flight downloads and does not cache failures", async () => {
  const calls: string[] = [];
  let failing = true;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const storage = {
    async download(storagePath: string) {
      calls.push(storagePath);
      if (storagePath.endsWith("/a.zip")) {
        if (failing) throw new Error("storage offline");
        return { status: 200, body: Readable.from([Buffer.from("aa")]) };
      }
      await gate;
      return { status: 200, body: Readable.from([Buffer.from("bb")]) };
    },
  } as unknown as StorageBackend;
  const cache = new HashCache(path.join(tmpdir(), `lpservice-dedupe-${process.pid}-${Date.now()}.json`));
  const service = new Sha256Service({ cache, storage, concurrency: 2 });
  const makeInput = (name: string) => ({
    path: `/m/${name}`,
    file: { name, size: 2, is_dir: false, modified: "m1" },
  });
  const inputs = [makeInput("a.zip"), makeInput("b.zip")];

  const first = service.getHashesDetailed(inputs);
  const second = service.getHashesDetailed(inputs);
  release();
  const [firstResults, secondResults] = await Promise.all([first, second]);

  assert.deepEqual(calls, ["/m/a.zip", "/m/b.zip"]);
  const firstFailure = firstResults.get("/m/a.zip") as { error?: string };
  assert.match(firstFailure.error ?? "", /a\.zip/);
  assert.deepEqual(secondResults.get("/m/a.zip"), firstResults.get("/m/a.zip"));
  assert.deepEqual(firstResults.get("/m/b.zip"), { sha256: sha256Hex("bb") });
  assert.deepEqual(secondResults.get("/m/b.zip"), { sha256: sha256Hex("bb") });
  assert.equal(cache.get("/m/a.zip", 2, "m1"), undefined);
  assert.equal(cache.get("/m/b.zip", 2, "m1"), sha256Hex("bb"));

  failing = false;
  const retried = await service.getHashesDetailed([makeInput("a.zip")]);
  assert.deepEqual(retried.get("/m/a.zip"), { sha256: sha256Hex("aa") });
  assert.deepEqual(calls, ["/m/a.zip", "/m/b.zip", "/m/a.zip"]);
});

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}
