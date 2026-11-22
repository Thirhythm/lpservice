import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import test from "node:test";
import { CloudService } from "../src/cloud.js";
import { OpenListClient, OpenListError } from "../src/openlist.js";

interface RunningServer {
  baseUrl: string;
  close: () => Promise<void>;
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

async function startServer(
  handler: (request: RecordedRequest, response: ServerResponse) => void,
): Promise<RunningServer> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    handler(
      {
        method: request.method ?? "GET",
        url: request.url ?? "/",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      },
      response,
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function json(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(payload));
}

function ok<T>(response: ServerResponse, data: T): void {
  json(response, 200, { code: 200, message: "success", data });
}

function secretClient(baseUrl: string): OpenListClient {
  return new OpenListClient({
    baseUrl,
    username: "admin",
    password: "secret",
    timeoutMs: 5000,
  });
}

test("cloud file operations send the documented payloads", async (t) => {
  const requests: RecordedRequest[] = [];
  const server = await startServer((request, response) => {
    requests.push(request);
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/auth/login") {
      ok(response, { token: "token-1" });
      return;
    }
    if (url.pathname === "/api/fs/list") {
      ok(response, {
        content: [{ name: "a.zip", size: 3, is_dir: false }],
        total: 1,
        write: true,
        provider: "Local",
      });
      return;
    }
    if (url.pathname === "/api/fs/get") {
      ok(response, { name: "a.zip", size: 3, is_dir: false, raw_url: "/d/a.zip" });
      return;
    }
    if (url.pathname === "/api/fs/dirs") {
      ok(response, [{ name: "sub", parent: "/data", modified: "2026-01-01T00:00:00Z" }]);
      return;
    }
    if (url.pathname === "/api/fs/search") {
      ok(response, { content: [{ parent: "/data", name: "a.zip", is_dir: false }], total: 1 });
      return;
    }
    if (url.pathname.startsWith("/api/fs/")) {
      ok(response, null);
      return;
    }
    json(response, 404, { code: 404, message: "not found" });
  });
  t.after(() => server.close());

  const client = secretClient(server.baseUrl);

  const listing = await client.listDirectory("/data", { page: 2, perPage: 10, refresh: true });
  assert.equal(listing.content.length, 1);
  assert.equal(listing.total, 1);
  assert.equal(listing.write, true);
  assert.equal(listing.provider, "Local");
  const listRequest = requests.find((request) => request.url === "/api/fs/list");
  assert.deepEqual(JSON.parse(listRequest?.body ?? "{}"), {
    path: "/data",
    password: "",
    page: 2,
    per_page: 10,
    refresh: true,
  });

  const info = await client.getInfo("/data/a.zip");
  assert.equal(info.raw_url, "/d/a.zip");

  const dirs = await client.getDirectories("/data");
  assert.equal(dirs[0]?.parent, "/data");
  const dirsRequest = requests.find((request) => request.url === "/api/fs/dirs");
  assert.deepEqual(JSON.parse(dirsRequest?.body ?? "{}"), {
    path: "/data",
    password: "",
    force_root: false,
  });

  const search = await client.search("/data", "zip", { scope: 1, page: 2, perPage: 5 });
  assert.equal(search.total, 1);
  const searchRequest = requests.find((request) => request.url === "/api/fs/search");
  assert.deepEqual(JSON.parse(searchRequest?.body ?? "{}"), {
    parent: "/data",
    keywords: "zip",
    scope: 1,
    page: 2,
    per_page: 5,
  });

  await client.makeDirectory("/data/new");
  await client.rename("/data/a.zip", "b.zip", true);
  await client.move("/data", "/archive", ["a.zip"], { overwrite: true, merge: true });
  await client.copy("/data", "/archive", ["sub"], { skipExisting: true });
  await client.remove("/data", ["a.zip"]);

  const mkdirRequest = requests.find((request) => request.url === "/api/fs/mkdir");
  assert.deepEqual(JSON.parse(mkdirRequest?.body ?? "{}"), { path: "/data/new" });

  const renameRequest = requests.find((request) => request.url === "/api/fs/rename");
  assert.deepEqual(JSON.parse(renameRequest?.body ?? "{}"), {
    path: "/data/a.zip",
    name: "b.zip",
    overwrite: true,
  });

  const moveRequest = requests.find((request) => request.url === "/api/fs/move");
  assert.deepEqual(JSON.parse(moveRequest?.body ?? "{}"), {
    src_dir: "/data",
    dst_dir: "/archive",
    names: ["a.zip"],
    overwrite: true,
    skip_existing: false,
    merge: true,
  });

  const copyRequest = requests.find((request) => request.url === "/api/fs/copy");
  assert.deepEqual(JSON.parse(copyRequest?.body ?? "{}"), {
    src_dir: "/data",
    dst_dir: "/archive",
    names: ["sub"],
    overwrite: false,
    skip_existing: true,
    merge: false,
  });

  const removeRequest = requests.find((request) => request.url === "/api/fs/remove");
  assert.deepEqual(JSON.parse(removeRequest?.body ?? "{}"), {
    dir: "/data",
    names: ["a.zip"],
  });
});

test("move waits for an asynchronous OpenList task", async (t) => {
  let taskCalls = 0;
  const server = await startServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/auth/login") {
      ok(response, { token: "token-1" });
      return;
    }
    if (url.pathname === "/api/fs/move") {
      ok(response, { task: { id: "task-1" } });
      return;
    }
    if (url.pathname === "/api/task/move/info") {
      taskCalls += 1;
      assert.equal(request.method, "POST");
      assert.equal(url.searchParams.get("tid"), "task-1");
      ok(response, {
        id: "task-1",
        state: taskCalls === 1 ? 1 : 2,
        progress: taskCalls === 1 ? 50 : 100,
      });
      return;
    }
    json(response, 404, { code: 404, message: "not found" });
  });
  t.after(() => server.close());

  const client = secretClient(server.baseUrl);
  await client.move("/data", "/archive", ["a.zip"]);
  assert.equal(taskCalls, 2);
});

test("move surfaces a failed OpenList task", async (t) => {
  const server = await startServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/auth/login") {
      ok(response, { token: "token-1" });
      return;
    }
    if (url.pathname === "/api/fs/copy") {
      ok(response, { task: { id: "task-2" } });
      return;
    }
    if (url.pathname === "/api/task/copy/info") {
      ok(response, { id: "task-2", state: 7, error: "disk full" });
      return;
    }
    json(response, 404, { code: 404, message: "not found" });
  });
  t.after(() => server.close());

  const client = secretClient(server.baseUrl);
  await assert.rejects(
    () => client.copy("/data", "/archive", ["a.zip"]),
    (error: unknown) =>
      error instanceof OpenListError && /disk full/.test(error.message),
  );
});

test("upload sends raw bytes with File-Path and hash headers", async (t) => {
  let uploaded: RecordedRequest | null = null;
  const server = await startServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/auth/login") {
      ok(response, { token: "token-1" });
      return;
    }
    if (url.pathname === "/api/fs/put") {
      uploaded = request;
      ok(response, null);
      return;
    }
    json(response, 404, { code: 404, message: "not found" });
  });
  t.after(() => server.close());

  const client = secretClient(server.baseUrl);
  await client.upload("/data/my file.bin", Readable.from([Buffer.from("hello")]), {
    length: 5,
    overwrite: true,
    sha256: "abc123",
  });

  assert.ok(uploaded);
  const received = uploaded as RecordedRequest;
  assert.equal(received.method, "PUT");
  assert.equal(received.headers.authorization, "token-1");
  assert.equal(received.headers["file-path"], "/data/my%20file.bin");
  assert.equal(received.headers.overwrite, "true");
  assert.equal(received.headers["content-length"], "5");
  assert.equal(received.headers["x-file-sha256"], "abc123");
  assert.equal(received.headers["content-type"], "application/octet-stream");
  assert.equal(received.body, "hello");
});

test("cloud service resolves and streams an upload through the OpenList client", async (t) => {
  let uploaded: RecordedRequest | null = null;
  const server = await startServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/auth/login") {
      ok(response, { token: "token-1" });
      return;
    }
    if (url.pathname === "/api/fs/put") {
      uploaded = request;
      ok(response, null);
      return;
    }
    json(response, 404, { code: 404, message: "not found" });
  });
  t.after(() => server.close());

  const service = new CloudService({
    openlist: secretClient(server.baseUrl),
    basePath: "/data",
    uploadMaxBytes: 1024,
    taskTimeoutMs: 1000,
  });

  const result = await service.upload({
    path: "/incoming/a b.bin",
    length: 5,
    source: Readable.from([Buffer.from("hello")]),
  });

  assert.deepEqual(result, { ok: true, path: "/incoming/a b.bin", size: 5 });
  assert.ok(uploaded);
  const received = uploaded as RecordedRequest;
  assert.equal(received.headers["file-path"], "/data/incoming/a%20b.bin");
  assert.equal(received.headers.overwrite, "false");
  assert.equal(received.body, "hello");
});

test("upload keeps upstream 403 and does not retry the stream", async (t) => {
  let putCalls = 0;
  const server = await startServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/auth/login") {
      ok(response, { token: "token-1" });
      return;
    }
    if (url.pathname === "/api/fs/put") {
      putCalls += 1;
      json(response, 403, { code: 403, message: "no permission" });
      return;
    }
    json(response, 404, { code: 404, message: "not found" });
  });
  t.after(() => server.close());

  const client = secretClient(server.baseUrl);
  await assert.rejects(
    () =>
      client.upload("/data/a.bin", Readable.from([Buffer.from("x")]), {
        length: 1,
      }),
    (error: unknown) =>
      error instanceof OpenListError &&
      error.status === 403 &&
      /no permission/.test(error.message),
  );
  assert.equal(putCalls, 1);
});
