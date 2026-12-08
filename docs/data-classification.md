# Data classification and retention

Where personal data is kept, why, for how long, and how it is removed. Written in T-43 (`docs/201/T-43-security-architecture.md` has the reasoning). **A test fails if a column in `apps/api/prisma/schema.prisma` is missing from the table below, or a row names a column that no longer exists** (`apps/api/test/data.classification.test.ts`): whoever adds a column must decide its class here in the same pull request.

## The classes

| Class | Means | Examples |
|---|---|---|
| **identifier** | Names a person on its own | email, name |
| **credential** | A secret that proves who someone is. Not "personal" in itself, but it must never leak and must be unusable once the person is gone | password hash, token hashes |
| **linked** | A key or a timestamp that points at a person or records what they did. Personal data only together with an identifier | `author_id`, `actor_id`, `last_used_at` |
| **content** | Free text a person typed. Usually about the work, but a person can put anything in it, so it can hold personal data | question text, review note |
| **none** | Structure and configuration. Nothing about a person | department names, tag labels, enums |

## Retention at a glance

| Data | Kept | Then |
|---|---|---|
| Account of a **soft-deleted user** | 30 days: the window in which an admin can restore it | **Anonymised in place** by `anonymiseDeletedUsers` (`apps/api/src/modules/admin/users.ts`, run by `apps/api/src/maintenance.ts` every six hours): email becomes `deleted-<id>@anonymised.invalid`, name becomes `Deleted user`, the password hash becomes a value nothing verifies. The row stays: questions and audit events point at it with `ON DELETE RESTRICT`. A restore after the window is refused (`409 RESTORE_WINDOW_PASSED`), whether or not the job has run yet |
| Refresh tokens | 7 days after expiry, 30 days after use or revoke | Deleted (`purgeExpiredTokens`) |
| Idempotency keys | 24 hours | Deleted (`purgeExpiredKeys`) |
| **Audit events** | For the life of the system: append-only by design | Never edited. **New** events carry ids, not emails or names (below). **Rows written before T-43 may contain emails**, and nothing removes them: see "Open decisions" |
| Questions, notes, review notes | For the life of the bank | Soft delete hides them from everyone; no purge exists. See "Open decisions" |
| Logs and traces | **Not controlled by this repository** | Set by the platform that stores them. Recommended: 30 days for the access log, the default for Application Insights. Not enforced here |
| Backups (`scripts/backup.sh`) | Until someone deletes the file | A backup holds everything above, including what the jobs removed after it was taken. Not encrypted, no retention: see `docs/06-security-review.md` B3 |

## Every column in the database

One row per group of columns that share a class. The test reads the backticked table.column names in this section only.

| Columns | Class | Purpose | Kept | Erased by |
|---|---|---|---|---|
| `app_user.email` | identifier | Sign-in, admin lists | Life of the account; 30 days after deletion | Anonymisation (becomes `deleted-<id>@anonymised.invalid`) |
| `app_user.name` | identifier | Shown as author, reviewer and actor | Same | Anonymisation (becomes `Deleted user`) |
| `app_user.password_hash` | credential | Verify a sign-in (Argon2id) | Life of the account | Anonymisation (replaced by an unusable value) |
| `app_user.id`, `app_user.role`, `app_user.active`, `app_user.deleted_at` | linked | Identity key, what the person may do, whether they may sign in | Life of the row (the row is never hard-deleted) | Not erased: they are what the anonymised row keeps |
| `app_user.status`, `app_user.email_verified_at` | linked | Where a registration stands (waiting for the email link, for an admin, active, disabled, rejected) and when the address was confirmed | Life of the row | Not erased: they are what the anonymised row keeps. A registration that never confirms its email is not purged yet (name and email stay until an admin deletes it) |
| `app_user.verify_token_hash`, `app_user.verify_token_expires_at` | credential | Spend the one-time link in the confirmation email (SHA-256 of the token; the token itself is only in the email) | Until used (then cleared), or until a new link replaces it | Cleared on use; an unused one is a hash of a token that stopped working after 24 hours |
| `department_grant.user_id`, `department_grant.department_id` | linked | Which departments the person may see | With the user | Not erased (no personal content) |
| `question.text`, `question.answer_notes`, `question.review_note` | content | The question bank | Life of the question | Soft delete only. Authors are shown by name, so an anonymised author shows as `Deleted user` |
| `question.author_id`, `question.reviewed_by_id`, `question.reviewed_at`, `question.created_at`, `question.updated_at` | linked | Who wrote and reviewed it, and when | Life of the question | Not erased: the id outlives the person, the name does not |
| `question.id`, `question.department_id`, `question.status`, `question.deleted_at` | none | Structure and state | Life of the question | n/a |
| `audit_event.actor_id`, `audit_event.at`, `audit_event.question_id`, `audit_event.type` | linked | Who did what, when | Life of the system | Never edited (trigger). The actor's name is read live from `app_user`, so anonymising the user anonymises the actor column |
| `audit_event.payload` | content | The details of the event | Life of the system | Never edited. **New rows: ids, question and department text, tag and key labels; no person's email or name.** Old rows: see "Open decisions" |
| `audit_event.id` | none | Row key | Life of the row | n/a |
| `refresh_token.token_hash` | credential | Rotating sessions (SHA-256 of the token) | 7 days after expiry, 30 after use or revoke | `purgeExpiredTokens`; revoked at once on sign-out, deactivation, delete, password reset |
| `refresh_token.user_id`, `refresh_token.family_id`, `refresh_token.expires_at`, `refresh_token.used_at`, `refresh_token.revoked_at` | linked | Which sessions a person has had | Same | `purgeExpiredTokens` |
| `refresh_token.id` | none | The token's own id (the JWT `jti`) | Same | `purgeExpiredTokens` |
| `notification.user_id`, `notification.question_id`, `notification.created_at`, `notification.read_at` | linked | "Your question was approved" | Life of the user | Not purged (ids only; the text is looked up through the visibility rule when read) |
| `notification.id`, `notification.type` | none | Row key, outcome | Life of the row | n/a |
| `api_key.name` | content | A label the owner typed | Life of the key row | Not erased (revoked keys stay, for the audit trail) |
| `api_key.key_hash` | credential | Verify a key (SHA-256 of 256 random bits) | Same | Not erased; a revoked key's hash verifies nothing |
| `api_key.user_id`, `api_key.prefix`, `api_key.created_at`, `api_key.expires_at`, `api_key.revoked_at`, `api_key.last_used_at` | linked | Whose key, which key, when it was used | Same | Revoked when the owner is deactivated or deleted |
| `api_key.id`, `api_key.scopes` | none | Row key, what the key may read | Life of the row | n/a |
| `job_run.name`, `job_run.last_started_at`, `job_run.last_success_at`, `job_run.last_failure_at`, `job_run.last_duration_ms`, `job_run.last_changed` | none | When each background job last ran and how many rows it changed (T-45) | Life of the row (one row per job) | n/a |
| `job_run.last_error` | none | The error message of our own code, cut to 500 characters. It is a message, never a row's content | Until the next success | n/a |
| `idempotency_key.user_id`, `idempotency_key.key`, `idempotency_key.request_hash`, `idempotency_key.response`, `idempotency_key.created_at` | linked | A retry is answered, not repeated. `key` is a random client token, `request_hash` a SHA-256 of the request, `response` holds only an id | 24 hours | `purgeExpiredKeys` |
| `idempotency_key.expires_at` | none | When the row stops counting | 24 hours | `purgeExpiredKeys` |
| `department.name`, `department.description`, `department.id`, `department.deleted_at` | none | Business structure | Life of the department | n/a |
| `tag_category.id`, `tag_category.slug`, `tag_category.name` | none | Business structure | Life of the row | n/a |
| `tag.id`, `tag.category_id`, `tag.value`, `tag.label`, `tag.archived_at`, `tag.archived_by_department_id` | none | Business structure | Life of the row | n/a |
| `department_tag.department_id`, `department_tag.tag_id` | none | Business structure | Life of the row | n/a |
| `question_tag.question_id`, `question_tag.tag_id` | none | Business structure | Life of the row | n/a |

## What the audit payload holds, event by event

The audit trail cannot forget, so what goes into it is decided at write time.

| Event | Payload (new rows) | Why |
|---|---|---|
| `USER_CREATED`, `USER_DELETED`, `USER_RESTORED` | `userId`, `role` (and `clientIds` on create) | The id finds the person; the *user row* holds the email and can be anonymised. An email in the trail could never be removed |
| `USER_UPDATED` | `userId`, `changes`: for `active` the old and new value; for `email` and `name` only `"changed"`; `passwordReset` | Which fields changed is enough to investigate. The values are personal data |
| `QUESTION_CREATED`, `QUESTION_DELETED`, `QUESTION_RESTORED`, `DUPLICATE_REJECTED` | question text, tags, matches | Content of the bank. A person could type personal data into a question; that is why `content` is a class |
| `QUESTION_UPDATED` | `changes` of text and notes, old and new | Same |
| `QUESTION_APPROVED`, `QUESTION_REJECTED` | the reviewer's note | Same |
| `API_KEY_CREATED`, `API_KEY_REVOKED` | key id, prefix, scopes, the label the owner typed | The label is `content` |
| department, tag events | ids and names | `none` |

## Outside the database

| Where | What personal data | Kept | Note |
|---|---|---|---|
| Access log (stdout, one line per request) | Client IP (`remoteAddress`, `x-forwarded-for`), `user-agent`, the request URL **with its query string** (a search term, so anything a person typed into the search box, an email included) | Set by the log platform, not here | Verified on a real line in T-43. T-39 decided to keep the query in the log (`apps/api/test/logging.test.ts` pins it): redacting it would cost search debugging. The token, cookie and `Authorization` header are redacted. **Owner decision:** keep, or redact `q` |
| Audit log line (stdout) | `actorId`, `questionId`, type, time | Same | Ids only |
| Traces (Application Insights, off by default) | None: the query string is scrubbed and spans carry numbers and booleans only (`apps/api/test/telemetry.exporter.test.ts` sends canaries through the real export path) | Set in Azure | |
| Redis (optional) | The sign-in limiter's key contains the email address | One minute | `apps/api/src/modules/auth/routes.ts` builds `ip|email` |
| Admin CSV export (`/api/admin/audit/export`) | Actor name and id, payload | A file on the admin's computer | Outside this repository's control once downloaded |
| Cookies | Session and refresh tokens, `httpOnly`, `SameSite=Strict` | Session | Not readable by scripts on the page |
| Browser `sessionStorage` | A hash of the request that makes the idempotency key; never the draft text (T-42) | Until the tab closes | |
| Backups | Everything in the tables above | Until the file is deleted | See "Retention at a glance" |

## Open decisions (for the project owner)

1. **Audit rows written before T-43 may contain emails** (`USER_CREATED`, `USER_DELETED`, `USER_RESTORED`) and old and new names and emails (`USER_UPDATED`). Removing them means a migration that switches the append-only trigger off and back on, which breaks the one property the audit trail exists for and cannot be undone. Not done. If a real erasure request arrives for such a person, this is the decision to make then.
2. **The access log records search text and IP addresses.** Kept on purpose in T-39. If the project ever holds real people's data, redact the query in `apps/api/src/http/app.ts` and set a log retention on the platform.
3. **No question is ever hard-deleted.** Soft delete hides it from everyone, including admins, but the text stays in the table and in `audit_event.payload`. Correct for a bank whose content is not about people; wrong if someone puts personal data in a question. The upgrade path, if it is ever needed, is encrypting payloads per user and discarding the key (crypto-shredding).
4. **Anonymisation is logged, not audited.** The job has no acting user, and `audit_event.actor_id` is required, so the count appears in the application log (`anonymised N deleted users`) and not in the trail.
5. **Backups are not encrypted and have no retention.** `docs/06-security-review.md` B3.
