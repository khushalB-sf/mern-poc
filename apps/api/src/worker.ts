import pino from 'pino';
import { loadConfig } from './config/env.js';
import { createDb } from './db/prisma.js';
import { startMaintenance } from './maintenance.js';
import { createSmtpSender } from './modules/mail/mailer.js';
import { createMailDelivery } from './modules/registration/mail.js';
import { startNotificationWorker } from './queue.js';

/**
 * The background worker (T-45): the housekeeping jobs, in their own process, from the same image as the API (see compose.yaml: `worker`).
 * It serves no HTTP, so it adds no route to the authorization sweep or the OpenAPI document. It is safe to run more than one: each job
 * takes a Postgres advisory lock (maintenance.ts), so two workers never run the same job at the same moment.
 *
 * No tracing here: the jobs have no incoming trace to join (T-39), and the thing that watches them is a metric the API computes.
 */
const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL });
const db = createDb(config.DATABASE_URL, {
  statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  connectTimeoutMs: config.DB_CONNECT_TIMEOUT_MS,
});

const maintenance = startMaintenance(db, logger);
const send = createSmtpSender(config);
const notifications = config.REDIS_URL
  ? startNotificationWorker(config.REDIS_URL, db, logger, {
      ...(send && { deliverMail: createMailDelivery(db, config, send) }),
    })
  : undefined;
logger.info({ notificationQueue: Boolean(notifications) }, 'worker started');
// This process has no server, and the maintenance timer is unref()'d (so tests can end). Without Redis nothing else is left, so the
// process exited 0 about 10 s after start, when the idle database connections closed (found in T-46; jobs.process.test.ts).
const keepAlive = setInterval(() => undefined, 60_000);

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(keepAlive);
  logger.info({ signal }, 'worker shutting down');
  setTimeout(() => process.exit(1), 10_000).unref(); // hard stop, as in main.ts
  // Wait for a run in progress (a purge is cut off by nothing), then close the database.
  void maintenance
    .stop()
    .then(() => notifications?.close())
    .then(() => db.$disconnect())
    .then(() => process.exit(0));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
