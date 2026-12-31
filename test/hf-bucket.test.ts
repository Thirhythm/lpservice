import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { HfBucketStorage } from "../src/hf-bucket.js";
import { S3Client } from "../src/s3-client.js";
import { StorageError } from "../src/storage.js";
import { startFakeS3, type FakeS3 } from "./fake-s3.js";

function createStorage(
  s3: FakeS3,
  options: {
    multipartThresholdBytes?: number;
    multipartPartSizeBytes?: number;
    publicUrl?: string;
    listCacheTtlMs?: number;
  } = {},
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
    listCacheTtlMs: options.listCacheTtlMs,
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

  const firstPage = await storage.listDirectory("/data/music", { perPage: 2 });
  assert.equal(firstPage.provider, "huggingface");
  assert.equal(firstPage.write, true);
  assert.deepEqual(
    firstPage.content.map((entry) => entry.name),
    ["a.zip", "b.zip"],
  );
  assert.ok(firstPage.nextCursor);

  const secondPage = await storage.listDirectory("/data/music", {
    cursor: firstPage.nextCursor,
    perPage: 2,
  });
  assert.deepEqual(
    secondPage.content.map((entry) => entry.name),
    ["sub"],
  );
  assert.equal(secondPage.nextCursor, undefined);

  const fullPage = await storage.listDirectory("/data/music", { perPage: 10 });
  assert.deepEqual(
    fullPage.content.map((entry) => entry.name),
    ["sub", "a.zip", "b.zip"],
  );
  assert.equal(fullPage.nextCursor, undefined);

  for (const cursor of ["", "bad cursor", "a".repeat(2049)]) {
    await assert.rejects(
      () => storage.listDirectory("/data/music", { cursor }),
      (error: unknown) => error instanceof StorageError && error.status === 400,
    );
  }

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

  const dirs = await storage.listDirectories("/data");
  assert.deepEqual(
    dirs.map((entry) => [entry.parent, entry.name]),
    [["/data", "music"]],
  );
  const childDirs = await storage.listDirectories("/data/music");
  assert.deepEqual(
    childDirs.map((entry) => [entry.parent, entry.name]),
    [["/data/music", "sub"]],
  );
});

test("listDirectories returns only direct child directories", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  const names = Array.from({ length: 10 }, (_, index) => `d${String(index).padStart(2, "0")}`);
  for (const name of names) {
    put(s3, `data/${name}/x/leaf.txt`, "leaf");
  }
  const storage = createStorage(s3);

  const dirs = await storage.listDirectories("/data");
  assert.deepEqual(
    dirs.map((entry) => [entry.parent, entry.name]),
    names.map((name) => ["/data", name]),
  );
  const nested = await storage.listDirectories("/data/d00");
  assert.deepEqual(
    nested.map((entry) => [entry.parent, entry.name]),
    [["/data/d00", "x"]],
  );
});

test("listing cache is reused, bypassed by refresh and invalidated by writes", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  put(s3, "data/music/a.zip", "a");
  const storage = createStorage(s3, { listCacheTtlMs: 10_000 });
  const listRequests = () =>
    s3.requests.filter(
      (request) => request.method === "GET" && request.url.includes("list-type=2"),
    ).length;

  await storage.listDirectory("/data/music", { perPage: 10 });
  const afterFirst = listRequests();
  const cached = await storage.listDirectory("/data/music", { perPage: 10 });
  assert.equal(listRequests(), afterFirst);
  assert.deepEqual(
    cached.content.map((entry) => entry.name),
    ["a.zip"],
  );

  await storage.listDirectory("/data/music", { perPage: 10, refresh: true });
  assert.equal(listRequests(), afterFirst + 1);

  await storage.listDirectories("/data");
  const afterDirs = listRequests();
  await storage.listDirectories("/data");
  assert.equal(listRequests(), afterDirs);

  await storage.upload("/data/music/b.zip", Readable.from([Buffer.from("b")]), { length: 1 });
  const beforeUploadList = listRequests();
  const afterUpload = await storage.listDirectory("/data/music", { perPage: 10 });
  assert.equal(listRequests(), beforeUploadList + 1);
  assert.deepEqual(
    afterUpload.content.map((entry) => entry.name),
    ["a.zip", "b.zip"],
  );

  await storage.listDirectories("/data");
  await storage.upload("/data/archive/c.zip", Readable.from([Buffer.from("c")]), { length: 1 });
  const dirsAfterUpload = listRequests();
  const dirsAfterNewFolder = await storage.listDirectories("/data");
  assert.equal(listRequests(), dirsAfterUpload + 1);
  assert.deepEqual(
    dirsAfterNewFolder.map((entry) => entry.name),
    ["archive", "music"],
  );

  await storage.remove("/data/music", ["b.zip"]);
  const afterRemove = await storage.listDirectory("/data/music", { perPage: 10 });
  assert.deepEqual(
    afterRemove.content.map((entry) => entry.name),
    ["a.zip"],
  );

  await storage.rename("/data/music/a.zip", "renamed.zip");
  const afterRename = await storage.listDirectory("/data/music", { perPage: 10 });
  assert.deepEqual(
    afterRename.content.map((entry) => entry.name),
    ["renamed.zip"],
  );

  await storage.copy("/data/music", "/data/archive", ["renamed.zip"]);
  const copied = await storage.listDirectory("/data/archive", { perPage: 10 });
  assert.deepEqual(
    copied.content.map((entry) => entry.name),
    ["c.zip", "renamed.zip"],
  );

  await storage.move("/data/archive", "/data/moved", ["renamed.zip"]);
  const moved = await storage.listDirectory("/data/moved", { perPage: 10 });
  assert.deepEqual(
    moved.content.map((entry) => entry.name),
    ["renamed.zip"],
  );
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

  const removed = await storage.remove("/data/moved", ["sub"]);
  assert.equal(removed, 1);
  assert.equal(s3.objects.has("data/moved/sub/b.txt"), false);
  assert.equal(await storage.remove("/data/moved", ["sub", "missing"]), 0);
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

  put(s3, "data/folder/child.txt", "child");
  await assert.rejects(
    () =>
      storage.upload("/data/folder", Readable.from([Buffer.from("abc")]), {
        length: 3,
      }),
    (error: unknown) => error instanceof StorageError && error.status === 409,
  );
  await storage.upload("/data/folder", Readable.from([Buffer.from("abc")]), {
    length: 3,
    overwrite: true,
  });
  assert.equal(s3.objects.get("data/folder")?.data.toString("utf8"), "abc");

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

test("concurrent multipart uploads to the same key allow only one winner", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  const storage = createStorage(s3, {
    multipartThresholdBytes: 4,
    multipartPartSizeBytes: 4,
  });

  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const slow = Readable.from(
    (async function* () {
      yield Buffer.from("AAAA");
      signalStarted();
      await gate;
      yield Buffer.from("BBBB");
    })(),
  );
  const first = storage.upload("/data/race.bin", slow, { length: 8 });
  await started;

  const second = storage.upload(
    "/data/race.bin",
    Readable.from([Buffer.from("CCCCDDDD")]),
    { length: 8 },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();

  const results = await Promise.allSettled([first, second]);
  assert.equal(results[0]?.status, "fulfilled");
  assert.equal(results[1]?.status, "rejected");
  const rejection = results[1] as PromiseRejectedResult;
  assert.ok(rejection.reason instanceof StorageError && rejection.reason.status === 409);
  assert.equal(s3.objects.get("data/race.bin")?.data.toString("utf8"), "AAAABBBB");

  const queryOf = (url: string) => new URL(url, "http://localhost").searchParams;
  const creates = s3.requests.filter(
    (request) => request.method === "POST" && queryOf(request.url).has("uploads"),
  );
  const completes = s3.requests.filter(
    (request) =>
      request.method === "POST" &&
      queryOf(request.url).has("uploadId") &&
      !queryOf(request.url).has("uploads"),
  );
  const aborts = s3.requests.filter(
    (request) => request.method === "DELETE" && queryOf(request.url).has("uploadId"),
  );
  assert.equal(creates.length, 1);
  assert.equal(completes.length, 1);
  assert.equal(aborts.length, 0);
});

test("multipart upload rejects with 409 and aborts when key appears before completion", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  const storage = createStorage(s3, {
    multipartThresholdBytes: 4,
    multipartPartSizeBytes: 4,
  });

  const source = Readable.from(
    (async function* () {
      yield Buffer.from("AAAA");
      put(s3, "data/late.bin", "intruder");
      yield Buffer.from("BBBB");
    })(),
  );

  await assert.rejects(
    () => storage.upload("/data/late.bin", source, { length: 8 }),
    (error: unknown) =>
      error instanceof StorageError &&
      error.status === 409 &&
      error.message.includes("/data/late.bin"),
  );
  assert.equal(s3.objects.get("data/late.bin")?.data.toString("utf8"), "intruder");

  const queryOf = (url: string) => new URL(url, "http://localhost").searchParams;
  const creates = s3.requests.filter(
    (request) => request.method === "POST" && queryOf(request.url).has("uploads"),
  );
  const completes = s3.requests.filter(
    (request) =>
      request.method === "POST" &&
      queryOf(request.url).has("uploadId") &&
      !queryOf(request.url).has("uploads"),
  );
  const aborts = s3.requests.filter(
    (request) => request.method === "DELETE" && queryOf(request.url).has("uploadId"),
  );
  assert.equal(creates.length, 1);
  assert.equal(completes.length, 0);
  assert.equal(aborts.length, 1);
});

test("multipart upload with overwrite allows replacing an existing object", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  const storage = createStorage(s3, {
    multipartThresholdBytes: 4,
    multipartPartSizeBytes: 4,
  });
  put(s3, "data/overwrite.bin", "existing");

  await storage.upload(
    "/data/overwrite.bin",
    Readable.from([Buffer.from("NEWDATA!")]),
    { length: 8, overwrite: true },
  );
  assert.equal(s3.objects.get("data/overwrite.bin")?.data.toString("utf8"), "NEWDATA!");
  assert.ok(
    s3.requests.some(
      (request) => request.method === "POST" && request.url.includes("uploadId="),
    ),
  );
});

test("concurrent uploads to different keys are not serialized", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  const storage = createStorage(s3, {
    multipartThresholdBytes: 4,
    multipartPartSizeBytes: 4,
  });

  let startedA!: () => void;
  const startedAPromise = new Promise<void>((resolve) => {
    startedA = resolve;
  });
  let releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  let startedB!: () => void;
  const startedBPromise = new Promise<void>((resolve) => {
    startedB = resolve;
  });

  const streamA = Readable.from(
    (async function* () {
      yield Buffer.from("AAAA");
      startedA();
      await gateA;
      yield Buffer.from("BBBB");
    })(),
  );
  const streamB = Readable.from(
    (async function* () {
      startedB();
      yield Buffer.from("CCCC");
      yield Buffer.from("DDDD");
    })(),
  );

  const uploadA = storage.upload("/data/a.bin", streamA, { length: 8 });
  await startedAPromise;
  const uploadB = storage.upload("/data/b.bin", streamB, { length: 8 });

  let blocked = false;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    startedBPromise,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        blocked = true;
        resolve();
      }, 500);
    }),
  ]);
  if (timer) clearTimeout(timer);
  releaseA();
  await Promise.all([uploadA, uploadB]);
  assert.equal(blocked, false);
  assert.equal(s3.objects.get("data/a.bin")?.data.toString("utf8"), "AAAABBBB");
  assert.equal(s3.objects.get("data/b.bin")?.data.toString("utf8"), "CCCCDDDD");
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

test("listFilePaths, copyFile and deleteFile invalidate the listing cache", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  put(s3, "data/dir/a.txt", "a");
  put(s3, "data/dir/sub/b.txt", "bb");
  put(s3, "data/dir/sub/c.txt", "ccc");
  const storage = createStorage(s3, { listCacheTtlMs: 10_000 });
  const listRequests = () =>
    s3.requests.filter(
      (request) => request.method === "GET" && request.url.includes("list-type=2"),
    ).length;

  assert.deepEqual(await storage.listFilePaths("/data/dir"), [
    "/data/dir/a.txt",
    "/data/dir/sub/b.txt",
    "/data/dir/sub/c.txt",
  ]);

  await storage.listDirectory("/data/dir", { perPage: 10 });
  const afterWarm = listRequests();
  await storage.copyFile("/data/dir/a.txt", "/data/dir/copy.txt");
  const listed = await storage.listDirectory("/data/dir", { perPage: 10 });
  assert.ok(listRequests() > afterWarm);
  assert.ok(listed.content.some((entry) => entry.name === "copy.txt"));
  assert.equal(s3.objects.get("data/dir/copy.txt")?.data.toString(), "a");

  await assert.rejects(
    () => storage.copyFile("/data/dir/a.txt", "/data/dir/copy.txt"),
    (error: unknown) => error instanceof StorageError && error.status === 409,
  );
  await storage.copyFile("/data/dir/a.txt", "/data/dir/copy.txt", { overwrite: true });
  assert.equal(s3.objects.get("data/dir/copy.txt")?.data.toString(), "a");

  await assert.rejects(
    () => storage.copyFile("/data/dir/missing.txt", "/data/dir/other.txt"),
    (error: unknown) => error instanceof StorageError && error.status === 404,
  );

  await storage.deleteFile("/data/dir/copy.txt");
  assert.equal(s3.objects.has("data/dir/copy.txt"), false);
  const afterDelete = await storage.listDirectory("/data/dir", { perPage: 10 });
  assert.equal(afterDelete.content.some((entry) => entry.name === "copy.txt"), false);
  await storage.deleteFile("/data/dir/missing.txt");
});
