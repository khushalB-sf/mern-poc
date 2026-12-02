import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { Config } from '../../config/env.js';
import type { Db } from '../../db/prisma.js';
import { validateBody, validateParams } from '../../http/validate.js';
import { requireAuth } from '../auth/middleware.js';
import { createKey, createKeySchema, listKeys, revokeKey } from './keys.js';

const idParams = z.object({ id: z.uuid() });

export function keyRoutes(db: Db, config: Config, limit: RequestHandler) {
  const router = Router();
  // A key cannot call these (default-deny in requireAuth), so a leaked key cannot mint or list keys.
  router.use(requireAuth(db, config), limit);

  router.get('/', async (req, res) => {
    res.json({ items: await listKeys(db, req.user!) });
  });

  router.post('/', validateBody(createKeySchema), async (req, res) => {
    res.status(201).json(await createKey(db, req.log, req.user!, req.body));
  });

  router.delete('/:id', validateParams(idParams), async (req, res) => {
    const { id } = res.locals.params as z.infer<typeof idParams>;
    await revokeKey(db, req.log, req.user!, id);
    res.status(204).end();
  });

  return router;
}
