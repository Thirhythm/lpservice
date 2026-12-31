import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { StorageError } from "./storage.js";

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
const EMPTY_PAYLOAD_SHA256 = createHash("sha256").update("").digest("hex");
const MAX_REDIRECTS = 5;
const MAX_DELETE_KEYS = 1000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [100, 300];

export interface S3ClientOptions {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface S3ObjectSummary {
  key: string;
  size: number;
  lastModified: string;
  etag: string;
}

export interface S3ListResult {
  objects: S3ObjectSummary[];
  prefixes: string[];
  nextContinuationToken?: string;
}

export interface S3HeadResult {
  size: number;
  contentType?: string;
  lastModified?: string;
  etag?: string;
}

export interface S3ListOptions {
  prefix?: string;
  delimiter?: string;
  continuationToken?: string;
  maxKeys?: number;
}

export interface S3PutOptions {
  contentLength: number;
  contentType?: string;
  ifNoneMatch?: string;
  signal?: AbortSignal;
}

export interface S3GetOptions {
  range?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface S3CopyOptions {
  ifNoneMatch?: string;
}

export interface S3MultipartPart {
  partNumber: number;
  etag: string;
}

export class S3Error extends StorageError {
  constructor(message: string, status: number, code?: string) {
    super(message, status, code);
    this.name = "S3Error";
  }
}

interface RequestInput {
  method: string;
  key?: string;
  query?: Array<[string, string | undefined]>;
  headers?: Record<string, string>;
  body?: Buffer | Uint8Array | Readable;
  contentLength?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  followRedirects?: boolean;
}

type RequestBody = NonNullable<RequestInit["body"]>;

interface BuiltRequest {
  url: URL;
  headers: Record<string, string>;
  body?: RequestBody;
  duplex?: "half";
}

class AttemptError extends Error {
  constructor(
    readonly failure: S3Error,
    readonly retryable: boolean,
  ) {
    super(failure.message);
    this.name = "AttemptError";
  }
}

export class S3Client {
  private readonly endpoint: URL;
  private readonly basePath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: S3ClientOptions) {
    this.endpoint = new URL(options.endpoint);
    this.basePath = this.endpoint.pathname.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async listObjectsV2(options: S3ListOptions = {}): Promise<S3ListResult> {
    const query: Array<[string, string | undefined]> = [
      ["list-type", "2"],
      ["prefix", options.prefix],
      ["delimiter", options.delimiter],
      ["continuation-token", options.continuationToken],
      ["max-keys", options.maxKeys === undefined ? undefined : String(options.maxKeys)],
    ];
    const response = await this.send({ method: "GET", query });
    const xml = await response.text();

    const objects = xmlBlocks(xml, "Contents").map((block) => ({
      key: xmlTag(block, "Key") ?? "",
      size: Number(xmlTag(block, "Size") ?? "0"),
      lastModified: xmlTag(block, "LastModified") ?? "",
      etag: xmlTag(block, "ETag") ?? "",
    }));
    const prefixes = xmlBlocks(xml, "CommonPrefixes")
      .map((block) => xmlTag(block, "Prefix") ?? "")
      .filter((prefix) => prefix !== "");
    const truncated = (xmlTag(xml, "IsTruncated") ?? "").toLowerCase() === "true";
    const nextContinuationToken = truncated ? xmlTag(xml, "NextContinuationToken") : undefined;

    return { objects, prefixes, nextContinuationToken };
  }

  async headObject(key: string, options: { signal?: AbortSignal } = {}): Promise<S3HeadResult> {
    const response = await this.send({ method: "HEAD", key, signal: options.signal });
    const headers = response.headers;
    const length = headers.get("content-length");
    return {
      size: length === null ? 0 : Number(length),
      contentType: headers.get("content-type") ?? undefined,
      lastModified: headers.get("last-modified") ?? undefined,
      etag: headers.get("etag") ?? undefined,
    };
  }

  async getObject(key: string, options: S3GetOptions = {}): Promise<Response> {
    return this.send({
      method: "GET",
      key,
      headers: options.range ? { range: options.range } : undefined,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      followRedirects: true,
    });
  }

  async putObject(
    key: string,
    body: Buffer | Uint8Array | Readable,
    options: S3PutOptions,
  ): Promise<{ etag?: string }> {
    const headers: Record<string, string> = {
      "content-type": options.contentType ?? "application/octet-stream",
      "content-length": String(options.contentLength),
    };
    if (options.ifNoneMatch) headers["if-none-match"] = options.ifNoneMatch;
    const response = await this.send({
      method: "PUT",
      key,
      headers,
      body,
      contentLength: options.contentLength,
      signal: options.signal,
      timeoutMs: 0,
    });
    return { etag: response.headers.get("etag") ?? undefined };
  }

  async copyObject(
    sourceKey: string,
    destKey: string,
    options: S3CopyOptions = {},
  ): Promise<void> {
    const headers: Record<string, string> = {
      "x-amz-copy-source": `/${awsUriEncode(this.options.bucket)}/${encodeKey(sourceKey)}`,
    };
    if (options.ifNoneMatch) headers["x-amz-copy-source-if-none-match"] = options.ifNoneMatch;
    const response = await this.send({
      method: "PUT",
      key: destKey,
      headers,
      contentLength: 0,
    });
    const xml = await response.text();
    throwIfXmlError(xml, "copyObject");
  }

  async deleteObject(key: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    try {
      await this.send({ method: "DELETE", key, signal: options.signal });
    } catch (error) {
      if (error instanceof StorageError && error.status === 404) return;
      throw error;
    }
  }

  async deleteObjects(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (keys.length === 1) {
      await this.deleteObject(keys[0] as string);
      return;
    }

    let failed = 0;
    for (let start = 0; start < keys.length; start += MAX_DELETE_KEYS) {
      const batch = keys.slice(start, start + MAX_DELETE_KEYS);
      const body = Buffer.from(
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          "<Delete>",
          "<Quiet>true</Quiet>",
          ...batch.map((key) => `<Object><Key>${escapeXml(key)}</Key></Object>`),
          "</Delete>",
        ].join(""),
        "utf8",
      );
      try {
        const response = await this.send({
          method: "POST",
          query: [["delete", ""]],
          headers: {
            "content-type": "application/xml",
            "content-md5": createHash("md5").update(body).digest("base64"),
          },
          body,
          contentLength: body.length,
        });
        const xml = await response.text();
        failed += xmlBlocks(xml, "Error")
          .map((block) => xmlTag(block, "Key") ?? "")
          .filter((key) => key !== "").length;
      } catch (error) {
        if (
          error instanceof S3Error &&
          (error.status === 400 ||
            error.status === 501 ||
            error.upstreamCode === "NotImplemented")
        ) {
          for (const key of batch) await this.deleteObject(key);
          continue;
        }
        throw error;
      }
    }
    if (failed > 0) {
      throw new S3Error(`S3 rejected deleteObjects for ${failed} key(s)`, 502);
    }
  }

  async createMultipartUpload(
    key: string,
    contentType = "application/octet-stream",
  ): Promise<string> {
    const response = await this.send({
      method: "POST",
      key,
      query: [["uploads", ""]],
      headers: { "content-type": contentType },
      contentLength: 0,
    });
    const xml = await response.text();
    throwIfXmlError(xml, "createMultipartUpload");
    const uploadId = xmlTag(xml, "UploadId");
    if (!uploadId) {
      throw new S3Error("S3 did not return an upload id", 502);
    }
    return uploadId;
  }

  async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Buffer | Readable,
    contentLength: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<string> {
    const response = await this.send({
      method: "PUT",
      key,
      query: [
        ["partNumber", String(partNumber)],
        ["uploadId", uploadId],
      ],
      headers: { "content-length": String(contentLength) },
      body,
      contentLength,
      signal: options.signal,
      timeoutMs: 0,
    });
    const etag = response.headers.get("etag");
    if (!etag) throw new S3Error("S3 did not return an ETag for the uploaded part", 502);
    return etag;
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: S3MultipartPart[],
  ): Promise<void> {
    const body = Buffer.from(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<CompleteMultipartUpload>",
        ...parts.map(
          (part) =>
            `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`,
        ),
        "</CompleteMultipartUpload>",
      ].join(""),
      "utf8",
    );
    const response = await this.send({
      method: "POST",
      key,
      query: [["uploadId", uploadId]],
      headers: { "content-type": "application/xml" },
      body,
      contentLength: body.length,
    });
    const xml = await response.text();
    throwIfXmlError(xml, "completeMultipartUpload");
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.send({
      method: "DELETE",
      key,
      query: [["uploadId", uploadId]],
    });
  }

  private async send(input: RequestInput): Promise<Response> {
    const maxAttempts = input.body instanceof Readable ? 1 : MAX_ATTEMPTS;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.sendOnce(input);
      } catch (error) {
        if (!(error instanceof AttemptError)) throw error;
        const canRetry = attempt < maxAttempts && error.retryable && !input.signal?.aborted;
        if (!canRetry) throw error.failure;
        const delayMs =
          RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)] ?? 0;
        await sleep(delayMs);
      }
    }
  }

  private async sendOnce(input: RequestInput): Promise<Response> {
    const built = this.buildRequest(input);
    const timeoutMs = input.timeoutMs ?? this.options.timeoutMs;
    const signal =
      timeoutMs > 0
        ? input.signal
          ? AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs)
        : input.signal;

    let url = built.url;
    let headers = built.headers;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: input.method,
        headers,
        body: built.body,
        duplex: built.duplex,
        signal,
        redirect: input.followRedirects ? "manual" : "follow",
      } as RequestInit & { duplex?: "half" });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AttemptError(
        new S3Error(`cannot reach object storage: ${reason}`, 502),
        true,
      );
    }

    if (input.followRedirects) {
      let hops = 0;
      while (isRedirect(response.status) && hops < MAX_REDIRECTS) {
        const location = response.headers.get("location");
        if (!location) break;
        await response.body?.cancel().catch(() => undefined);
        const next = new URL(location, url);
        if (next.origin !== url.origin) {
          headers = stripSensitiveHeaders(headers);
        }
        url = next;
        hops += 1;
        try {
          response = await this.fetchImpl(url, {
            method: input.method,
            headers,
            signal,
            redirect: "manual",
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new AttemptError(
            new S3Error(`cannot reach object storage: ${reason}`, 502),
            true,
          );
        }
      }
    }

    if (response.ok) return response;

    const raw = await response.text().catch(() => "");
    const code = xmlTag(raw, "Code");
    const detail = xmlTag(raw, "Message");
    const suffix = detail ? `: ${detail}` : "";
    const target = input.key ? ` ${input.key}` : "";
    throw new AttemptError(
      new S3Error(
        `object storage rejected ${input.method}${target} (${code ?? `HTTP ${response.status}`}${suffix})`,
        mapErrorStatus(response.status, code),
        code,
      ),
      isRetryableStatus(response.status),
    );
  }

  private buildRequest(input: RequestInput): BuiltRequest {
    const bucketSegment = awsUriEncode(this.options.bucket);
    const keyPath = input.key === undefined ? "" : `/${encodeKey(input.key)}`;
    const canonicalUri = `${this.basePath}/${bucketSegment}${keyPath}`;

    const queryEntries = (input.query ?? [])
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([key, value]) => [awsUriEncode(key), awsUriEncode(value)] as const)
      .sort((left, right) =>
        left[0] === right[0]
          ? left[1].localeCompare(right[1])
          : left[0].localeCompare(right[0]),
      );
    const canonicalQuery = queryEntries.map(([key, value]) => `${key}=${value}`).join("&");

    const url = new URL(this.options.endpoint);
    url.pathname = canonicalUri;
    url.search = canonicalQuery === "" ? "" : `?${canonicalQuery}`;

    const now = this.now();
    const amzDate = formatAmzDate(now);
    const dateStamp = amzDate.slice(0, 8);

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.headers ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    headers.host = url.host;
    headers["x-amz-date"] = amzDate;

    let payloadHash: string;
    if (input.body instanceof Readable) {
      payloadHash = UNSIGNED_PAYLOAD;
    } else if (input.body === undefined) {
      payloadHash = EMPTY_PAYLOAD_SHA256;
    } else {
      payloadHash = sha256Hex(input.body);
    }
    headers["x-amz-content-sha256"] = payloadHash;

    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames
      .map((name) => `${name}:${normalizeHeaderValue(headers[name] as string)}\n`)
      .join("");
    const signedHeaders = signedHeaderNames.join(";");
    const canonicalRequest = [
      input.method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");
    const credentialScope = `${dateStamp}/${this.options.region}/${SERVICE}/aws4_request`;
    const stringToSign = [
      ALGORITHM,
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = signString(stringToSign, this.options, dateStamp);
    headers.authorization = `${ALGORITHM} Credential=${this.options.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const requestHeaders = { ...headers };
    delete requestHeaders.host;

    let body: RequestBody | undefined;
    let duplex: "half" | undefined;
    if (input.body instanceof Readable) {
      body = Readable.toWeb(input.body) as unknown as RequestBody;
      duplex = "half";
    } else if (input.body !== undefined) {
      body = input.body as unknown as RequestBody;
    }

    return { url, headers: requestHeaders, body, duplex };
  }
}

function signString(
  stringToSign: string,
  options: S3ClientOptions,
  dateStamp: string,
): string {
  const dateKey = hmac(`AWS4${options.secretAccessKey}`, dateStamp);
  const regionKey = hmac(dateKey, options.region);
  const serviceKey = hmac(regionKey, SERVICE);
  const signingKey = hmac(serviceKey, "aws4_request");
  return createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function encodeKey(key: string): string {
  return key.split("/").map(awsUriEncode).join("/");
}

function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function isRetryableStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name === "authorization" || name === "host" || name.startsWith("x-amz-")) continue;
    result[name] = value;
  }
  return result;
}

function mapErrorStatus(httpStatus: number, code?: string): number {
  if (code === "NoSuchKey" || code === "NotFound" || code === "NoSuchUpload") return 404;
  if (httpStatus === 404) return 404;
  if (httpStatus === 412 || code === "PreconditionFailed") return 409;
  if (httpStatus === 403) return 403;
  if (httpStatus === 504) return 504;
  if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 401) return httpStatus;
  return 502;
}

function xmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(xml);
  return match ? decodeXml(match[1] ?? "") : undefined;
}

function xmlBlocks(xml: string, tag: string): string[] {
  const blocks: string[] = [];
  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    blocks.push(match[1] ?? "");
  }
  return blocks;
}

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_match, entity: string) => {
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "amp") return "&";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return _match;
  });
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function throwIfXmlError(xml: string, operation: string): void {
  if (!xml.includes("<Error>")) return;
  const code = xmlTag(xml, "Code");
  const message = xmlTag(xml, "Message");
  throw new S3Error(
    `object storage rejected ${operation} (${code ?? "Error"}${message ? `: ${message}` : ""})`,
    mapErrorStatus(400, code),
    code,
  );
}
