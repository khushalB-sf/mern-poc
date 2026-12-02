# T-32 · Expand-and-contract drill: finish the client → department API rename

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 modules practised:** 1.7 *Migrations* (expand-and-contract, reversible vs forward-only), 1.3 *API design* (changing a public contract without breaking callers), plus 2.11 CI (a migration check).
**Branch:** `feat/T-32-expand-contract-department` (cut from `dev`). **One commit per Zoho subtask**, in this order: decisions → Phase 1 → Phase 2 → Phase 3 (deprecate, then remove) → runbook → CI check.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions below were written *before* the code they explain, so you can see the reasoning and not only the result. The sections after them (how it was built, results, gotchas) were filled in as the work finished.

## The problem in plain words

Early in the project a *department* was called a *client*. The database was renamed long ago (migration `20261126090000_rename_client_to_department`), but the **public API still says client**: `GET /clients`, `PUT /admin/users/:id/clients`, the `clientId` filter, the `client` field on every question, `clients` on every admin user. So the code says one thing in the database and another at the edge, and every new developer has to learn that "client" means "department".

We want the API to say *department*. The catch: **an API is a promise to every caller you cannot see.** If we simply rename, then:

- a browser tab that loaded the old web bundle yesterday keeps calling `/clients` and breaks;
- during a deploy there are minutes when the old web is talking to the new API (or the other way round);
- anyone with a bookmark containing `?clientId=…` lands on a broken list.

The technique for changing a contract without breaking anyone is **expand and contract** (also called *parallel change*): never rename in one step. Do three things in order, and make **every step deployable on its own**:

1. **Expand**: add the new names *next to* the old ones. Both work. Nothing breaks.
2. **Migrate**: move every caller we control (the web app) to the new names.
3. **Contract**: mark the old names deprecated, **measure that nobody still uses them**, then remove them.

There is no database change in this task. That is deliberate: the database already says *department*, so this is the cheapest possible way to practise the technique on a real contract. (The database-side version of the same idea is in the runbook and the CI check.)

## The proof we use for Phase 1

> **The existing API tests keep speaking `client`.** If they pass untouched next to new `department` tests, backward compatibility is *shown*, not claimed. If I ever have to edit an old assertion during Phase 1, the expand step is broken.

## Decision 1: what, exactly, is part of the public contract?

Four kinds of name, and they need different handling:

| Surface | Old | New | Handling |
|---|---|---|---|
| **Paths** | `/clients`, `/admin/clients…`, `/admin/users/:id/clients` | `/departments`, `/admin/departments…`, `/admin/users/:id/departments` | mount the same handler under both paths |
| **Request fields** | `clientId` (question create, search filter, admin user filter), `clientIds` (create user, set grants) | `departmentId`, `departmentIds` | accept both; **reject a request that sends both** |
| **Response fields** | `question.client`, `AdminUser.clients`, `{client: …}` wrappers | `department`, `departments`, `{department: …}` | send both, side by side |
| **Web address bar** | `?clientId=…` | `?departmentId=…` | read both, write the new one |

**Not** part of the contract, and deliberately left alone: the **audit event payload key `clientId`**. See Decision 4.

## Decision 2: accept both request names; reject "both"

**What:** every request schema gets the new field *and* the old field as separate optional fields, then is normalised to the new name after validation. Sending both at once is a 400.

**Why not rename before validation?** The question form maps server field errors back to inputs **by key**. If the server validates `clientId` but reports the error on `departmentId` (or the reverse), the error lands on a field that does not exist and the user sees nothing. Validate what was sent, then normalise.

**Why reject both?** If a caller sends `clientId=A&departmentId=B`, any choice we make is a guess that hides a bug in the caller. We already refuse `offset` together with `cursor` for the same reason (T-30). Say so in OpenAPI.

**Rejected:** silently preferring the new name (hides the bug); a global middleware that rewrites `req.body` keys (invisible to the OpenAPI document and to the validator, so error keys lie).

## Decision 3: response fields appear twice, from one place

**What:** the serializer that builds a question (and an admin user, and the admin wrappers) emits `department` and `client` with the same value. The code below the serializer (services, repositories) uses only the **new** names.

**Why:** when we contract, the removal is *delete the alias lines*, in the few places that wrote them, instead of hunting through the service layer. Responses also have to be documented twice, which the **contract test** enforces: it refuses any response field that OpenAPI does not describe, so the build fails until `department` and `client` are both documented (and the old one marked deprecated).

**Rejected:** a recursive "add `client` wherever `department` appears" wrapper around `res.json`: clever, hard to grep, and it would also rewrite things that merely happen to be called `department`.

## Decision 4: audit payloads keep `clientId` (a documented exception)

The audit log is **append-only** (a trigger refuses UPDATE and DELETE), so every old row has `clientId` in its payload and always will. If new rows used `departmentId`, the audit viewer and the CSV export would have to understand two spellings forever. So new rows **keep writing `clientId`**, which `technologies.ts` already says in a comment. It is *stored data*, not an API name; it is forward-only. A search-and-delete in the removal commit must not change this silently, so there is a test that pins it.

## Decision 5: deprecate first, measure, then remove (and remove last, in its own commit)

**What:** Phase 3 is two commits.
1. **Deprecate:** `deprecated: true` in OpenAPI, and a `Deprecation: true` response header on every legacy path and every legacy field use.
2. **Remove:** a separate final commit, with the old-name tests flipped to expect 404 or 400.

**The measurement:** the header is also our **detector**. In the Playwright journeys (real browser, real API) we record every response that carries it and **assert there are none**. That proves the web app is off the old names in a way a text search cannot. (Response *fields* cannot carry a header, so for those the compiler is the check: we delete the old fields from the web types first, and `tsc` lists every remaining use.)

**Why remove last and separately:** until the removal commit, **everything is reversible** (revert and redeploy). After it, a stale browser tab breaks. A reviewer should be able to stop at the deprecation commit.

## Decision 6: deploy order (the part people get wrong)

**API expand → web → (wait) → API contract.** The web must never ship before the API that understands its new names, and the API must not drop the old names until old browser bundles have aged out. The runbook spells out what fails in each wrong order.

## Decision 7: a CI check that applies migrations to the *previous* schema with data

The branch adds no migration, so on its own the check has nothing to run. It is still the right habit: take the base branch's migrations, apply them, insert rows with plain SQL, then apply the branch's migrations on top. A migration that adds a `NOT NULL` column with no default passes on an empty database and **fails on a database that has rows**. The only evidence the check works is a deliberately bad migration that turns it red.

*(How it was built, results, gotchas and the check-yourself questions follow below as the work is finished.)*
