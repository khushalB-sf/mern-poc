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

## Not authorization, so not in the policy

The user module keeps two **data invariants** about the *target* of an admin action: the last active admin cannot be removed, and you cannot change your own role. They are about what the data must look like afterwards, not about what the caller may see.
