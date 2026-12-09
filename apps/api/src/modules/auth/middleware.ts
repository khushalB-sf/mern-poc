import type { RequestHandler } from 'express';
import type { Db } from '../../db/prisma.js';
import type { Config } from '../../config/env.js';
import { unauthorized } from '../../http/errors.js';
import { enforce, keyMayCall } from '../../policy/index.js';
import { authenticateKey } from '../keys/keys.js';
import { ACCESS_COOKIE } from './cookies.js';
import { verifyAccess } from './tokens.js';

/**
 * Authenticates from the httpOnly access cookie, then loads the user by primary key.
 * Role and `active` come from the database, not the token, so changes apply immediately.
 */
export function requireAuth(db: Db, config: Config): RequestHandler {
  return async (req, _res, next) => {
    // A request that carries an Authorization header is an API-key request and nothing else: a cookie sent along is
    // ignored, so "which of the two did we authenticate with" never depends on header order.
    if (req.headers.authorization !== undefined) {
      const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization)?.[1];
      const found = bearer ? await authenticateKey(db, bearer) : null;
      if (!found) throw unauthorized();
      // Default-deny: a key reaches only the endpoints listed for keys in src/policy, and only with the right scope.
      enforce(keyMayCall(found.key.scopes, req.method, req.originalUrl.split('?')[0]!));
      req.user = found.user;
      req.apiKey = found.key;
      return next();
    }
    const token: unknown = req.cookies?.[ACCESS_COOKIE];
    const claims = typeof token === 'string' ? verifyAccess(config.JWT_ACCESS_SECRET, token) : null;
    if (!claims) throw unauthorized();

    // One round trip: the user, and whether the session this token belongs to is still alive. Logging out,
    // a replayed refresh token, a deactivation or a deletion revoke the session, which ends the access
    // token at once instead of when it expires.
    const user = await db.appUser.findUnique({
      where: { id: claims.userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        active: true,
        deletedAt: true,
        refreshTokens: {
          where: { familyId: claims.sid, revokedAt: null, expiresAt: { gt: new Date() } },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!user || !user.active || user.deletedAt || user.refreshTokens.length === 0)
      throw unauthorized();

    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    };
    next();
  };
}
