import { randomBytes, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Config } from '../../config/env.js';
import type { Db } from '../../db/prisma.js';
import type { MailJob, Notifier } from '../../queue.js';
import { hashToken } from '../auth/tokens.js';
import type { SendMail } from '../mail/mailer.js';
import { approved, newUserForAdmin, rejected, verifyEmail } from '../mail/templates.js';

/** How long the link in a verification email works. */
export const VERIFY_TTL_MS = 24 * 3600 * 1000;

const baseUrl = (config: Config) => config.APP_BASE_URL ?? config.ALLOWED_ORIGINS[0]!;

/**
 * Sends the mail a job asks for. Used by the worker (when there is a queue) and inline (when there is not, or Redis is down).
 * It looks everything up at send time, so a job that waited in the queue acts on what is true now: a user who was approved, disabled or
 * deleted meanwhile gets no stale mail. Throws when the mail server refuses, so the queue retries.
 */
export function createMailDelivery(db: Db, config: Config, send: SendMail) {
  const link = (path: string) => new URL(path, baseUrl(config)).toString();

  return async function deliver(job: MailJob): Promise<void> {
    const user = await db.appUser.findFirst({
      where: { id: job.userId, deletedAt: null },
      select: { id: true, email: true, name: true, status: true },
    });
    if (!user) return;

    if (job.mail === 'verify') {
      if (user.status !== 'PENDING_VERIFICATION') return;
      // The token exists only in the email and as a hash here. Minting it now replaces the earlier one, so asking again
      // ends the old link, and a queue that retries a failed send just mints another.
      const token = randomBytes(32).toString('base64url');
      await db.appUser.update({
        where: { id: user.id },
        data: {
          verifyTokenHash: hashToken(token),
          verifyTokenExpiresAt: new Date(Date.now() + VERIFY_TTL_MS),
        },
      });
      const m = verifyEmail(user.name, link(`/verify-email?token=${encodeURIComponent(token)}`));
      return send({ to: user.email, ...m });
    }
    if (job.mail === 'approved') {
      if (user.status !== 'ACTIVE') return;
      return send({ to: user.email, ...approved(user.name, link('/login')) });
    }
    if (job.mail === 'rejected') {
      if (user.status !== 'REJECTED') return;
      return send({ to: user.email, ...rejected(user.name, job.reason) });
    }
    // admin-new-user: every active admin, each their own mail (one address failing must not hide the rest).
    if (user.status !== 'PENDING_APPROVAL') return;
    const admins = await db.appUser.findMany({
      where: { role: 'ADMIN', active: true, deletedAt: null },
      select: { email: true, name: true },
    });
    const results = await Promise.allSettled(
      admins.map((a) =>
        send({
          to: a.email,
          ...newUserForAdmin(a.name, user.name, link('/admin/users?status=PENDING_APPROVAL')),
        }),
      ),
    );
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length > 0)
      throw new Error(`${failed.length} of ${admins.length} admin mails failed`);
  };
}

export type DispatchMail = (job: MailJob) => void;

/**
 * Hands a job to the queue, or sends it inline when there is no queue or Redis cannot be reached (the same fallback as a review's
 * notification). It never throws and is not awaited by the caller: a mail server that is slow or down must not fail, or slow down, a
 * registration or an approval; and a registration whose email already exists (nothing to send) must take as long as one that sends.
 */
export function createDispatch(
  deliver: (job: MailJob) => Promise<void>,
  log: Logger,
  notifier?: Notifier,
): DispatchMail {
  return (job) => {
    void (async () => {
      try {
        if (notifier) {
          try {
            // A random part in the id: BullMQ keeps finished ids for an hour and drops an add whose id it still knows, which would
            // silently swallow a second "send me the link again".
            await notifier.enqueue(job, `mail-${job.mail}-${job.userId}-${randomUUID()}`);
            return;
          } catch (err) {
            log.error({ err }, 'mail queue unavailable: sending the mail directly');
          }
        }
        await deliver(job);
      } catch (err) {
        // The user and kind, never the address or the link.
        log.error({ err, mail: job.mail, userId: job.userId }, 'mail could not be sent');
      }
    })();
  };
}
