import { R, errorResponse, idParam, json, ref, secured } from './common.js';

export const keyPaths = {
  '/keys': {
    get: {
      tags: ['API keys'],
      summary: 'Your keys (including revoked and expired ones), newest first',
      description: 'Never includes a token. A key cannot call this: sign in with your session.',
      security: secured,
      responses: {
        200: {
          description: 'Your keys',
          content: json({
            type: 'object',
            properties: { items: { type: 'array', items: ref('ApiKey') } },
          }),
        },
        401: R[401],
        403: R[403],
        429: R[429],
      },
    },
    post: {
      tags: ['API keys'],
      summary: 'Make a read-only API key',
      description:
        'The token is in this response and nowhere else: copy it now. Keys expire (default 90 days, at most 365) and you may hold ten active ones. What a key may do is its scopes AND what you may do at the moment of each call: demote or deactivate yourself, or lose a department, and the key shrinks with you.',
      security: secured,
      requestBody: { required: true, content: json(ref('CreateApiKeyBody')) },
      responses: {
        201: { description: 'Created', content: json(ref('CreatedApiKey')) },
        400: R[400],
        401: R[401],
        403: R[403],
        409: errorResponse(
          'Too many active keys',
          'TOO_MANY_KEYS',
          'You already have 10 active keys',
        ),
        429: R[429],
      },
    },
  },
  '/keys/{id}': {
    delete: {
      tags: ['API keys'],
      summary: 'Revoke a key',
      description:
        "Your own, or any key if you are an ADMIN. Someone else's key id answers 404, like one that does not exist. Revoking twice is fine (and audited once).",
      security: secured,
      parameters: [idParam],
      responses: {
        204: { description: 'Revoked' },
        401: R[401],
        403: R[403],
        404: errorResponse('No such key', 'NOT_FOUND', 'API key not found'),
        429: R[429],
      },
    },
  },
};
