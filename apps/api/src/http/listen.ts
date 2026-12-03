import http from 'node:http';
import type { Express } from 'express';
import { applyServerLimits, SERVER_LIMITS, type ServerLimits } from '../limits.js';

/**
 * `app.listen` plus the explicit client time limits (src/limits.ts). One place, so a test can look at the server that is really
 * started. Not `app.listen`: that creates the server without the option that makes Node enforce the limits on time.
 */
export function listen(
  app: Express,
  port: number,
  onListening?: () => void,
  limits: ServerLimits = SERVER_LIMITS,
): http.Server {
  const server = http.createServer({ connectionsCheckingInterval: limits.checkIntervalMs }, app);
  applyServerLimits(server, limits);
  return server.listen(port, onListening);
}
