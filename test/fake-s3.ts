import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeS3Object {
  data: Buffer;
  lastModified: Date;
  contentType: string;
}

export interface RecordedS3Request {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export interface FakeS3 {
  baseUrl: string;
  bucket: string;
  objects: Map<string, FakeS3Object>;
  requests: RecordedS3Request[];
  close(): Promise<void>;
}

export interface FakeS3Options {
  rejectDeleteObjectsStatus?: number;
}

export async function startFakeS3(
  bucket = "lpservice",
  options: FakeS3Options = {},
): Promise<FakeS3> {
  const objects = new Map<string, FakeS3Object>();
  const uploads = new Map<string, Map<number, Buffer>>();
  const requests: RecordedS3Request[] = [];
  let uploadCounter = 0;

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    requests.push({
      method: request.method ?? "GET",
      url: request.url ?? "/",
      headers: request.headers,
      body,
    });

    const url = new URL(request.url ?? "/", "http://localhost");
    const segments = url.pathname.split("/").filter((segment) => segment !== "");
    const requestBucket = decodeSegment(segments[0] ?? "");
    const key = segments.slice(1).map(decodeSegment).join("/");
    const method = request.method ?? "GET";

    if (requestBucket !== bucket) {
      sendError(response, 404, "NoSuchBucket", "bucket not found");
      return;
    }

    const query = url.searchParams;

    if (method === "GET" && key === "" && query.get("list-type") === "2") {
      handleList(response, query, objects);
      return;
    }

    if (method === "GET" && key !== "" && !query.has("uploadId")) {
      handleGet(response, request, objects.get(key));
      return;
    }

    if (method === "HEAD" && key !== "") {
      const object = objects.get(key);
      if (!object) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, {
        "Content-Length": String(object.data.length),
        "Content-Type": object.contentType,
        "Last-Modified": object.lastModified.toUTCString(),
        ETag: '"fake-etag"',
      });
      response.end();
      return;
    }

    if (method === "PUT" && key !== "") {
      const copySource = request.headers["x-amz-copy-source"];
      if (typeof copySource === "string") {
        const sourceKey = decodeCopySource(copySource);
        const source = objects.get(sourceKey);
        if (!source) {
          sendError(response, 404, "NoSuchKey", "copy source not found");
          return;
        }
        objects.set(key, { ...source, lastModified: new Date() });
        sendXml(response, 200, "<CopyObjectResult><ETag>\"fake-etag\"</ETag></CopyObjectResult>");
        return;
      }

      if (query.has("uploadId") && query.has("partNumber")) {
        const uploadId = query.get("uploadId") ?? "";
        const partNumber = Number(query.get("partNumber"));
        const parts = uploads.get(uploadId);
        if (!parts) {
          sendError(response, 404, "NoSuchUpload", "upload not found");
          return;
        }
        parts.set(partNumber, body);
        response.writeHead(200, { ETag: `"part-${partNumber}"` });
        response.end();
        return;
      }

      if (request.headers["if-none-match"] === "*" && objects.has(key)) {
        sendError(response, 412, "PreconditionFailed", "object already exists");
        return;
      }
      objects.set(key, {
        data: body,
        lastModified: new Date(),
        contentType:
          typeof request.headers["content-type"] === "string"
            ? request.headers["content-type"]
            : "application/octet-stream",
      });
      response.writeHead(200, { ETag: '"fake-etag"' });
      response.end();
      return;
    }

    if (method === "DELETE" && key !== "") {
      if (query.has("uploadId")) {
        uploads.delete(query.get("uploadId") ?? "");
        response.writeHead(204);
        response.end();
        return;
      }
      objects.delete(key);
      response.writeHead(204);
      response.end();
      return;
    }

    if (method === "POST" && key === "" && query.has("delete")) {
      if (options.rejectDeleteObjectsStatus !== undefined) {
        sendError(
          response,
          options.rejectDeleteObjectsStatus,
          "NotImplemented",
          "DeleteObjects not supported",
        );
        return;
      }
      const xml = body.toString("utf8");
      const keys = [...xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((match) =>
        decodeXml(match[1] ?? ""),
      );
      if (keys.length > 1000) {
        sendError(response, 400, "MalformedXML", "cannot delete more than 1000 keys");
        return;
      }
      for (const deleteKey of keys) objects.delete(deleteKey);
      sendXml(response, 200, "<DeleteResult></DeleteResult>");
      return;
    }

    if (method === "POST" && key !== "" && query.has("uploads")) {
      uploadCounter += 1;
      const uploadId = `upload-${uploadCounter}`;
      uploads.set(uploadId, new Map());
      sendXml(
        response,
        200,
        `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
      );
      return;
    }

    if (method === "POST" && key !== "" && query.has("uploadId")) {
      const uploadId = query.get("uploadId") ?? "";
      const parts = uploads.get(uploadId);
      if (!parts) {
        sendError(response, 404, "NoSuchUpload", "upload not found");
        return;
      }
      const xml = body.toString("utf8");
      const numbers = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((match) =>
        Number(match[1]),
      );
      const data = Buffer.concat(
        numbers.map((number) => parts.get(number) ?? Buffer.alloc(0)),
      );
      objects.set(key, {
        data,
        lastModified: new Date(),
        contentType: "application/octet-stream",
      });
      uploads.delete(uploadId);
      sendXml(
        response,
        200,
        `<CompleteMultipartUploadResult><Key>${escapeXml(key)}</Key><ETag>"fake-etag"</ETag></CompleteMultipartUploadResult>`,
      );
      return;
    }

    sendError(response, 404, "NoSuchKey", "not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    bucket,
    objects,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function handleList(
  response: ServerResponse,
  query: URLSearchParams,
  objects: Map<string, FakeS3Object>,
): void {
  const prefix = query.get("prefix") ?? "";
  const delimiter = query.get("delimiter") ?? "";
  const maxKeys = Number(query.get("max-keys") ?? "1000");
  const token = query.get("continuation-token");

  interface ListEntry {
    kind: "object" | "prefix";
    key: string;
    object?: FakeS3Object;
  }

  const entries: ListEntry[] = [];
  const prefixes = new Set<string>();
  for (const [key, object] of objects) {
    if (!key.startsWith(prefix)) continue;
    const remainder = key.slice(prefix.length);
    if (delimiter === "") {
      entries.push({ kind: "object", key, object });
      continue;
    }
    const index = remainder.indexOf(delimiter);
    if (index === -1) {
      entries.push({ kind: "object", key, object });
    } else {
      const commonPrefix = `${prefix}${remainder.slice(0, index + delimiter.length)}`;
      if (!prefixes.has(commonPrefix)) {
        prefixes.add(commonPrefix);
        entries.push({ kind: "prefix", key: commonPrefix });
      }
    }
  }
  entries.sort((left, right) => left.key.localeCompare(right.key));

  const start = token ? Number(token) : 0;
  const page = entries.slice(start, start + maxKeys);
  const next = start + page.length;
  const truncated = next < entries.length;

  const xmlParts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<ListBucketResult>",
    `<Prefix>${escapeXml(prefix)}</Prefix>`,
    `<MaxKeys>${maxKeys}</MaxKeys>`,
    `<IsTruncated>${truncated ? "true" : "false"}</IsTruncated>`,
  ];
  if (truncated) xmlParts.push(`<NextContinuationToken>${next}</NextContinuationToken>`);
  for (const entry of page) {
    if (entry.kind === "object" && entry.object) {
      xmlParts.push(
        `<Contents><Key>${escapeXml(entry.key)}</Key><LastModified>${entry.object.lastModified.toISOString()}</LastModified><ETag>"fake-etag"</ETag><Size>${entry.object.data.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
      );
    } else if (entry.kind === "prefix") {
      xmlParts.push(`<CommonPrefixes><Prefix>${escapeXml(entry.key)}</Prefix></CommonPrefixes>`);
    }
  }
  xmlParts.push("</ListBucketResult>");
  sendXml(response, 200, xmlParts.join(""));
}

function handleGet(
  response: ServerResponse,
  request: IncomingMessage,
  object: FakeS3Object | undefined,
): void {
  if (!object) {
    sendError(response, 404, "NoSuchKey", "object not found");
    return;
  }
  const range = request.headers.range;
  if (typeof range === "string") {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) {
      sendError(response, 416, "InvalidRange", "invalid range");
      return;
    }
    const start = Number(match[1]);
    const end =
      match[2] === "" ? object.data.length - 1 : Math.min(Number(match[2]), object.data.length - 1);
    if (start > end || start >= object.data.length) {
      sendError(response, 416, "InvalidRange", "range not satisfiable");
      return;
    }
    const slice = object.data.subarray(start, end + 1);
    response.writeHead(206, {
      "Content-Length": String(slice.length),
      "Content-Type": object.contentType,
      "Content-Range": `bytes ${start}-${end}/${object.data.length}`,
      "Last-Modified": object.lastModified.toUTCString(),
      ETag: '"fake-etag"',
      "Accept-Ranges": "bytes",
    });
    response.end(slice);
    return;
  }
  response.writeHead(200, {
    "Content-Length": String(object.data.length),
    "Content-Type": object.contentType,
    "Last-Modified": object.lastModified.toUTCString(),
    ETag: '"fake-etag"',
    "Accept-Ranges": "bytes",
  });
  response.end(object.data);
}

function decodeCopySource(value: string): string {
  const segments = value.split("/").filter((segment) => segment !== "");
  return segments.slice(1).map(decodeSegment).join("/");
}

function decodeSegment(value: string): string {
  return decodeURIComponent(value);
}

function sendXml(response: ServerResponse, status: number, xml: string): void {
  response.writeHead(status, { "Content-Type": "application/xml" });
  response.end(xml);
}

function sendError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendXml(
    response,
    status,
    `<Error><Code>${code}</Code><Message>${escapeXml(message)}</Message></Error>`,
  );
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}
