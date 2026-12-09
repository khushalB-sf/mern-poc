import { randomUUID } from 'node:crypto';
import type { Config } from '../../config/env.js';
import type { Db } from '../../db/prisma.js';
import { AppError, unauthorized } from '../../http/errors.js';
import { equaliseTiming, verifyPassword } from './password.js';
import {
  REFRESH_TTL_SECONDS,
  hashToken,
  signAccess,
  signRefresh,
  verifyRefresh,
} from './tokens.js';

const publicUser = (u: { id: string; email: string; name: string; role: string }) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
});

const NOT_ACTIVE: Record<string, [code: string, message: string]> = {
  PENDING_VERIFICATION: [
    'EMAIL_NOT_VERIFIED',
    'Confirm your email address first: use the link we sent you',
  ],
  PENDING_APPROVAL: [
    'PENDING_APPROVAL',
    'Your registration is waiting for an administrator to approve it',
  ],
  REJECTED: ['REGISTRATION_REJECTED', 'Your registration was not approved'],
  DISABLED: ['ACCOUNT_DISABLED', 'This account is disabled. Ask an administrator'],
};
const notActive = (status: string) => {
  const [code, message] = NOT_ACTIVE[status] ?? NOT_ACTIVE.DISABLED!;
  return new AppError(403, code, message);
};

export function createAuthService(db: Db, config: Config) {
  async function issue(userId: string, familyId: string) {
    const jti = randomUUID();
    const refresh = signRefresh(config.JWT_REFRESH_SECRET, { userId, jti, familyId });
    await db.refreshToken.create({
      data: {
        id: jti,
        userId,
        familyId,
        tokenHash: hashToken(refresh),
        expiresAt: new Date(Date.now() + REFRESH_TTL_SECONDS * 1000),
      },
    });
    return { access: signAccess(config.JWT_ACCESS_SECRET, userId, familyId), refresh };
  }

  const revokeFamily = (familyId: string) =>
    db.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

  return {
    async login(email: string, password: string) {
      const user = await db.appUser.findUnique({ where: { email } });
      // Same error and same work for unknown email, wrong password and disabled account.
      if (!user) {
        await equaliseTiming(password);
        throw unauthorized('Invalid email or password');
      }
      const ok = await verifyPassword(user.passwordHash, password);
      if (!ok || user.deletedAt) throw unauthorized('Invalid email or password');
      // Only someone who proved they know the password is told why they cannot sign in (T-54): a stranger learns nothing about an address.
      if (!user.active) throw notActive(user.status);
      return { user: publicUser(user), ...(await issue(user.id, randomUUID())) };
    },

    /** Rotating refresh: each token works once; replaying a used token revokes the whole family. */
    async refresh(token: string | undefined) {
      const claims = token ? verifyRefresh(config.JWT_REFRESH_SECRET, token) : null;
      if (!token || !claims) throw unauthorized();

      const row = await db.refreshToken.findUnique({ where: { id: claims.jti } });
      if (!row || row.tokenHash !== hashToken(token)) throw unauthorized();

      // Atomic claim: only one concurrent caller can flip usedAt from null.
      const claimed = await db.refreshToken.updateMany({
        where: { id: row.id, usedAt: null, revokedAt: null },
        data: { usedAt: new Date() },
      });
      if (claimed.count === 0) {
        await revokeFamily(row.familyId); // reuse of a spent/revoked token: assume theft
        throw unauthorized();
      }

      const user = await db.appUser.findUnique({ where: { id: row.userId } });
      if (!user || !user.active || user.deletedAt) {
        await revokeFamily(row.familyId);
        throw unauthorized();
      }
      return issue(user.id, row.familyId);
    },

    async logout(token: string | undefined) {
      const claims = token ? verifyRefresh(config.JWT_REFRESH_SECRET, token) : null;
      if (claims) await revokeFamily(claims.familyId);
    },
  };
}
