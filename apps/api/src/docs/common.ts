import { z } from 'zod';

// Request bodies come straight from the Zod schemas the API validates with, so they cannot drift.
export const bodySchema = (schema: z.ZodType) => {
  const out = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
  delete out.$schema;
  return out;
};

export const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
export const json = (schema: object) => ({ 'application/json': { schema } });
export const errorResponse = (description: string, code: string, message: string) => ({
  description,
  content: {
    'application/json': { schema: ref('Error'), example: { error: { code, message } } },
  },
});

export const R = {
  400: errorResponse(
    'Validation failed (before any business logic runs)',
    'VALIDATION_ERROR',
    'Invalid request',
  ),
  401: errorResponse('No valid access cookie', 'UNAUTHENTICATED', 'Authentication required'),
  403: errorResponse(
    'Authenticated, but your role may not do this',
    'FORBIDDEN',
    'You are not allowed to do this',
  ),
  '404Question': errorResponse(
    'Question does not exist OR you are not permitted to see it. The two cases are deliberately identical (same status, headers and body).',
    'NOT_FOUND',
    'Question not found',
  ),
  429: errorResponse('Rate limited', 'RATE_LIMITED', 'Too many requests, slow down'),
};

export const idempotencyKeyParam = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  description:
    'One random token (8 to 128 characters: letters, digits, `_`, `-`) per intended action, sent unchanged on every attempt of it. A retry of a request that already succeeded does not do the work again: it is answered with the question as you may see it now (header `Idempotent-Replayed: true`), and is refused like any request if you may no longer see it (404) or, for a review, review it. The same key with a different request is a **422**; a malformed key is a **400**. A refused request (4xx) does not use the key up. Keys are per user and expire after 24 hours.',
  schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
};
export const keyReused = errorResponse(
  'The `Idempotency-Key` was already used for a different request',
  'IDEMPOTENCY_KEY_REUSED',
  'This Idempotency-Key was already used for a different request. Use a new key for a new action.',
);

export const idParam = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};
export const tagIdParam = {
  name: 'tagId',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};
export const secured = [{ cookieAuth: [] }];
/** Endpoints an API key may also call (src/policy KEY_ROUTES). */
export const securedOrKey = [{ cookieAuth: [] }, { bearerKey: [] }];
