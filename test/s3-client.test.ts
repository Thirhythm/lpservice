import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { S3Client } from "../src/s3-client.js";
import { StorageError } from "../src/storage.js";
import { startFakeS3 } from "./fake-s3.js";

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function clientFor(baseUrl: string, fetchImpl: typeof fetch = fetch): S3Client {
  return new S3Client({
    endpoint: baseUrl,
    region: "us-east-1",
    bucket: "lpservice",
    accessKeyId: "HFAK-TEST",
    secretAccessKey: "secret",
    timeoutMs: 5000,
    fetchImpl,
  });
}

test("requests are signed with AWS Signature Version 4", async () => {
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};
  const fetchImpl: typeof fetch = async (input, init) => {
    capturedUrl = typeof input === "string" ? input : input.toString();
    capturedHeaders = init?.headers as Record<string, string>;
    return new Response(Buffer.from("hello"), { status: 200 });
  };

  const client = new S3Client({
    endpoint: "https://tester.s3.hf.co",
    region: "us-east-1",
    bucket: "lpservice",
    accessKeyId: "HFAK-TEST",
    secretAccessKey: "secret",
    timeoutMs: 5000,
    fetchImpl,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });

  const response = await client.getObject("dir/my file.txt", { range: "bytes=0-4" });
  assert.equal(await response.text(), "hello");
  assert.equal(capturedUrl, "https://tester.s3.hf.co/lpservice/dir/my%20file.txt");

  const emptyHash = sha256("");
  const canonicalRequest = [
    "GET",
    "/lpservice/dir/my%20file.txt",
    "",
    `host:tester.s3.hf.co\nrange:bytes=0-4\nx-amz-content-sha256:${emptyHash}\nx-amz-date:20260101T000000Z\n`,
    "host;range;x-amz-content-sha256;x-amz-date",
    emptyHash,
  ].join("\n");
  const scope = "20260101/us-east-1/s3/aws4_request";
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    "20260101T000000Z",
    scope,
    sha256(canonicalRequest),
  ].join("\n");
  const dateKey = hmac("AWS4secret", "20260101");
  const regionKey = hmac(dateKey, "us-east-1");
  const serviceKey = hmac(regionKey, "s3");
  const signingKey = hmac(serviceKey, "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  assert.equal(
    capturedHeaders.authorization,
    `AWS4-HMAC-SHA256 Credential=HFAK-TEST/${scope}, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
  );
  assert.equal(capturedHeaders["x-amz-content-sha256"], emptyHash);
  assert.equal(capturedHeaders["x-amz-date"], "20260101T000000Z");
  assert.equal(capturedHeaders.range, "bytes=0-4");
});

test("listObjectsV2 encodes query parameters and parses paginated XML", async () => {
  let capturedUrl = "";
  const fetchImpl: typeof fetch = async (input) => {
    capturedUrl = typeof input === "string" ? input : input.toString();
    return new Response(
      [
        "<ListBucketResult>",
        "<IsTruncated>true</IsTruncated>",
        "<NextContinuationToken>next-token</NextContinuationToken>",
        "<Contents>",
        "<Key>dir/a &amp; b/x.txt</Key>",
        "<LastModified>2026-01-01T00:00:00.000Z</LastModified>",
        "<ETag>\"etag\"</ETag>",
        "<Size>12</Size>",
        "</Contents>",
        "<CommonPrefixes><Prefix>dir/a &amp; b/sub/</Prefix></CommonPrefixes>",
        "</ListBucketResult>",
      ].join(""),
      { status: 200 },
    );
  };

  const client = clientFor("https://tester.s3.hf.co", fetchImpl);
  const result = await client.listObjectsV2({
    prefix: "dir/a & b/",
    delimiter: "/",
    continuationToken: "tok",
    maxKeys: 10,
  });

  const parsed = new URL(capturedUrl);
  assert.equal(parsed.pathname, "/lpservice");
  assert.equal(parsed.searchParams.get("list-type"), "2");
  assert.equal(parsed.searchParams.get("prefix"), "dir/a & b/");
  assert.equal(parsed.searchParams.get("delimiter"), "/");
  assert.equal(parsed.searchParams.get("continuation-token"), "tok");
  assert.equal(parsed.searchParams.get("max-keys"), "10");

  assert.equal(result.objects.length, 1);
  assert.equal(result.objects[0]?.key, "dir/a & b/x.txt");
  assert.equal(result.objects[0]?.size, 12);
  assert.deepEqual(result.prefixes, ["dir/a & b/sub/"]);
  assert.equal(result.nextContinuationToken, "next-token");
});

test("object operations round-trip against an S3-compatible endpoint", async (t) => {
  const s3 = await startFakeS3("lpservice");
  t.after(() => s3.close());
  const client = clientFor(s3.baseUrl);

  await client.putObject("data/buffer.txt", Buffer.from("hello"), {
    contentLength: 5,
    contentType: "text/plain",
  });
  const bufferHead = await client.headObject("data/buffer.txt");
  assert.equal(bufferHead.size, 5);
  assert.equal(bufferHead.contentType, "text/plain");

  await client.putObject("data/stream.txt", Readable.from([Buffer.from("hello "), Buffer.from("stream")]), {
    contentLength: 12,
  });
  assert.equal((await client.headObject("data/stream.txt")).size, 12);

  await assert.rejects(
    () =>
      client.putObject("data/buffer.txt", Buffer.from("x"), {
        contentLength: 1,
        ifNoneMatch: "*",
      }),
    (error: unknown) => error instanceof StorageError && error.status === 409,
  );

  await client.copyObject("data/buffer.txt", "data/copy.txt");
  assert.equal(s3.objects.get("data/copy.txt")?.data.toString("utf8"), "hello");

  const ranged = await client.getObject("data/stream.txt", { range: "bytes=0-4" });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), "hello");

  const uploadId = await client.createMultipartUpload("data/multi.bin");
  const part1 = await client.uploadPart("data/multi.bin", uploadId, 1, Buffer.from("hello "), 6);
  const part2 = await client.uploadPart(
    "data/multi.bin",
    uploadId,
    2,
    Readable.from([Buffer.from("world")]),
    5,
  );
  await client.completeMultipartUpload("data/multi.bin", uploadId, [
    { partNumber: 1, etag: part1 },
    { partNumber: 2, etag: part2 },
  ]);
  assert.equal(s3.objects.get("data/multi.bin")?.data.toString("utf8"), "hello world");

  await client.deleteObjects(["data/buffer.txt", "data/stream.txt"]);
  assert.equal(s3.objects.has("data/buffer.txt"), false);
  assert.equal(s3.objects.has("data/stream.txt"), false);

  await assert.rejects(
    () => client.headObject("data/buffer.txt"),
    (error: unknown) => error instanceof StorageError && error.status === 404,
  );
});

test("redirects drop credentials when the download moves to another origin", async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://cdn.example.test/object?sig=1" },
      });
    }
    return new Response(Buffer.from("payload"), { status: 200 });
  };

  const client = clientFor("https://tester.s3.hf.co", fetchImpl);
  const response = await client.getObject("data/a.txt", { range: "bytes=0-6" });
  assert.equal(await response.text(), "payload");
  assert.equal(calls.length, 2);
  assert.ok(calls[0]?.headers.authorization?.startsWith("AWS4-HMAC-SHA256 "));
  assert.equal(calls[1]?.url, "https://cdn.example.test/object?sig=1");
  assert.equal(calls[1]?.headers.authorization, undefined);
  assert.equal(calls[1]?.headers["x-amz-date"], undefined);
  assert.equal(calls[1]?.headers["x-amz-content-sha256"], undefined);
  assert.equal(calls[1]?.headers.range, "bytes=0-6");
});

test("deleteObjects splits keys into batches of at most 1000", async (t) => {
  const s3 = await startFakeS3();
  t.after(() => s3.close());
  const keys = Array.from({ length: 2501 }, (_, index) => `bulk/${index}.txt`);
  for (const key of keys) {
    s3.objects.set(key, {
      data: Buffer.alloc(0),
      lastModified: new Date("2026-01-01T00:00:00.000Z"),
      contentType: "application/octet-stream",
    });
  }
  const client = clientFor(s3.baseUrl);

  await client.deleteObjects(keys);

  assert.equal(s3.objects.size, 0);
  const deleteRequests = s3.requests.filter(
    (request) => request.method === "POST" && request.url.includes("delete="),
  );
  assert.equal(deleteRequests.length, 3);
  assert.deepEqual(
    deleteRequests.map(
      (request) => [...request.body.toString("utf8").matchAll(/<Key>/g)].length,
    ),
    [1000, 1000, 501],
  );
  for (const request of deleteRequests) {
    assert.ok(request.headers["content-md5"]);
  }
});

test("deleteObjects falls back to per-key deletes when DeleteObjects is unsupported", async (t) => {
  const s3 = await startFakeS3("lpservice", { rejectDeleteObjectsStatus: 501 });
  t.after(() => s3.close());
  const keys = Array.from({ length: 1200 }, (_, index) => `bulk/${index}.txt`);
  for (const key of keys) {
    s3.objects.set(key, {
      data: Buffer.alloc(0),
      lastModified: new Date("2026-01-01T00:00:00.000Z"),
      contentType: "application/octet-stream",
    });
  }
  const client = clientFor(s3.baseUrl);

  await client.deleteObjects(keys);

  assert.equal(s3.objects.size, 0);
  const postRequests = s3.requests.filter((request) => request.method === "POST");
  assert.equal(postRequests.length, 2);
  const deleteRequests = s3.requests.filter((request) => request.method === "DELETE");
  assert.equal(deleteRequests.length, 1200);
});

test("retries transient failures but not client errors, streamed bodies or caller aborts", async () => {
  let calls = 0;
  const flakyFetch: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("<Error><Code>SlowDown</Code><Message>retry</Message></Error>", {
        status: 503,
      });
    }
    return new Response("ok", { status: 200 });
  };
  const client = clientFor("https://tester.s3.hf.co", flakyFetch);
  assert.equal(await (await client.getObject("a.txt")).text(), "ok");
  assert.equal(calls, 2);

  let networkCalls = 0;
  const networkFetch: typeof fetch = async () => {
    networkCalls += 1;
    if (networkCalls <= 2) throw new TypeError("fetch failed");
    return new Response("recovered", { status: 200 });
  };
  const networkClient = clientFor("https://tester.s3.hf.co", networkFetch);
  assert.equal(await (await networkClient.getObject("a.txt")).text(), "recovered");
  assert.equal(networkCalls, 3);

  let forbiddenCalls = 0;
  const forbiddenFetch: typeof fetch = async () => {
    forbiddenCalls += 1;
    return new Response("<Error><Code>AccessDenied</Code><Message>no</Message></Error>", {
      status: 403,
    });
  };
  const forbiddenClient = clientFor("https://tester.s3.hf.co", forbiddenFetch);
  await assert.rejects(
    () => forbiddenClient.headObject("a.txt"),
    (error: unknown) => error instanceof StorageError && error.status === 403,
  );
  assert.equal(forbiddenCalls, 1);

  let streamCalls = 0;
  const streamFetch: typeof fetch = async () => {
    streamCalls += 1;
    return new Response("<Error><Code>InternalError</Code><Message>boom</Message></Error>", {
      status: 503,
    });
  };
  const streamClient = clientFor("https://tester.s3.hf.co", streamFetch);
  await assert.rejects(
    () =>
      streamClient.putObject("a.txt", Readable.from([Buffer.from("hi")]), {
        contentLength: 2,
      }),
    (error: unknown) => error instanceof StorageError,
  );
  assert.equal(streamCalls, 1);

  let abortCalls = 0;
  const abortFetch: typeof fetch = async () => {
    abortCalls += 1;
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  };
  const abortClient = clientFor("https://tester.s3.hf.co", abortFetch);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => abortClient.getObject("a.txt", { signal: controller.signal }),
    (error: unknown) => error instanceof StorageError && error.status === 502,
  );
  assert.equal(abortCalls, 1);
});

test("S3 error codes map onto storage statuses", async () => {
  const cases: Array<{ status: number; code: string; expected: number }> = [
    { status: 404, code: "NoSuchKey", expected: 404 },
    { status: 403, code: "AccessDenied", expected: 403 },
    { status: 412, code: "PreconditionFailed", expected: 409 },
    { status: 500, code: "InternalError", expected: 502 },
    { status: 401, code: "InvalidAccessKeyId", expected: 502 },
  ];

  for (const item of cases) {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        `<Error><Code>${item.code}</Code><Message>failure</Message></Error>`,
        { status: item.status },
      );
    const client = clientFor("https://tester.s3.hf.co", fetchImpl);
    await assert.rejects(
      () => client.getObject("a.txt"),
      (error: unknown) =>
        error instanceof StorageError &&
        error.status === item.expected &&
        error.upstreamCode === item.code,
      `${item.status} ${item.code}`,
    );
  }
});
