# T-42 · Idempotency keys: a retry must be safe, because "did it work?" is a question the network cannot always answer

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 module practised:** 2.5 *Idempotency* (idempotency keys, request fingerprints, replaying a finished action, key expiry).
**Branch:** `feat/T-42-idempotency-keys` (cut from `dev`). **One commit per Zoho subtask**, in this order: (1) confirm the problem with a test that is green today → (2) the `idempotency_key` table and the claim/replay/422 logic → (3) the `Idempotency-Key` header on `POST /questions` and the review POST → (4) a test that concurrent identical requests write once → (5) the web form sends one key per form open and reuses it on retry → (6) purge expired keys (a function now, a scheduler when T-45 exists) → (7) end-to-end tests: double click, two tabs, flaky network.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions were written *before* the code. The sections after them (results, gotchas) are filled in as the work finishes.

## The problem in plain words

You press **Save**. The request reaches the server, the server writes the question, and the *reply* is lost (Wi-Fi drops, a proxy times out, the browser gives up at 35 s). From where you sit, "it failed" and "it worked but I was not told" look identical. If you press Save again, one of two bad things happens:

- **A second copy is created** (if nothing stops it), or
- **The second press is refused as a duplicate of the first** (what this repo does today): the person sees an error for something that actually succeeded, and is told to tick "this is not a duplicate" for a question that is, in fact, theirs.

T-41 made reads retry automatically and deliberately refused to retry writes, because of exactly this. T-42 is the other half: make a write *safe to repeat*, so a retry (by a person or by code) gives the same answer as the first success and changes nothing more.

**Idempotent** means: doing it twice has the same effect as doing it once. `PUT` and `DELETE` are idempotent by definition; `POST` is not. An **idempotency key** is how a client turns a POST into one: the client invents a random token per *intended action*, sends it on every attempt of that action, and the server remembers "I already did the action called K, and this was the answer".

## What the system does today (confirmed, not assumed)

The existing test `duplicates.concurrency.test.ts` ("the blocked attempt still leaves its audit row") already does `POST /questions` → 201, then the *same body* → 409 `DUPLICATE_SUSPECTED`. Subtask 1 adds `idempotency.test.ts`, whose first test states it as the plain story of this ticket: *the retry of a successful create is told it is a duplicate of itself, and nothing new is written*. It stays in the suite as the **keyless control**: a request with no key must behave exactly as before.

## Decision 1: the key is claimed inside the same database transaction as the work

**What.** `POST /questions` and `POST /questions/:id/review` accept an optional `Idempotency-Key` header. With a key, the service does, in **one transaction**: (a) claim the key (`INSERT … ON CONFLICT DO NOTHING`), (b) if it was already claimed, do not work: re-read what the first attempt made or decided and answer with that (see the QA follow-up below for why it is re-read, not copied), (c) otherwise do the work and store the **id** of the result on the key row, then commit.

**Why.** The two ways to get this wrong are both about *time*:
- *Check, then write, in two steps.* Two identical requests both check, both see "no key", both write. Exactly the race the text lock already guards against, one level up.
- *Claim the key in its own transaction, then do the work.* If the server dies between them, the key says "done" and nothing was done: the person's retry is answered with nothing. 

One transaction removes both: if the work rolls back, the key row rolls back with it, so a failed attempt leaves the key reusable; if it commits, the key and the result appear together.

**How (and why concurrency needs no extra code).** In Postgres, an `INSERT … ON CONFLICT DO NOTHING` that collides with a row another transaction has inserted but not yet committed **waits** for that transaction to finish. If it commits, the insert does nothing and the second request reads the stored answer; if it rolls back, the insert succeeds and the second request does the work. So "two identical requests at the same moment" becomes "one writes, the other waits a few milliseconds and replays", with no "in progress" state to manage. This relies on Postgres's default `READ COMMITTED` isolation, which the app uses everywhere (checked: no `isolationLevel` is set anywhere in `apps/api/src`); under `REPEATABLE READ` the re-read after the conflict would not see the other transaction's commit.

**Rejected.**
- *A status column (`IN_PROGRESS`/`DONE`) with polling.* More states, a stale-lock problem (a crashed request leaves `IN_PROGRESS` forever), and nothing to gain here: a question save is one short transaction.
- *Redis `SET NX`.* Redis is optional in this system (T-41), and the answer must survive with the data it describes.
- *Letting the duplicate detector be the idempotency mechanism* (treat "same text, same author, minutes ago" as a retry). It is a guess, and it would silently swallow a person's genuine second question.

## Decision 2: what is stored, and for whom

**What.** Table `idempotency_key`: `(user_id, key)` is the primary key; plus `request_hash`, `response` (JSON, the 2xx body), `created_at`, `expires_at` (24 h). There is no `status` column: both keyed routes have a fixed success status (201, 200), so storing it would be a field nothing reads. Only **successful** outcomes (2xx) are stored.

**Why each choice.**
- **Scoped to the user.** If keys were global, user B could send user A's key and be handed what A's request made: a data leak. With `(user_id, key)`, B's identical key is just a different key. The lookup also runs *after* login and the role gate, never before, so an unauthenticated or forbidden caller can never reach a replay.
- **A hash of the request, not the request.** Same key and same request = replay. Same key and *different* request is a client bug (a key was reused for a different action); replaying the old answer would hide it, and running the new request would break the promise. The answer is `422 IDEMPOTENCY_KEY_REUSED`. The hash covers the method, the route (including the `:id` of a review) and the *validated* body, so `POST /questions/A/review` and `POST /questions/B/review` with one key do not collide.
- **Only 2xx is stored.** The duplicate flow is: submit → `409 DUPLICATE_SUSPECTED` → the person ticks "not a duplicate" → submit again. If the form reuses its key and the 409 had been stored, the second submit (a different body, `confirmNotDuplicate: true`) would get a 422. A refusal changed nothing, so it must leave the key unclaimed. (In code: the 409 path deletes the claim in the same transaction.)
- **Only the id of the result is stored, and a replay re-reads it** the way a GET would (visibility and, for a review, the role are checked again). The first version stored a copy of the answer and said it was "byte for byte what the first caller received"; QA showed that a copy is stale, bypasses access checks, and is not even byte-identical (jsonb reorders keys). A replay carries `Idempotent-Replayed: true` so a test (or a curious developer) can tell it from the first answer.
- **24 h expiry.** A key only needs to outlive the longest realistic retry window. And an expired row is *treated as absent* at claim time (the claim takes it over), so correctness never depends on the purge job running.

**Rejected.** *Storing the response of every status.* Rejected because of the 409 flow above. *A global unique key.* Rejected because of the leak. *No expiry.* The table would only grow (this repo has already had to add a purge for refresh tokens, `maintenance.ts`).

## Decision 3: "two tabs" is not a retry

Two tabs (or two form opens) mean two *different* intended actions, so they carry two different keys, and the duplicate detector must still say 409 to the second. Idempotency answers "is this the same attempt?"; the duplicate detector answers "is this the same question?". They are different questions and both stay. A test proves they compose.

## Decision 4: the header is optional, and a malformed one is a 400

A request without the header behaves exactly as today (the keyless control test). A header that is present but not 8 to 128 characters of `[A-Za-z0-9_-]` is a `400`, not silently ignored: a client that thought it was protected and is not should hear about it.

## Decision 5: the web client keys the *request*, keeps the key in the tab, and opts in per mutation

**What.** The create form and the review buttons ask `useIdempotencyKey(scope)` for a key (`create`, or `review:<question id>`), send it on every attempt, and throw it away after a success. The key is kept in `sessionStorage`. The two keyed mutations opt in to retry; the global `mutations: { retry: false }` from T-41 stays.

**Why.** One key per *request* means a double click, a timeout retry, a network blip and a reload all share a key (same action), while a second tab (its own `sessionStorage`) is a second action. Flipping the global default would put every future mutation (including ones that are *not* idempotent) back at risk; opt-in keeps "a write is retried only where someone decided it is safe" true.

## What is *not* in this ticket (stated now, confirmed at the end)

- **A scheduler for the purge**: it needs T-45 (background work). This ticket ships a tested `purgeExpiredKeys(db, now)` and wires it next to the existing token purge only if `maintenance.ts` is the right home (see results).
- **Keys on `PATCH`/`DELETE`**: `DELETE` is already idempotent in effect; `PATCH` has optimistic locking (`expectedUpdatedAt`). Not asked for.
- **Cross-service keys, key reuse across users, response streaming**: no evidence they are needed.

## What changed from the plan while building (read this before the results)

- **No `status` column** (Decision 2 now says so). Both keyed routes have a fixed success status, so storing it would be a field nothing reads.
- **The key follows the request, not the form open.** The plan said "one key per form open". Working through the failure sequences showed it breaks: if a reply is lost *after* the server saved, and the person then edits the text and resubmits, the reused key gets a 422. And a review approved, overturned by an admin and approved again on the same page would replay the *first* approval and do nothing. So `useIdempotencyKey` gives the same request the same key (a double click, a retry), a changed request a new key, and resets after a success. (QA later showed that component state was also the wrong home for the key; see the follow-up.)
- **`crypto.getRandomValues`, not `crypto.randomUUID`.** `randomUUID` exists only on https or localhost; this app can be opened over plain http on a network address. The key is 32 hex characters.
- **The retry opt-in is a flag on the error, not a list of routes.** `apiFetch` marks the error of a call that carried a key (`meta.keyed`), and the one retry policy (`queryClient.ts`) treats a write as transient only when it is marked. The two mutations then pass `shouldRetry` themselves. The global `mutations: { retry: false }` is unchanged, so a future mutation that is *not* idempotent is still never repeated.
- **`createQuestion` now reads the saved question inside the transaction.** It used to read it after the commit. With a key, the stored id must commit with the claim, so the read moved in. Without a key the result is the same.
- **The purge is wired in after all.** The plan said "a function now, a scheduler when T-45 exists". But `maintenance.ts` already has a six-hourly timer for expired refresh tokens, so adding a second purge to it was three lines and is tested (the timer test fails if the line is removed). T-45 can move both.
- **The database diagram on the How-it-works page lists the new table.** Its test compares the diagram with `schema.prisma`; the full web suite caught it (see the AI log).
- **Checking the hand-written migration.** `prisma migrate diff --shadow-database-url` is not a Prisma 7 flag. The check that worked: apply the migrations to `qb_test` (the test setup does it) and diff *that database* against the schema: "No difference detected".

## Results

Per subtask, what was built and what proves it. "Mutation" means: break the enforcement (not the test), confirm a test goes red *for the reason you broke*, restore.

| # | Zoho subtask | What it now does | Proof |
|---|---|---|---|
| 1 | Confirm: a retry after a successful `POST /questions` returns 409 | It does: 201, then the same body → 409 `DUPLICATE_SUSPECTED` naming the first question, nothing new written | `idempotency.test.ts` "without a key" (green before any change; it stays as the control) |
| 2 | `idempotency_key` table: unique key, request hash, stored response, expiry; same key + body replays, different body 422 | `(user_id, key)` primary key; `INSERT … ON CONFLICT DO UPDATE … WHERE expired`; replay, 422, takeover of an expired row | migration diffed against the schema (no difference); 6 mutations of `idempotency.ts` each red in a named test |
| 3 | `Idempotency-Key` header on `POST /questions` and the review POST | Optional; malformed is a 400; replay carries `Idempotent-Replayed: true`; a 409 releases the key; the OpenAPI document lists the header and the 422 | the 14 tests in `idempotency.test.ts`; `contract.test.ts` and `docs.test.ts` still green |
| 4 | Test: concurrent identical requests produce exactly one write | Five parallel requests with one key: five 201s, one question, one audit row, one key row, four marked as replays | red under "no idempotency at all" and "result never stored" |
| 5 | Web form: one key per form open, reused on retry | one key per *request* (see above); retries a keyed write after a network failure, 502, 503 or 504, twice, after a random wait; never a 500, a 4xx or an unkeyed write | `apps/web/test/idempotency.test.tsx`; 7 mutations each red in a named test |
| 6 | Purge expired keys | `purgeExpiredKeys(db, now)`, run by the existing six-hourly timer; expired rows are ignored at claim time, so correctness does not wait for it | purge test; timer test red when the line is removed |
| 7 | Tests: double click, two tabs, flaky network | Browser journey **I1** loses the reply *after* the server saved (Playwright `route.fetch()` then `abort`): the retry carries the same key and ends with one question and no duplicate dialog. **I2**: two tabs are two keys, so the second is still stopped as a duplicate. The *double click* is the concurrent-requests test of subtask 4: the form's button is disabled while sending, so a browser cannot send two overlapping requests from one tab | red when the browser stops sending the header, and red when the server ignores stored keys |

**Mutations: 17 run, 17 went red at the first reading, 0 survived.** That is not a boast, and these tests were **not** written red-first: the code came before the tests (only the keyless control was green before any change, by design). A test that has never failed proves nothing, so each load-bearing line was broken on purpose and the script printed whether the patch applied (a mutation that matches nothing prints `NOT APPLIED`, never "red"; the T-30 lesson). The list: the claim finds nothing stored; the hash is never compared; the hash ignores the body; the hash ignores the route; a 409 keeps the key; expired claims are never taken over; the result is never stored (API, 7); a new key on every call; the key survives a changed request; no reset after a success; keyed writes not seen as transient; create does not opt in; the header is not sent; every write retried (web, 7); the timer without the purge (1); the browser without the header, the server ignoring stored keys (e2e, 2).

**What the tests deliberately do not prove.** That a key belongs to its user is a property of the primary key `(user_id, key)`, so there is no line to mutate; the test shows it from the outside (a second user sending the same key gets their own request). I did not run two API *processes*; the guarantee is in Postgres (the unique index), so it holds across instances, but it was exercised with parallel connections from one process.

## QA follow-up: F1, F2 and F3 (the QA agent's report: `docs/qa/t-42-idempotency/report.html`, gitignored, local)

A separate QA pass attacked the feature and found no critical or high issue, and three things worth fixing. All three were fixed, each with a mutation proving the new tests can fail:

| Finding | What was wrong | The fix | Proof |
|---|---|---|---|
| **F1** (medium, low end) | A replay returned a **stored copy** of the answer, so a reviewer who had lost the role or the department grant, or a question that had since been soft-deleted, was still served by the key (a GET said 404). I had written it down as a limit; the QA pass sized it. | Store only the **id**; on replay re-read it like a GET (visibility), and for a review also check the caller may still review. Also closes F4 (the replay was not byte-identical: jsonb reorders keys). | QA tests F1a to F1d and F4 changed from "expected to fail" to plain tests; three mutations (drop the role check, drop the visibility check in review, drop it in create) each turn a named test red |
| **F2** (low) | The key lived in a `useRef`, so after a lost reply, leaving the form or reloading started a **new action** with a new key: the retry was refused as a duplicate of the person's own question, and "add anyway" made a second copy. | Keep the key in `sessionStorage` under the action's scope, as a hash of the request (never the draft text); fall back to memory if storage is blocked. | hook test, e2e journey (reload, same text, no duplicate dialog), mutation: key not persisted, red in 8 unit tests and the browser journey |
| **F3** (low) | The review key did not include the question id, while the server's hash does: the same decision on another question reused the key and got a 422. | The scope is `review:<id>`. | mutation: scope without the id, red in the F3 test |

Two lessons worth keeping. A "documented limit" that is really an authorisation gap deserves a test that sizes it, not a paragraph. And the state that makes retries safe must outlive the component that made it.

## Gotchas (each cost time; each is now a test or a written rule)

1. **A refusal must give the key back.** The first sketch stored whatever came out. The duplicate flow is submit → 409 → "not a duplicate" → submit again; storing the 409 turns the second submit into a 422. The 409 branch deletes the claim inside the transaction (and a test pins it).
2. **A key is a different question from a duplicate.** Two tabs must still collide (409). The e2e journey I2 and an API test hold that the two mechanisms compose.
3. **`ON CONFLICT` waits; it does not fail.** That wait *is* the concurrency control, and it needs READ COMMITTED. A reader of this code who "improves" it by raising the isolation level breaks replay. It is said in the comment above `claimKey`.
4. **TypeScript did not narrow `'replay' in outcome`.** The transaction callback returned three object shapes and TypeScript widened them with optional `undefined` properties, so the branches were not exclusive. Declaring the union as the callback's return type fixed it.
5. **BSD `sed -i` needs a suffix.** A chained edit failed halfway on macOS; the failure was visible because the command's error was not swallowed.
6. **Do not read `$?` through a pipe.** See the AI log: a command that printed usage text looked like success.
7. **A full suite, not the files you named.** The database diagram has a test that compares it with the schema; only the full web run found it.

## Known limits (stated, not fixed)

- **A replay shows the question as it is now**, not as it was (only the id is stored). If the question was deleted or hidden from the caller in between, the retry of a *successful* create is a 404: correct (it matches a GET), but it reads as an error to the person.
- **A concurrent call of the same form hook can lose its key** (QA F8): if two `mutate()` calls with an identical request are in flight and one succeeds and resets, the other's *retry* gets a new key. Not reachable from the UI (the submit button is disabled while sending); kept as an expected-fail test.
- **Still open from the QA pass, not in this ticket:** a 5000-deep JSON body is a 500 on every route, even anonymous and keyless (F7, `http/nul.ts`); the `Idempotency-Key` header is logged in clear (F5); tag order, duplicate tags and an upper-case `:id` hash differently (F6); a well-formed key on `PATCH`, `DELETE` or `POST /keys` is silently ignored (F10).
- **Keys exist on two routes.** `PATCH` has `expectedUpdatedAt` (optimistic locking); `DELETE` is already idempotent in effect (a second delete is a 404). Not asked for.
- **The lifetime (24 h) is a constant**, not a setting. Nobody has asked for another.
- **A timeout (35 s) is not retried even with a key.** Same reasoning as T-41 (a hung request will not be better in 35 s). The person can press again; the form reuses the key, so pressing again is safe.
- **A waiting duplicate holds a database connection** until the first request ends (at most the 15 s statement timeout). Five concurrent identical requests were tested; a thousand would queue on the pool.
- **The diagram's new line was not looked at in a browser.** The tests check that it exists and points at real fields; whether it crosses other boxes untidily was not viewed.
- **`DUPLICATE_REJECTED` still writes an audit row per refused attempt**, as before; a key does not change that.

## Check yourself (answer these with no notes)

1. A request is sent, the server saves the question, and the reply is lost. List what the person sees today without a key, and with one. Which test shows each?
2. Why is the key claimed in the *same transaction* as the work? Name the two failures of "check, then write" and of "claim in its own transaction".
3. Two identical requests arrive at the same moment. Walk through exactly what the database does for the second. Why does that need READ COMMITTED?
4. The same key arrives with a different body. Why is the answer a 422 and not "replay the old answer" or "do the new one"? What goes into the hash, and why is the route in it?
5. Why is a key stored only for a success? Walk through the duplicate-dialog flow with a form that reuses its key.
6. Two tabs: why do they carry different keys, and what does the duplicate detector answer to the second? Which two tests hold that?
7. The web key follows the request, not the form open, and lives in `sessionStorage`. Give the sequences that break "one key per form open" and "a key in component state".
8. Why does the retry policy look at `meta.keyed` rather than at "is it a POST"? What stops a future mutation from being retried by accident?
9. An expired key row is still in the table because the purge has not run. What does a request with that key do, and which line makes it so?
10. Seventeen mutations all went red. Why is that, by itself, not enough to trust the tests? (Hint: what did the script print when a patch matched nothing?)
