import { AccountService } from "./accounts.js";
import { buildApp } from "./app.js";
import { ChartService } from "./charts.js";
import { CloudService } from "./cloud.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./database.js";
import { SmtpMailSender } from "./email.js";
import { HashCache } from "./hash.js";
import { MAIL_CLEANUP_INTERVAL_MS, MailService } from "./mails.js";
import { OpenListClient } from "./openlist.js";
import { ServiceStateStore } from "./service-state.js";
import { Sha256Service } from "./sha256.js";
import { VerificationService } from "./verification.js";

const config = loadConfig();

const db = openDatabase(config.accounts.dbPath);

const cache = new HashCache(config.hashCachePath);
await cache.load();

const openlist = new OpenListClient({
  baseUrl: config.openlist.baseUrl,
  username: config.openlist.username,
  password: config.openlist.password,
  token: config.openlist.token,
  timeoutMs: config.openlist.timeoutMs,
  publicUrl: config.openlist.publicUrl,
});

const sha256 = new Sha256Service({
  cache,
  localRoot: config.openlist.localRoot,
  basePath: config.openlist.basePath,
  concurrency: config.sha256Concurrency,
});

const accounts = new AccountService({
  db,
  adminEmails: config.accounts.adminEmails,
  superAdminEmails: config.accounts.superAdminEmails,
  tokenTtlDays: config.accounts.tokenTtlDays,
});

const mailSender = config.mail ? new SmtpMailSender(config.mail) : undefined;

const verification = new VerificationService({
  db,
  mail: mailSender,
  emailExists: (email) => accounts.emailExists(email),
});

const serviceState = new ServiceStateStore({ db });

const mails = new MailService({ db });

const cloud = new CloudService({
  openlist,
  basePath: config.openlist.basePath,
  uploadMaxBytes: config.cloud.uploadMaxBytes,
  taskTimeoutMs: config.cloud.taskTimeoutMs,
});

const charts = new ChartService({
  openlist,
  localRoot: config.openlist.localRoot,
  basePath: config.openlist.basePath,
  uploadMaxBytes: config.cloud.uploadMaxBytes,
  taskTimeoutMs: config.cloud.taskTimeoutMs,
});

const app = await buildApp({
  config,
  openlist,
  sha256,
  accounts,
  verification,
  mails,
  cloud,
  charts,
  serviceState,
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
