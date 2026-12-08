import {
  createDepartmentSchema,
  createUserSchema,
  rejectSchema,
  technologyBody,
  updateDepartmentSchema,
  updateUserSchema,
  userDepartmentsSchema,
} from '../modules/admin/routes.js';
import { loginSchema } from '../modules/auth/routes.js';
import { registerSchema, resendSchema, verifyEmailSchema } from '../modules/registration/routes.js';
import { createKeySchema } from '../modules/keys/keys.js';
import { markReadSchema } from '../modules/notifications/routes.js';
import { createSchema, patchSchema, reviewSchema } from '../modules/questions/routes.js';
import { bodySchema, ref } from './common.js';

export const schemas = {
  Error: {
    type: 'object',
    required: ['error'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: { code: { type: 'string' }, message: { type: 'string' } },
        additionalProperties: true,
      },
    },
  },
  User: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      email: { type: 'string', format: 'email' },
      name: { type: 'string' },
      role: { enum: ['USER', 'AUTHOR', 'REVIEWER', 'ADMIN'] },
    },
  },
  AdminUser: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      email: { type: 'string', format: 'email' },
      name: { type: 'string' },
      role: { enum: ['USER', 'AUTHOR', 'REVIEWER', 'ADMIN'] },
      active: {
        type: 'boolean',
        description: 'Derived: true exactly when `status` is `ACTIVE`',
      },
      status: {
        enum: ['PENDING_VERIFICATION', 'PENDING_APPROVAL', 'ACTIVE', 'DISABLED', 'REJECTED'],
        description:
          'Where the account is: waiting for the email link, waiting for an admin, working, switched off by an admin, or turned down',
      },
      departments: { type: 'array', items: ref('NamedRef') },
    },
  },
  ManagedTechnology: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      value: { type: 'string', example: 'react' },
      label: { type: 'string', example: 'React' },
      archived: { type: 'boolean' },
      questionCount: { type: 'integer', description: 'Live questions tagged with it' },
      shared: { type: 'boolean', description: 'Another live department uses it too' },
    },
  },
  TechnologyGroups: {
    type: 'object',
    properties: {
      active: { type: 'array', items: ref('ManagedTechnology') },
      archived: { type: 'array', items: ref('ManagedTechnology') },
    },
  },
  Notification: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      type: { enum: ['QUESTION_APPROVED', 'QUESTION_REJECTED'] },
      questionId: { type: 'string', format: 'uuid' },
      at: { type: 'string', format: 'date-time' },
      readAt: { type: ['string', 'null'], format: 'date-time' },
      question: {
        description: 'Null once you can no longer see the question',
        oneOf: [
          { type: 'null' },
          {
            type: 'object',
            properties: { id: { type: 'string', format: 'uuid' }, text: { type: 'string' } },
          },
        ],
      },
    },
  },
  CreateApiKeyBody: bodySchema(createKeySchema),
  ApiKey: {
    type: 'object',
    description:
      'The token itself is never part of this: only its first characters (`prefix`), to tell keys apart.',
    properties: {
      id: { type: 'string', format: 'uuid' },
      name: { type: 'string' },
      prefix: { type: 'string', example: 'qbk_AbCd1E' },
      scopes: { type: 'array', items: { enum: ['questions:read', 'catalogue:read'] } },
      expiresAt: { type: ['string', 'null'], format: 'date-time' },
      revokedAt: { type: ['string', 'null'], format: 'date-time' },
      lastUsedAt: {
        type: ['string', 'null'],
        format: 'date-time',
        description: 'Updated at most once a minute',
      },
      createdAt: { type: 'string', format: 'date-time' },
    },
  },
  CreatedApiKey: {
    type: 'object',
    properties: {
      key: ref('ApiKey'),
      token: {
        type: 'string',
        description: 'Shown ONCE. Only a SHA-256 of it is stored, so it cannot be shown again.',
        example: 'qbk_…',
      },
    },
  },
  AuditEventItem: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      type: { type: 'string', example: 'QUESTION_DELETED' },
      at: { type: 'string', format: 'date-time' },
      actor: { oneOf: [{ type: 'null' }, ref('NamedRef')] },
      questionId: { type: ['string', 'null'], format: 'uuid' },
      payload: {
        type: 'object',
        description: 'Event details. Never contains passwords or tokens.',
        additionalProperties: true,
      },
    },
  },
  DeletedQuestion: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      text: { type: 'string' },
      status: { enum: ['PENDING', 'APPROVED', 'REJECTED'] },
      deletedAt: { type: 'string', format: 'date-time' },
      author: ref('NamedRef'),
      department: { oneOf: [{ type: 'null' }, ref('NamedRef')] },
      departmentDeleted: {
        type: 'boolean',
        description: 'Its department is deleted too: restore that first',
      },
    },
  },
  TagCategory: {
    type: 'object',
    properties: {
      slug: { type: 'string' },
      name: { type: 'string' },
      tags: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            value: { type: 'string' },
            label: { type: 'string' },
            archived: { type: 'boolean' },
            questionCount: { type: 'integer' },
          },
        },
      },
    },
  },
  NamedRef: {
    type: 'object',
    description: 'An id and a display name (a user or a department)',
    properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' } },
  },
  Department: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      name: { type: 'string' },
      description: { type: ['string', 'null'] },
      userCount: { type: 'integer', description: 'Users granted this department' },
    },
  },
  TagRef: {
    type: 'object',
    properties: {
      category: { type: 'string', example: 'technology' },
      value: { type: 'string', example: 'react' },
    },
  },
  Question: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      text: { type: 'string' },
      answerNotes: { type: 'string' },
      department: {
        oneOf: [
          { type: 'null' },
          {
            type: 'object',
            properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' } },
          },
        ],
      },
      tags: { type: 'array', items: ref('TagRef') },
      author: {
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' } },
      },
      status: { enum: ['PENDING', 'APPROVED', 'REJECTED'] },
      review: {
        description:
          'Latest reviewer decision; null while PENDING (cleared when the author edits again)',
        oneOf: [
          { type: 'null' },
          {
            type: 'object',
            properties: {
              note: { type: ['string', 'null'] },
              reviewer: ref('NamedRef'),
              at: { type: 'string', format: 'date-time' },
            },
          },
        ],
      },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },
  QuestionPage: {
    type: 'object',
    properties: {
      items: { type: 'array', items: ref('Question') },
      page: {
        type: 'object',
        properties: {
          limit: { type: 'integer' },
          offset: { type: 'integer', deprecated: true },
          total: {
            type: 'integer',
            description: 'Everything that matches the filters, not just this page.',
          },
          nextCursor: {
            type: ['string', 'null'],
            description:
              'Send this as `cursor` to get the next page; null when there is no next page. Opaque: do not build or edit it.',
          },
        },
      },
    },
  },
  HistoryItem: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      type: {
        enum: [
          'QUESTION_CREATED',
          'QUESTION_UPDATED',
          'DUPLICATE_OVERRIDDEN',
          'QUESTION_APPROVED',
          'QUESTION_REJECTED',
        ],
      },
      at: { type: 'string', format: 'date-time' },
      actor: {
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' } },
      },
      changes: {
        type: 'object',
        description: 'Only on QUESTION_UPDATED: { field: { from, to } }',
        additionalProperties: true,
      },
      note: {
        type: ['string', 'null'],
        description: 'Only on QUESTION_APPROVED / QUESTION_REJECTED',
      },
    },
  },
  DuplicateError: {
    type: 'object',
    properties: {
      error: {
        type: 'object',
        properties: {
          code: { const: 'DUPLICATE_SUSPECTED' },
          message: { type: 'string' },
          matches: {
            type: 'array',
            description:
              'Similar questions the caller can see (trigram similarity >= 0.6), best first, max 5',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                text: { type: 'string' },
                similarity: { type: 'number' },
              },
            },
          },
        },
      },
    },
  },
  LoginBody: bodySchema(loginSchema),
  RegisterBody: bodySchema(registerSchema),
  VerifyEmailBody: bodySchema(verifyEmailSchema),
  ResendVerificationBody: bodySchema(resendSchema),
  RejectUserBody: bodySchema(rejectSchema),
  CreateQuestionBody: bodySchema(createSchema),
  PatchQuestionBody: bodySchema(patchSchema),
  ReviewBody: bodySchema(reviewSchema),
  CreateUserBody: bodySchema(createUserSchema),
  UpdateUserBody: bodySchema(updateUserSchema),
  UserDepartmentsBody: bodySchema(userDepartmentsSchema),
  CreateDepartmentBody: bodySchema(createDepartmentSchema),
  UpdateDepartmentBody: bodySchema(updateDepartmentSchema),
  TechnologyBody: bodySchema(technologyBody),
  MarkReadBody: bodySchema(markReadSchema),
};
