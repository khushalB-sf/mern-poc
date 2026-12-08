# Permissions: who may do what

> **Generated** from `apps/api/src/policy/index.ts` by `apps/api/test/policy.describe.ts` (run the API tests with `UPDATE_MATRIX=1` to rewrite it).
> A test fails if this page is out of date, so a change to a rule is always a visible change to this file in the pull request.
> The rules are frozen against what the API did before they were centralised in `apps/api/test/policy.matrix.expected.ts`.

Order of every check: **visible? (no: 404) → role or owner (no: 403) → state (no: 409)**. An invisible question is answered exactly like a missing one.

## What each role may read

| Role | Departments | Statuses |
|---|---|---|
| USER | only those they are granted (and questions with no department) | approved only |
| AUTHOR | only those they are granted (and questions with no department) | approved, plus their own at any status |
| REVIEWER | only those they are granted (and questions with no department) | every status |
| ADMIN | all | every status |

A soft-deleted question, or one in a soft-deleted department, is invisible to **everyone**, admins included.

## Gates that need no row (decided before the handler runs)

| Gate | Roles |
|---|---|
| `question.create` | AUTHOR, ADMIN |
| `admin` | ADMIN |

## Actions on a question you can already see

`own` = the question is yours; `other` = someone else wrote it.

### edit

| Role | own pending | own approved | own rejected | other pending | other approved | other rejected |
|---|---|---|---|---|---|---|
| USER | 403 | 403 | 403 | 403 | 403 | 403 |
| AUTHOR | allow | allow | allow | 403 | 403 | 403 |
| REVIEWER | 403 | 403 | 403 | 403 | 403 | 403 |
| ADMIN | allow | allow | allow | allow | allow | allow |

### review

| Role | own pending | own approved | own rejected | other pending | other approved | other rejected |
|---|---|---|---|---|---|---|
| USER | 403 | 403 | 403 | 403 | 403 | 403 |
| AUTHOR | 403 | 403 | 403 | 403 | 403 | 403 |
| REVIEWER | 403 | 403 | 403 | allow | 409 NOT_PENDING | 409 NOT_PENDING |
| ADMIN | allow | allow | allow | allow | allow | allow |

### delete

| Role | own pending | own approved | own rejected | other pending | other approved | other rejected |
|---|---|---|---|---|---|---|
| USER | allow | 403 | allow | 403 | 403 | 403 |
| AUTHOR | allow | 403 | allow | 403 | 403 | 403 |
| REVIEWER | allow | 403 | allow | 403 | 403 | 403 |
| ADMIN | allow | allow | allow | allow | allow | allow |

## Side effects of a decision

| Role | A new question starts as | After they edit, the question goes back to review | "To review" counter |
|---|---|---|---|
| USER | pending | yes | nothing |
| AUTHOR | pending | yes | nothing |
| REVIEWER | pending | yes | pending questions written by others |
| ADMIN | approved (needs no review) | no | every pending question |

## Every route and who may reach it

Declared in `apps/api/src/policy/routes.ts`. A test fails when a route is missing here, and the sweeps in `policy.sweep.test.ts` run over these classes.

| Route | Access |
|---|---|
| `GET /api/health` | public |
| `GET /api/health/live` | public |
| `GET /api/health/ready` | public |
| `GET /api/metrics` | public |
| `GET /api/openapi.json` | public |
| `GET /api/docs` | public |
| `GET /api/docs/init.js` | public |
| `POST /api/auth/login` | public |
| `POST /api/auth/refresh` | public |
| `POST /api/auth/logout` | public |
| `POST /api/auth/register` | public |
| `POST /api/auth/verify-email` | public |
| `POST /api/auth/resend-verification` | public |
| `GET /api/auth/me` | session |
| `GET /api/tags` | session |
| `GET /api/departments` | department-list |
| `GET /api/questions` | department-list |
| `GET /api/questions/summary` | department-list |
| `GET /api/notifications` | session |
| `POST /api/notifications/read` | session |
| `GET /api/questions/:id` | department-item |
| `GET /api/questions/:id/history` | department-item |
| `POST /api/questions` | department-create |
| `PATCH /api/questions/:id` | department-item |
| `DELETE /api/questions/:id` | department-item |
| `POST /api/questions/:id/review` | department-item |
| `GET /api/keys` | session |
| `POST /api/keys` | session |
| `DELETE /api/keys/:id` | owner |
| `GET /api/admin/users` | admin |
| `POST /api/admin/users` | admin |
| `PATCH /api/admin/users/:id` | admin |
| `DELETE /api/admin/users/:id` | admin |
| `POST /api/admin/users/:id/restore` | admin |
| `POST /api/admin/users/:id/approve` | admin |
| `POST /api/admin/users/:id/reject` | admin |
| `PUT /api/admin/users/:id/departments` | admin |
| `GET /api/admin/departments` | admin |
| `POST /api/admin/departments` | admin |
| `PATCH /api/admin/departments/:id` | admin |
| `DELETE /api/admin/departments/:id` | admin |
| `GET /api/admin/departments/:id/impact` | admin |
| `POST /api/admin/departments/:id/restore` | admin |
| `GET /api/admin/deleted-questions` | admin |
| `GET /api/admin/tag-categories` | admin |
| `POST /api/admin/tag-categories/:slug/tags` | admin |
| `PATCH /api/admin/tags/:id` | admin |
| `POST /api/admin/tags/:id/archive` | admin |
| `POST /api/admin/tags/:id/restore` | admin |
| `GET /api/admin/audit` | admin |
| `GET /api/admin/audit/export` | admin |
| `POST /api/admin/questions/:id/restore` | admin |
| `GET /api/admin/departments/:id/technologies` | admin |
| `POST /api/admin/departments/:id/technologies` | admin |
| `DELETE /api/admin/departments/:id/technologies/:id` | admin |
| `POST /api/admin/departments/:id/technologies/:id/restore` | admin |
| `PATCH /api/admin/technologies/:id` | admin |
| `GET /api/admin/technologies/other` | admin |
| `POST /api/admin/technologies/:id/archive` | admin |
| `POST /api/admin/technologies/:id/restore` | admin |

## API keys (read-only, default-deny)

A key carries scopes (`questions:read`, `catalogue:read`) and reaches **only** the endpoints below. Everything else, every write, `/auth/*`, `/admin/*` and the key routes themselves, answers 403 to a key. On top of that a key never exceeds its owner *right now*: their role, departments and active flag are read on every call.

| Endpoint | Scope needed |
|---|---|
| `GET /api/questions` | `questions:read` |
| `GET /api/questions/:id` | `questions:read` |
| `GET /api/questions/:id/history` | `questions:read` |
| `GET /api/departments` | `catalogue:read` |
| `GET /api/tags` | `catalogue:read` |

## Not authorization, so not in the policy

The user module keeps two **data invariants** about the *target* of an admin action: the last active admin cannot be removed, and you cannot change your own role. They are about what the data must look like afterwards, not about what the caller may see.
