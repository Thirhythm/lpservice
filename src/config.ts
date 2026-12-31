import path from "node:path";
import { normalizeStoragePath } from "./paths.js";
import { isValidEmail, normalizeEmail } from "./validation.js";

export interface StorageConfig {
  namespace: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
  region: string;
  basePath: string;
  timeoutMs: number;
  publicUrl?: string;
}

export interface AccountsConfig {
  dbPath: string;
  superAdminEmails: ReadonlySet<string>;
  tokenTtlDays: number;
}

export interface CloudConfig {
  uploadMaxBytes: number;
}

export interface MailConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
  from: string;
}

export interface RateLimitConfig {
  windowSeconds: number;
  maxRequests: number;
}

export interface Config {
  port: number;
  host: string;
  apiKey: string;
  trustProxy: boolean | string;
  storage: StorageConfig;
  accounts: AccountsConfig;
  cloud: CloudConfig;
  mail?: MailConfig;
  hashCachePath: string;
  sha256Concurrency: number;
  metricsDiskRoot: string;
  streamIdleTimeoutMs: number;
  listCacheTtlMs: number;
  authRateLimit: RateLimitConfig;
  codeRateLimit: RateLimitConfig;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

function positiveInteger(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function httpUrl(raw: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must use http or https`);
  }
  return raw.replace(/\/+$/, "");
}

function parseTrustProxy(raw: string | undefined): boolean | string {
  const value = raw?.trim();
  if (!value) return "127.0.0.1";
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  return value;
}

function parseBoolean(raw: string, name: string): boolean {
  const value = raw.trim().toLowerCase();
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`${name} must be true or false`);
}

function parseMailConfig(env: NodeJS.ProcessEnv): MailConfig | undefined {
  const host = env.SMTP_HOST?.trim();
  if (!host) return undefined;

  const from = env.SMTP_FROM?.trim();
  if (!from) throw new Error("SMTP_FROM is required when SMTP_HOST is set");

  const port = positiveInteger(env.SMTP_PORT, 465, "SMTP_PORT");
  const secureRaw = env.SMTP_SECURE?.trim();
  const secure = secureRaw ? parseBoolean(secureRaw, "SMTP_SECURE") : port === 465;

  const user = env.SMTP_USER?.trim() || undefined;
  const password = env.SMTP_PASSWORD || undefined;
  if (user && !password) {
    throw new Error("SMTP_PASSWORD is required when SMTP_USER is set");
  }

  return { host, port, secure, user, password, from };
}

function parseEmailSet(raw: string | undefined, name: string): ReadonlySet<string> {
  const emails = new Set<string>();
  if (!raw) return emails;
  for (const part of raw.split(",")) {
    const email = part.trim();
    if (email === "") continue;
    if (!isValidEmail(email)) {
      throw new Error(`${name} contains an invalid email address: ${email}`);
    }
    emails.add(normalizeEmail(email));
  }
  return emails;
}

function parseStorageConfig(env: NodeJS.ProcessEnv): StorageConfig {
  const namespace = required(env, "HF_BUCKET_NAMESPACE");
  const bucket = required(env, "HF_BUCKET_NAME");
  if (bucket.includes("/")) {
    throw new Error("HF_BUCKET_NAME must be the bare bucket name without the namespace");
  }
  const accessKeyId = required(env, "HF_S3_ACCESS_KEY_ID");
  const secretAccessKey = required(env, "HF_S3_SECRET_ACCESS_KEY");

  const endpointRaw = env.HF_S3_ENDPOINT?.trim();
  const endpoint = httpUrl(
    endpointRaw || `https://${namespace}.s3.hf.co`,
    "HF_S3_ENDPOINT",
  );
  const publicUrlRaw = env.STORAGE_PUBLIC_URL?.trim();

  return {
    namespace,
    bucket,
    accessKeyId,
    secretAccessKey,
    endpoint,
    region: env.HF_S3_REGION?.trim() || "us-east-1",
    basePath: normalizeStoragePath(env.HF_BUCKET_PREFIX ?? "/"),
    timeoutMs: positiveInteger(env.STORAGE_TIMEOUT_MS, 15_000, "STORAGE_TIMEOUT_MS"),
    publicUrl: publicUrlRaw ? httpUrl(publicUrlRaw, "STORAGE_PUBLIC_URL") : undefined,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = required(env, "API_KEY");
  if (apiKey.length < 32) throw new Error("API_KEY must be at least 32 characters");

  return {
    port: positiveInteger(env.PORT, 3000, "PORT"),
    host: env.HOST?.trim() || "127.0.0.1",
    apiKey,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    storage: parseStorageConfig(env),
    accounts: {
      dbPath: path.resolve(env.ACCOUNT_DB_PATH?.trim() || "./data/accounts.db"),
      superAdminEmails: parseEmailSet(env.SUPER_ADMIN_EMAILS, "SUPER_ADMIN_EMAILS"),
      tokenTtlDays: positiveInteger(env.ACCOUNT_TOKEN_TTL_DAYS, 30, "ACCOUNT_TOKEN_TTL_DAYS"),
    },
    cloud: {
      uploadMaxBytes: positiveInteger(
        env.CLOUD_UPLOAD_MAX_BYTES,
        2 * 1024 * 1024 * 1024,
        "CLOUD_UPLOAD_MAX_BYTES",
      ),
    },
    mail: parseMailConfig(env),
    hashCachePath: path.resolve(env.HASH_CACHE_PATH?.trim() || "./data/hash-cache.json"),
    sha256Concurrency: positiveInteger(env.SHA256_CONCURRENCY, 2, "SHA256_CONCURRENCY"),
    metricsDiskRoot: path.resolve(env.METRICS_DISK_ROOT?.trim() || "./data"),
    streamIdleTimeoutMs: positiveInteger(
      env.STREAM_IDLE_TIMEOUT_MS,
      60_000,
      "STREAM_IDLE_TIMEOUT_MS",
    ),
    listCacheTtlMs: nonNegativeInteger(
      env.STORAGE_LIST_CACHE_TTL_MS,
      10_000,
      "STORAGE_LIST_CACHE_TTL_MS",
    ),
    authRateLimit: {
      windowSeconds: 60,
      maxRequests: positiveInteger(
        env.AUTH_RATE_LIMIT_PER_MINUTE,
        60,
        "AUTH_RATE_LIMIT_PER_MINUTE",
      ),
    },
    codeRateLimit: {
      windowSeconds: 60,
      maxRequests: positiveInteger(
        env.CODE_RATE_LIMIT_PER_MINUTE,
        10,
        "CODE_RATE_LIMIT_PER_MINUTE",
      ),
    },
  };
}
