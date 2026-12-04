import type { Logger } from 'pino';
import type { Config } from './config/env.js';
import type { Telemetry } from './telemetry.js';
import { createDb } from './db/prisma.js';
import { createApp } from './http/app.js';
import { listen } from './http/listen.js';
import { useRateLimitStore } from './http/rateLimit.js';
import { redisStoreFactory } from './http/redisStore.js';
import { createNotifier } from './queue.js';

/** The application proper. `server.ts` calls this after the configuration is read and telemetry has started (see telemetry.ts). */
export function run(config: Config, logger: Logger, telemetry: Telemetry) {
  const db = createDb(config.DATABASE_URL, {
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    connectTimeoutMs: config.DB_CONNECT_TIMEOUT_MS,
  });

  const redis = config.REDIS_URL
    ? redisStoreFactory(config.REDIS_URL, {
        // The line an alert would read (T-40): the shared rate-limit counters are down and each instance counts alone.
        onChange: (state, info) => {
          const fields = { breaker: state, failures: info.failures };
          if (state === 'open')
            logger.error(
              fields,
              'rate-limit store: Redis is failing, counting in memory per instance',
            );
          else logger.info(fields, `rate-limit store: ${state}`);
        },
      })
    : undefined;
  if (redis) useRateLimitStore(redis.factory); // before createApp: the limiters pick the store up when created
  // Notifications go through a queue when there is a Redis to hold it (T-45); the worker process consumes it.
  const notifier = config.REDIS_URL ? createNotifier(config.REDIS_URL) : undefined;
  const app = createApp({ config, logger, db, notifier });
  // The housekeeping jobs (token purge, key purge, anonymiser) run in the worker process, not here (T-45): scaling the API must not multiply them.
  const server = listen(app, config.PORT, () =>
    logger.info({ port: config.PORT }, 'api listening'),
  );

  let shuttingDown = false;
  function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    // Hard stop if connections refuse to drain.
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(async () => {
      redis?.client.disconnect();
      await notifier?.close();
      await db.$disconnect();
      await telemetry.shutdown(); // flush the last spans; bounded and never throws (telemetry.ts), inside the 10 s hard stop
      process.exit(0);
    });
    server.closeIdleConnections();
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
