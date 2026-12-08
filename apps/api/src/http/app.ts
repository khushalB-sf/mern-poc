import type { Notifier } from '../queue.js';
import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import express, { type Express, type RequestHandler, type Response } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import type { Config } from '../config/env.js';
import type { Db } from '../db/prisma.js';
import { adminRoutes } from '../modules/admin/routes.js';
import { authRoutes } from '../modules/auth/routes.js';
import { createSmtpSender, type SendMail } from '../modules/mail/mailer.js';
import { createDispatch, createMailDelivery } from '../modules/registration/mail.js';
import { registrationRoutes } from '../modules/registration/routes.js';
import { departmentRoutes } from '../modules/departments/routes.js';
import { keyRoutes } from '../modules/keys/routes.js';
import { notificationRoutes } from '../modules/notifications/routes.js';
import { questionRoutes } from '../modules/questions/routes.js';
import { tagRoutes } from '../modules/tags/routes.js';
import { docsRoutes } from '../docs/routes.js';
import { originCheck } from './csrf.js';
import { createMetrics, recordBase } from './metrics.js';
import { perIpLimit, perUserLimit, restartLimiterNumbering } from './rateLimit.js';
import { accessLogLevel } from './logging.js';
import { rejectNul } from './nul.js';
import { traceContext } from './trace.js';
import { errorHandler, notFoundHandler } from './errors.js';

export interface AppDeps {
  config: Config;
  logger: Logger;
  db: Db;
  /** The notification queue (T-45); absent without Redis, and notifications are then inserted inside the review's transaction. */
  notifier?: Notifier;
  /** Outgoing mail (T-54). Absent: built from SMTP_HOST, and without that there is no mail and self-registration is off. Tests pass a recorder. */
  mail?: SendMail;
}

export function createApp({ config, logger, db, notifier, mail }: AppDeps): Express {
  restartLimiterNumbering();
  const app = express();
  const metrics = createMetrics(config.METRICS_TOKEN, db, notifier);
  app.use(metrics.middleware);

  // Take the client IP from X-Forwarded-For only for as many proxy hops as are configured. The default
  // is none: trusting the header when the API is reachable directly lets a client pick its own
  // rate-limit key. Docker sets 1 (nginx).
  app.set('trust proxy', config.TRUST_PROXY);

  app.use(
    pinoHttp({
      logger,
      // Always generate our own id; never trust a client-supplied one (log forging).
      genReqId: (_req, res) => {
        const id = randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      redact: {
        // `traceparent` too: the request logger writes every header, and this one is chosen by the caller. What is logged is
        // `traceId`, the value that passed the check in trace.ts.
        paths: [
          'req.headers.cookie',
          'req.headers.authorization',
          'req.headers.traceparent',
          'res.headers["set-cookie"]',
        ],
        censor: '[redacted]',
      },
      // The completed-request line is written by the logger pino-http made, not by `req.log`, so it needs the id too.
      customProps: (_req, res) => ({ traceId: (res as unknown as Response).locals.traceId }),
      customLogLevel: accessLogLevel,
      quietReqLogger: true,
    }),
  );
  app.use(traceContext);
  app.use(helmet());
  // Authenticated, per-user JSON must not be stored by browsers or shared caches (back button after
  // logout, shared proxies). The Swagger page is static and left alone.
  app.use('/api', (req, res, next) => {
    if (!req.path.startsWith('/docs') && req.path !== '/openapi.json') {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use(rejectNul);
  app.use(originCheck(config.ALLOWED_ORIGINS));

  const api = express.Router();
  api.use(recordBase);
  if (config.DOCS_ENABLED) api.use(docsRoutes());
  const send = mail ?? createSmtpSender(config);
  const dispatchMail = send
    ? createDispatch(createMailDelivery(db, config, send), logger, notifier)
    : undefined;
  api.use(
    '/auth',
    recordBase,
    registrationRoutes(db, config, dispatchMail),
    authRoutes(db, config),
  );
  api.use('/questions', recordBase, questionRoutes(db, config, notifier));
  // One allowance per signed-in user for everything that is not the questions API (which has its own).
  const otherLimit = perUserLimit(config.RATE_LIMIT_OTHER_PER_MIN);
  api.use('/tags', recordBase, tagRoutes(db, config, otherLimit));
  api.use('/departments', recordBase, departmentRoutes(db, config, otherLimit));
  api.use('/notifications', recordBase, notificationRoutes(db, config, otherLimit));
  api.use('/keys', recordBase, keyRoutes(db, config, otherLimit));
  api.use('/admin', recordBase, adminRoutes(db, config, otherLimit, dispatchMail));
  // Probes come last in the file so the limiters above keep their numbers (a shared store names them by creation order).
  // One allowance per client address, not per user: nobody is signed in. A platform probe is a few calls a minute, so the
  // default (600) is far above that, and a flood is refused with a 429, which (unlike a 200 probe) is logged (F3).
  // In memory, never Redis: a probe that waits on a helper is a probe that lies about the service (T-41).
  api.use(
    ['/health', '/metrics'],
    perIpLimit(config.RATE_LIMIT_PROBE_PER_MIN, undefined, { shared: false }),
  );
  // Liveness: the process answers. Readiness (and the original /health): it can also reach the database.
  api.get('/health/live', (_req, res) => {
    res.json({ status: 'ok' });
  });
  const ready: RequestHandler = async (_req, res) => {
    try {
      await db.$queryRaw`SELECT 1`;
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  };
  api.get('/health', ready);
  api.get('/health/ready', ready);
  api.get('/metrics', metrics.handler); // 404 unless METRICS_TOKEN is set
  app.use('/api', api);

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
