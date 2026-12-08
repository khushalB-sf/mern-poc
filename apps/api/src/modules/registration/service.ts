import type { Logger } from 'pino';
import type { Db } from '../../db/prisma.js';
import { AppError } from '../../http/errors.js';
import { recordAudit } from '../audit/audit.repo.js';
import { isUnique } from '../admin/unique.js';
import { hashPassword } from '../auth/password.js';
import { hashToken } from '../auth/tokens.js';
import type { DispatchMail } from './mail.js';

const invalidToken = () =>
  new AppError(400, 'INVALID_TOKEN', 'This link is invalid, was already used, or has expired');

export interface Registration {
  email: string;
  name: string;
  password: string;
}

export function createRegistrationService(db: Db, dispatch: DispatchMail) {
  return {
    /**
     * Creates the account in PENDING_VERIFICATION and asks for the verification mail. It returns the same thing whether or not the
     * email was already taken, and does the same slow work (the Argon2 hash) either way, so the response says nothing about who is
     * registered. The role is never an input: a registration is always a plain USER, and an admin can change that later.
     */
    async register(log: Logger, input: Registration): Promise<void> {
      const passwordHash = await hashPassword(input.password); // before the transaction: it is slow by design
      try {
        const user = await db.$transaction(async (tx) => {
          const created = await tx.appUser.create({
            data: {
              email: input.email,
              name: input.name,
              passwordHash,
              role: 'USER',
              status: 'PENDING_VERIFICATION', // the database sets `active` to false
            },
            select: { id: true },
          });
          await recordAudit(tx, log, {
            type: 'USER_REGISTERED',
            actorId: created.id, // the person registering is the actor; no email in the trail (docs/data-classification.md)
            payload: { userId: created.id },
          });
          return created;
        });
        dispatch({ kind: 'mail', mail: 'verify', userId: user.id });
      } catch (e) {
        if (!isUnique(e)) throw e; // already registered: the caller must not be able to tell
      }
    },

    /** Spends the token from the email: PENDING_VERIFICATION to PENDING_APPROVAL, once, before it expires. */
    async verifyEmail(log: Logger, token: string): Promise<void> {
      const hash = hashToken(token);
      const found = await db.appUser.findUnique({
        where: { verifyTokenHash: hash },
        select: { id: true },
      });
      if (!found) throw invalidToken();
      await db.$transaction(async (tx) => {
        // One statement decides: of two requests with the same link, one changes a row and the other changes none.
        const claimed = await tx.appUser.updateMany({
          where: {
            id: found.id,
            verifyTokenHash: hash,
            verifyTokenExpiresAt: { gt: new Date() },
            status: 'PENDING_VERIFICATION',
            deletedAt: null,
          },
          data: {
            status: 'PENDING_APPROVAL',
            emailVerifiedAt: new Date(),
            verifyTokenHash: null,
            verifyTokenExpiresAt: null,
          },
        });
        if (claimed.count !== 1) throw invalidToken();
        await recordAudit(tx, log, {
          type: 'USER_EMAIL_VERIFIED',
          actorId: found.id,
          payload: { userId: found.id },
        });
      });
      dispatch({ kind: 'mail', mail: 'admin-new-user', userId: found.id });
    },

    /** A fresh verification mail for an unverified account. Says nothing about whether the email is known. */
    async resend(email: string): Promise<void> {
      const user = await db.appUser.findFirst({
        where: { email, status: 'PENDING_VERIFICATION', deletedAt: null },
        select: { id: true },
      });
      if (user) dispatch({ kind: 'mail', mail: 'verify', userId: user.id });
    },
  };
}
