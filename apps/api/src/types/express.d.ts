import type { Role } from '../generated/prisma/enums.js';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      /** Set when the request was authenticated with an API key instead of a session cookie. */
      apiKey?: { id: string; scopes: string[] };
    }
  }
}
