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

## Two decisions made while building (not foreseen above)

**Decision 8: register each old/new route pair as two routes, not one route with two paths.** Express lets `router.get(['/clients', '/departments'], handler)` serve both. It worked, but the project has a test ("the manifest lists every registered route") that counts routes by walking the router, and a route registered with an array of paths counts **once**. So the security sweeps ("every route needs a sign-in", "every admin route is ADMIN-only") would have covered only one spelling. Registering the pair as two routes sharing one handler chain makes both spellings visible to the manifest and to the sweeps. *Lesson: a test that counts things defines what "registered" means; check how it counts before you choose how to register.*

**Decision 9: the `?clientId=` address-bar fallback in the web app is permanent.** Everything else old was removed. A URL is a promise to a *person* (a bookmark, a link in a chat). Reading one more query-string name costs one line, and the page rewrites it as `?departmentId=` the first time the filter changes. The API itself no longer accepts `clientId`.

## How it was built (one commit per step, each deployable)

| Step | Commit | What changed | The proof |
|---|---|---|---|
| Decisions | `d0a3b0e` | this document, before any code | none needed |
| **Phase 1 expand** | `f6d4368` | `/departments` and `/admin/departments…` next to `/clients…`; `departmentId` / `departmentIds` next to `clientId` / `clientIds` (both at once is a 400); `department` / `departments` next to `client` / `clients` in responses; both documented in OpenAPI | the **698 existing tests passed untouched**; only the contract test failed first (it refuses undocumented fields), which is how we knew the docs were incomplete |
| **Phase 2 migrate** | `8a3b3b1` | the web app uses only the new names (types, API calls, query keys, the in-app explanations); an old `?clientId=` link still works | web 266 tests; the 12 browser journeys pass against the real API |
| **Phase 3a deprecate** | `1d5b3a5` | a `Deprecation: true` header on any old-name request, a counter, and a browser-journey check that fails on any such response | passes clean; **fails when the web is made to call `/clients`** (the detector can fail) |
| **Phase 3b contract** | `d4c0bd9` | the old names are gone, with the middleware and counter; every older test flipped to the new names | removal tests (old paths 404, old fields 400, old response fields absent); mutated by putting `/clients` and `client:` back, both were caught |
| Runbook | `b3d3143` | `docs/runbook-migrations.md` | the facts in it were run, see below |
| CI check | `61b8ac5` | `npm run migration-check -w @qb/api`, a pull-request CI step | green for a safe migration, red for an unsafe one |

### Where each name was changed (so you can find it)

- **Request fields:** `apps/api/src/modules/questions/routes.ts` (search and create schemas), `apps/api/src/modules/admin/routes.ts` (user list, create user, set grants). The temporary helpers lived in `apps/api/src/http/legacyNames.ts`, deleted in the last step.
- **Response fields:** the one place each is built, `question.repo.ts` (`toQuestion`) and `admin/users.ts` (`toAdminUser`), and the three admin department wrappers.
- **Documentation:** `apps/api/src/docs/*`. The OpenAPI document is generated from the same schemas the validators use, which is why the request bodies could not drift.
- **Not renamed, on purpose:** audit event types (`USER_CLIENTS_CHANGED`, `CLIENT_*`) and the audit payload key `clientId`. A test pins the key.

## Facts checked on a real Postgres (the runbook rests on these)

| Question | Answer |
|---|---|
| Does `ADD COLUMN … NOT NULL` (no default) fail on an empty table? | **No**, it succeeds. |
| …and on a table with one row? | **Yes**: `column "code" of relation "department" contains null values`. |
| When a Prisma migration fails on statement 2, is statement 1 undone? | **No.** The column from statement 1 stays; the migration row is "not finished"; `migrate deploy` refuses to continue until it is resolved. |
| Does wrapping the file in `BEGIN; … COMMIT;` help? | **Yes**: nothing stays applied. (The row is still marked failed, so `migrate resolve` is still needed.) |
| Does the CI check catch the unsafe migration? | **Yes**: red with the message above. A safe one (`NOT NULL DEFAULT ''`) is green and its name is printed. |

## Gotchas and things that went wrong (the useful part)

1. **The contract test failed first, and that was correct.** It refuses any response field OpenAPI does not describe, so adding `department` next to `client` failed it until both were documented. Do not "fix" such a test by loosening it.
2. **The route-count test and array paths** (Decision 8). It failed with "expected 52 but got 64" the other way round, after I had added twin routes to the manifest for routes that Express counted once.
3. **A regex rename is not a rename.** Renaming `Client` to `DepartmentRef` across the tests also turned `new pg.Client(...)` in the end-to-end setup into `pg.DepartmentRef`. `tsc` caught it in one second. Rename with the compiler's help: change the type first and let the errors list every use. Never trust a blanket search-and-replace.
4. **Prettier moved the text my edit script was looking for** (a multi-line import had been collapsed onto one line), so the script's "this text must exist exactly once" check stopped it. That check is why nothing was silently half-changed.
5. **The migration check killed its own connection.** `DROP DATABASE … WITH (FORCE)` terminates open connections, so closing the test client *after* the drop crashed with `57P01` and hid the real error. Close first, then drop.
6. **A "no migration in this branch" check proves nothing.** This branch adds no migration, so the CI step has nothing to run on it. The only evidence it works is a deliberately bad migration turning it red, which was done and then deleted.
7. **The `Deprecation` header cannot see response fields.** A response is not the caller's choice. For fields the check is the compiler: delete the old field from the web's types and `tsc` lists every remaining use.
8. **`clientId` in a test is not always a request.** A few tests read the audit log, where the key must stay `clientId`. They were left alone, and a dedicated test now pins the rule.
9. **The browser accessibility scan failed on CI, not on my machine.** Rewording the in-app text made one table slightly wider; on the CI machine's fonts it scrolled sideways, and a sideways-scrolling area that keyboard users cannot focus is a violation (`scrollable-region-focusable`). It was a latent bug that fonts had hidden. Reproduced by narrowing the browser to 1100 px; fixed by making every scrollable table wrapper focusable and labelled. *Lesson: a green run on one machine is not green; the pull request's CI is the check that counts, and layout differs between machines.*

## How to verify it yourself

```sh
npm test -w @qb/api                 # 710 tests; the department.removed test shows the contract
npm test -w @qb/web                 # 266 tests, incl. the old-bookmark test in filters.test.ts
npm run e2e -w @qb/web              # 12 journeys against the real API
BASE_REF=dev npm run migration-check -w @qb/api   # needs DATABASE_URL and git history for dev
# the detector (phase 3a) lives in git history:  git show 1d5b3a5 --stat
```

By hand: sign in as an admin, open `http://localhost:4000/api/docs`, and confirm `/departments` and `/admin/departments` exist and `/clients` does not.

## Check yourself (answer these with no notes)

1. Name the three steps of expand and contract, and say which of them is the first one that cannot be undone by reverting the code. *(Decisions 5, 6; runbook "Reversible and forward-only")*
2. Why does the API reject a request that sends both `departmentId` and `clientId`, instead of preferring the new one? *(Decision 2)*
3. The question form shows an error under the right field only because we validate each name as it was sent. What would go wrong if we renamed the keys before validating? *(Decision 2)*
4. Why do new audit rows still say `clientId`? What would the audit viewer have to do otherwise? *(Decision 4)*
5. The Playwright journeys failed when the web called `/clients`. Why is *that* more convincing than a text search for `/clients` in the web code? *(Decision 5, Phase 3a)*
6. A deploy ships the new web before the API that understands its names. What do users see? And the old names removed in the same deploy as the web switch? *(Decision 6; runbook "Deploy order")*
7. Why is the `?clientId=` address-bar fallback kept after the API stopped accepting `clientId`? *(Decision 9)*
8. A migration has two statements and the second fails. What is the state of the database? How does that change how you write migrations? *(runbook "A migration fails halfway")*
9. Why does `ADD COLUMN x TEXT NOT NULL` pass the normal tests and fail the migration check? What must you add to the fixture when a migration touches a table the fixture leaves empty? *(runbook "Checking a migration against data")*
10. Why did the route-manifest test force us to register each old/new pair as two routes? *(Decision 8)*
11. The `Deprecation` header proves the web is off the old *paths and request fields*. What proves it is off the old *response fields*? *(Gotcha 7)*
12. What would you need to see, in production, before removing an old name, and where would you see it? *(Decision 5; runbook)*

**Where to look to check your answers:** 1, 5, 6, 12 → Decisions 5 and 6 and the runbook; 2, 3 → Decision 2; 4 → Decision 4; 7 → Decision 9; 8, 9 → the runbook sections of the same name and "Facts checked"; 10 → Decision 8; 11 → Gotcha 7.

