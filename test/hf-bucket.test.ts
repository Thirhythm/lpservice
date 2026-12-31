import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { HfBucketStorage } from "../src/hf-bucket.js";
import { S3Client } from "../src/s3-client.js";
import { StorageError } from "../src/storage.js";
import { startFakeS3, type FakeS3 } from "./fake-s3.js";

function createStorage(
  s3: FakeS3,
  options: { multipartThresholdBytes?: number; multipartPartSizeBytes?: number; publicUrl?: string } = {},
): HfBucketStorage {
  return new HfBucketStorage({
    client: new S3Client({
      endpoint: s3.baseUrl,
      region: "us-east-1",
      bucket: s3.bucket,
      accessKeyId: "HFAK-TEST",
      secretAccessKey: "secret",
      timeoutMs: 5000,
    }),
    publicUrl: options.publicUrl,
    multipartThresholdBytes: options.multipartThresholdBytes,
    multipartPartSizeBytes: options.multipartPartSizeBytes,
  });
}

function put(s3: FakeS3, key: string, data: string): void {
  s3.objects.set(key, {
    data: Buffer.from(data, "utf8"),
    lastModified: new Date("2026-01-01T00:00:00.000Z"),
    contentType: "application/octet-stream",
  });
}

test("lists virtual directories and files with pagination", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  put(s3, "data/music/b.zip", "bbb");
  put(s3, "data/music/a.zip", "aa");
  put(s3, "data/music/sub/x.txt", "x");
  const storage = createStorage(s3);

  const all = await storage.listFiles("/data/music");
  assert.deepEqual(
    all.map((entry) => [entry.name, entry.is_dir, entry.size]),
    [
      ["sub", true, 0],
      ["a.zip", false, 2],
      ["b.zip", false, 3],
    ],
  );

  const firstPage = await storage.listDirectory("/data/music", { page: 1, perPage: 2 });
  assert.equal(firstPage.total, 3);
  assert.equal(firstPage.provider, "huggingface");
  assert.equal(firstPage.write, true);
  assert.deepEqual(
    firstPage.content.map((entry) => entry.name),
    ["sub", "a.zip"],
  );

  const secondPage = await storage.listDirectory("/data/music", { page: 2, perPage: 2 });
  assert.deepEqual(
    secondPage.content.map((entry) => entry.name),
    ["b.zip"],
  );

  const fileInfo = await storage.getInfo("/data/music/a.zip");
  assert.equal(fileInfo.is_dir, false);
  assert.equal(fileInfo.size, 2);
  assert.equal(fileInfo.modified, "2026-01-01T00:00:00.000Z");

  const dirInfo = await storage.getInfo("/data/music/sub");
  assert.equal(dirInfo.is_dir, true);

  await assert.rejects(
    () => storage.getInfo("/data/missing"),
    (error: unknown) => error instanceof StorageError && error.status === 404,
  );

  const dirs = await storage.getDirectories("/data");
  assert.deepEqual(
    dirs.map((entry) => [entry.parent, entry.name]),
    [
      ["/data", "music"],
      ["/data/music", "sub"],
    ],
  );

  await storage.makeDirectory("/data/empty");
  assert.equal(s3.objects.size, 3);
});

test("search filters folder and recursive results", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  put(s3, "data/music/a.zip", "a");
  put(s3, "data/music/notes.txt", "n");
  put(s3, "data/music/sub/deep.zip", "d");
  put(s3, "data/other/zip-outside.txt", "o");
  const storage = createStorage(s3);

  const folder = await storage.search("/data/music", "zip", { scope: 0 });
  assert.equal(folder.total, 1);
  assert.deepEqual(
    folder.content.map((entry) => [entry.parent, entry.name]),
    [["/data/music", "a.zip"]],
  );

  const recursive = await storage.search("/data/music", "zip", { scope: 1, perPage: 10 });
  assert.equal(recursive.total, 2);
  assert.deepEqual(
    recursive.content.map((entry) => [entry.parent, entry.name, entry.is_dir]),
    [
      ["/data/music", "a.zip", false],
      ["/data/music/sub", "deep.zip", false],
    ],
  );
});

test("renames files and directories by copying then deleting", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  put(s3, "data/music/a.zip", "a");
  put(s3, "data/music/c.zip", "c");
  put(s3, "data/music/sub/x.txt", "x");
  put(s3, "data/music/sub/nested/y.txt", "y");
  const storage = createStorage(s3);

  await storage.rename("/data/music/a.zip", "b.zip");
  assert.equal(s3.objects.has("data/music/a.zip"), false);
  assert.equal(s3.objects.get("data/music/b.zip")?.data.toString("utf8"), "a");

  await assert.rejects(
    () => storage.rename("/data/music/b.zip", "c.zip", false),
    (error: unknown) => error instanceof StorageError && error.status === 409,
  );
  await storage.rename("/data/music/b.zip", "c.zip", true);
  assert.equal(s3.objects.get("data/music/c.zip")?.data.toString("utf8"), "a");

  await storage.rename("/data/music/sub", "renamed");
  assert.equal(s3.objects.has("data/music/sub/x.txt"), false);
  assert.equal(s3.objects.has("data/music/sub/nested/y.txt"), false);
  assert.equal(s3.objects.get("data/music/renamed/x.txt")?.data.toString("utf8"), "x");
  assert.equal(
    s3.objects.get("data/music/renamed/nested/y.txt")?.data.toString("utf8"),
    "y",
  );

  await assert.rejects(
    () => storage.rename("/data/music/missing.zip", "other.zip"),
    (error: unknown) => error instanceof StorageError && error.status === 404,
  );
});

test("moves, copies and removes honor transfer options", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  put(s3, "data/src/a.txt", "a");
  put(s3, "data/src/sub/b.txt", "b");
  put(s3, "data/dst/a.txt", "existing");
  const storage = createStorage(s3);

  await storage.copy("/data/src", "/data/dst", ["sub"]);
  assert.equal(s3.objects.get("data/dst/sub/b.txt")?.data.toString("utf8"), "b");
  assert.equal(s3.objects.get("data/src/sub/b.txt")?.data.toString("utf8"), "b");

  await assert.rejects(
    () => storage.copy("/data/src", "/data/dst", ["a.txt"]),
    (error: unknown) => error instanceof StorageError && error.status === 409,
  );

  await storage.copy("/data/src", "/data/dst", ["a.txt"], { skipExisting: true });
  assert.equal(s3.objects.get("data/dst/a.txt")?.data.toString("utf8"), "existing");

  await storage.copy("/data/src", "/data/dst", ["a.txt"], { overwrite: true });
  assert.equal(s3.objects.get("data/dst/a.txt")?.data.toString("utf8"), "a");

  await storage.move("/data/src", "/data/moved", ["sub"]);
  assert.equal(s3.objects.get("data/moved/sub/b.txt")?.data.toString("utf8"), "b");
  assert.equal(s3.objects.has("data/src/sub/b.txt"), false);

  await storage.remove("/data/moved", ["sub"]);
  assert.equal(s3.objects.has("data/moved/sub/b.txt"), false);
});

test("uploads use single PUT for small objects and multipart for large ones", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  const storage = createStorage(s3, {
    multipartThresholdBytes: 8,
    multipartPartSizeBytes: 4,
  });

  await storage.upload("/data/small.txt", Readable.from([Buffer.from("hello")]), {
    length: 5,
  });
  assert.equal(s3.objects.get("data/small.txt")?.data.toString("utf8"), "hello");

  await assert.rejects(
    () =>
      storage.upload("/data/small.txt", Readable.from([Buffer.from("hello")]), {
        length: 5,
      }),
    (error: unknown) => error instanceof StorageError && error.status === 409,
  );

  const payload = "hello multipart world";
  await storage.upload("/data/large.txt", Readable.from([Buffer.from(payload)]), {
    length: Buffer.byteLength(payload),
  });
  assert.equal(s3.objects.get("data/large.txt")?.data.toString("utf8"), payload);
  assert.ok(
    s3.requests.some(
      (request) => request.method === "POST" && request.url.includes("uploads="),
    ),
  );
  assert.ok(
    s3.requests.some(
      (request) => request.method === "PUT" && request.url.includes("partNumber="),
    ),
  );

  const requestsBefore = s3.requests.length;
  await assert.rejects(
    () => storage.upload("/data/broken.txt", Readable.from([Buffer.from("hello world!!!")]), { length: 9 }),
    (error: unknown) => error instanceof StorageError && error.status === 400,
  );
  assert.ok(
    s3.requests
      .slice(requestsBefore)
      .some((request) => request.method === "DELETE" && request.url.includes("uploadId=")),
  );
  assert.equal(s3.objects.has("data/broken.txt"), false);
});

test("reads ranges and streams downloads", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  put(s3, "data/file.bin", "0123456789");
  const storage = createStorage(s3, { publicUrl: "https://pan.example.com" });

  const range = await storage.readRange("/data/file.bin", 2, 4);
  assert.equal(range.toString("utf8"), "2345");

  const full = await storage.download("/data/file.bin");
  assert.equal(full.status, 200);
  assert.equal(full.contentLength, "10");
  const chunks: Buffer[] = [];
  for await (const chunk of full.body) chunks.push(Buffer.from(chunk as Buffer));
  assert.equal(Buffer.concat(chunks).toString("utf8"), "0123456789");

  const partial = await storage.download("/data/file.bin", { range: "bytes=0-3" });
  assert.equal(partial.status, 206);
  assert.equal(partial.contentRange, "bytes 0-3/10");
  const partialChunks: Buffer[] = [];
  for await (const chunk of partial.body) partialChunks.push(Buffer.from(chunk as Buffer));
  assert.equal(Buffer.concat(partialChunks).toString("utf8"), "0123");

  assert.equal(await storage.getSiteUrl(), "https://pan.example.com");
});
