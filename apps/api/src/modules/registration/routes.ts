import { Router, type RequestHandler } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import type { Config } from '../../config/env.js';
import type { Db } from '../../db/prisma.js';
import { notFound } from '../../http/errors.js';
import { perIpLimit, perKeyLimit } from '../../http/rateLimit.js';
import { validateBody } from '../../http/validate.js';
import { email, name, password } from '../admin/routes.js';
import type { DispatchMail } from './mail.js';
import { createRegistrationService } from './service.js';

export const registerSchema = z.strictObject({ email, name, password }); // no `role`: strict, so sending one is a 400
export const verifyEmailSchema = z.strictObject({ token: z.string().min(20).max(200) });
export const resendSchema = z.strictObject({ email });

const HOUR = 3600_000;

/**
 * Self-registration (T-54), under /api/auth. `dispatch` is undefined when the server cannot send mail (no SMTP_HOST): the routes then
 * answer 404, because an account nobody can verify is a dead end. They stay mounted so the route list does not depend on configuration.
 */
export function registrationRoutes(db: Db, config: Config, dispatch: DispatchMail | undefined) {
  const router = Router();
  const service = createRegistrationService(db, dispatch ?? (() => undefined));

  // On these three routes only: this router shares the /auth prefix with login, refresh and the rest, which must not be affected.
  const needsMail: RequestHandler = (_req, _res, next) => {
    next(dispatch ? undefined : notFound());
  };

  const perIpHour = perKeyLimit(
    config.RATE_LIMIT_REGISTER_PER_HOUR,
    HOUR,
    (req) => ipKeyGenerator(req.ip ?? ''),
    'Too many attempts, try again later',
  );
  // Per address AND email: a limit on the address alone would let one client mail-bomb many people from one connection each hour,
  // and one on the email alone would let anyone block a person from getting their link.
  const perIpEmailHour = perKeyLimit(
    config.RATE_LIMIT_REGISTER_PER_HOUR,
    HOUR,
    (req) => `${ipKeyGenerator(req.ip ?? '')}|${req.body?.email ?? ''}`,
  );
  const spendLimit = perIpLimit(config.RATE_LIMIT_AUTH_PER_MIN);

  router.post('/register', needsMail, perIpHour, validateBody(registerSchema), async (req, res) => {
    await service.register(req.log, req.body);
    res.status(202).json({ message: 'Check your email to confirm your address' });
  });

  // POST, not GET: a mail scanner that opens every link would otherwise spend the one-time token before the person clicks it.
  router.post(
    '/verify-email',
    needsMail,
    spendLimit,
    validateBody(verifyEmailSchema),
    async (req, res) => {
      await service.verifyEmail(req.log, req.body.token);
      res.json({ message: 'Email confirmed. An administrator will review your registration' });
    },
  );

  router.post(
    '/resend-verification',
    needsMail,
    perIpHour,
    validateBody(resendSchema),
    perIpEmailHour,
    async (req, res) => {
      await service.resend(req.body.email);
      res
        .status(202)
        .json({ message: 'If that address is waiting for confirmation, a new link is on its way' });
    },
  );

  return router;
}
