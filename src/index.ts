import { AccountService } from "./accounts.js";
import { buildApp } from "./app.js";
import { AuditService } from "./audit.js";
import { ChartRegistry } from "./chart-registry.js";
import { ChartService } from "./charts.js";
import { CloudJobService } from "./cloud-jobs.js";
import { CloudService } from "./cloud.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./database.js";
import { SmtpMailSender } from "./email.js";
import { HashCache } from "./hash.js";
import { HfBucketStorage } from "./hf-bucket.js";
import { MAIL_CLEANUP_INTERVAL_MS, MailService } from "./mails.js";
import { S3Client } from "./s3-client.js";
import { ServiceStateStore } from "./service-state.js";
import { Sha256Service } from "./sha256.js";
import { Sha256JobService } from "./sha256-jobs.js";
import { VerificationService } from "./verification.js";

const config = loadConfig();

const db = openDatabase(config.accounts.dbPath);

const cache = new HashCache(config.hashCachePath);
await cache.load();

const s3 = new S3Client({
  endpoint: config.storage.endpoint,
  region: config.storage.region,
  bucket: config.storage.bucket,
  accessKeyId: config.storage.accessKeyId,
  secretAccessKey: config.storage.secretAccessKey,
  timeoutMs: config.storage.timeoutMs,
});

const storage = new HfBucketStorage({
  client: s3,
  publicUrl: config.storage.publicUrl,
  listCacheTtlMs: config.listCacheTtlMs,
});

const sha256 = new Sha256Service({
  cache,
  storage,
  concurrency: config.sha256Concurrency,
});

const sha256Jobs = new Sha256JobService({
  storage,
  sha256,
  basePath: config.storage.basePath,
});

const accounts = new AccountService({
  db,
  superAdminEmails: config.accounts.superAdminEmails,
  tokenTtlDays: config.accounts.tokenTtlDays,
});

const mailSender = config.mail ? new SmtpMailSender(config.mail) : undefined;

const verification = new VerificationService({
  db,
  mail: mailSender,
  emailExists: (email) => accounts.emailExists(email),
  secret: config.apiKey,
});

const serviceState = new ServiceStateStore({ db });

const audit = new AuditService({ db });

const mails = new MailService({ db });

const chartRegistry = new ChartRegistry({ db });

const cloudJobs = new CloudJobService({
  db,
  storage,
  basePath: config.storage.basePath,
  chartTracker: chartRegistry,
});
cloudJobs.recoverInterrupted();

const streamIdleTimeoutMs = config.streamIdleTimeoutMs ?? 60_000;

const cloud = new CloudService({
  storage,
  basePath: config.storage.basePath,
  uploadMaxBytes: config.cloud.uploadMaxBytes,
  streamIdleTimeoutMs,
  jobs: cloudJobs,
});

const charts = new ChartService({
  storage,
  registry: chartRegistry,
  basePath: config.storage.basePath,
  uploadMaxBytes: config.cloud.uploadMaxBytes,
  streamIdleTimeoutMs,
});

const app = await buildApp({
  config,
  storage,
  sha256,
  sha256Jobs,
  accounts,
  verification,
  mails,
  cloud,
  charts,
  serviceState,
  audit,
});

const mailCleanupTimer = setInterval(() => {
  try {
    const removed = mails.purgeExpired();
    if (removed > 0) app.log.info({ removed }, "purged expired mails");
  } catch (error) {
    app.log.error({ err: error }, "failed to purge expired mails");
  }
}, MAIL_CLEANUP_INTERVAL_MS);
mailCleanupTimer.unref();

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "shutting down");
  clearInterval(mailCleanupTimer);
  try {
    await app.close();
  } catch (error) {
    app.log.error({ err: error }, "failed to close HTTP server");
  }
  try {
    await cache.save();
  } catch (error) {
    app.log.error({ err: error }, "failed to save SHA256 cache");
  }
  try {
    db.close();
  } catch (error) {
    app.log.error({ err: error }, "failed to close database");
  }
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ port: config.port, host: config.host });
} catch (error) {
  app.log.error({ err: error }, "failed to start server");
  process.exit(1);
}
