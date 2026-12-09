# T-54 follow-up · An admin switches a user off while they are typing

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**Branch:** `fix/session-ended-disabled-user` (cut from `dev`).

## The question

A signed-in author opens *Add question* and starts typing. Before they press **Submit**, an admin disables (or deletes) their account. What happens?

## What the system did already (read from the code, then proved with a test)

- Every request goes through `requireAuth` (`apps/api/src/modules/auth/middleware.ts`). It does **not** trust the token alone: it reloads the user and requires a live session (a refresh-token family).
- Disabling or deleting a user revokes all of their sessions in the same transaction (`signOutEverywhere`, `admin/users.ts`). So the 15-minute access token stops working on the **next request**, not 15 minutes later.
- So `POST /questions` returns **401** and writes **nothing**. The new test `apps/api/test/session.ended.test.ts` pins both the disabled and the deleted case.
- One narrow window is accepted and already documented (`concurrency.users.test.ts`): if the disable lands *after* `requireAuth` read the user but *before* the insert commits, the question is created.

## Two gaps, and the fix for each

**1. The person saw only "Authentication required".** Nothing told them why, and nothing said their text was still there. `QuestionFormPage.tsx` now maps the status codes 401 / 403 / 429 through one small table (`STATUS_MESSAGE`). The 401 message names both causes (expired or disabled) and says the text is still on screen. The form stays mounted, so react-hook-form keeps the typed values: a global "log out on any 401" handler would have thrown the draft away, so we did not add one.

**2. `deletedAt` was never checked, only `active`.** Soft-delete was safe only because `deleteUser` also sets `active = false`. A row with `deletedAt` set and `active` still true (a raw SQL edit, a future code path that forgets) passed `requireAuth` and could refresh its session. Both `requireAuth` and `refresh` now check `deletedAt` too. Why both: the access path and the refresh path are two doors to the same room.

## How we know the tests test something

Each production change was reverted on its own and the matching test went red:

| Reverted | Test that failed |
|---|---|
| `deletedAt` check in `requireAuth` | `/auth/me is 401` (got 200 before the fix, which is the proof the gap was real) |
| `deletedAt` check in `refresh` | `a refresh is refused and the session family is revoked` |
| the 401 line in `STATUS_MESSAGE` | `an admin disabled the account before Submit: says why, and the typed text is still there` |

The disabled and deleted API tests were green before any change: they document behaviour that already worked, and guard it against a future regression.

## Gotchas

- Tests run against `qb_test`, never the dev database (`globalSetup.ts`).
- The API cannot tell "expired" from "disabled" on an authenticated request, because revoking the session removes the evidence. That is why the message names both instead of guessing.
