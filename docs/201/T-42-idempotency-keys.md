# T-42 · Idempotency keys: a retry must be safe, because "did it work?" is a question the network cannot always answer

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 module practised:** 2.5 *Idempotency* (idempotency keys, request fingerprints, replaying a stored response, key expiry).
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

**What.** `POST /questions` and `POST /questions/:id/review` accept an optional `Idempotency-Key` header. With a key, the service does, in **one transaction**: (a) claim the key (`INSERT … ON CONFLICT DO NOTHING`), (b) if it was already claimed, return the stored answer instead of working, (c) otherwise do the work and store the answer on the key row, then commit.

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
- **Scoped to the user.** If keys were global, user B could send user A's key and be handed A's stored response: a data leak. With `(user_id, key)`, B's identical key is just a different key. The lookup also runs *after* login and the role gate, never before, so an unauthenticated or forbidden caller can never reach a stored response.
- **A hash of the request, not the request.** Same key and same request = replay. Same key and *different* request is a client bug (a key was reused for a different action); replaying the old answer would hide it, and running the new request would break the promise. The answer is `422 IDEMPOTENCY_KEY_REUSED`. The hash covers the method, the route (including the `:id` of a review) and the *validated* body, so `POST /questions/A/review` and `POST /questions/B/review` with one key do not collide.
- **Only 2xx is stored.** The duplicate flow is: submit → `409 DUPLICATE_SUSPECTED` → the person ticks "not a duplicate" → submit again. If the form reuses its key and the 409 had been stored, the second submit (a different body, `confirmNotDuplicate: true`) would get a 422. A refusal changed nothing, so it must leave the key unclaimed. (In code: the 409 path deletes the claim in the same transaction.)
- **The stored response is the service result, so the replay is byte-for-byte what the first caller received.** A replay carries `Idempotent-Replayed: true` so a test (or a curious developer) can tell the two apart.
- **24 h expiry.** A key only needs to outlive the longest realistic retry window. And an expired row is *treated as absent* at claim time (the claim takes it over), so correctness never depends on the purge job running.

**Rejected.** *Storing the response of every status.* Rejected because of the 409 flow above. *A global unique key.* Rejected because of the leak. *No expiry.* The table would only grow (this repo has already had to add a purge for refresh tokens, `maintenance.ts`).

## Decision 3: "two tabs" is not a retry

Two tabs (or two form opens) mean two *different* intended actions, so they carry two different keys, and the duplicate detector must still say 409 to the second. Idempotency answers "is this the same attempt?"; the duplicate detector answers "is this the same question?". They are different questions and both stay. A test proves they compose.

## Decision 4: the header is optional, and a malformed one is a 400

A request without the header behaves exactly as today (the keyless control test). A header that is present but not 8 to 128 characters of `[A-Za-z0-9_-]` is a `400`, not silently ignored: a client that thought it was protected and is not should hear about it.

## Decision 5: the web client keys the *form open*, and opts in per mutation

**What.** The create form generates one key (`crypto.randomUUID()`) when it opens, sends it on every attempt, and throws it away after a success. The two keyed mutations opt in to retry; the global `mutations: { retry: false }` from T-41 stays.

**Why.** One key per *form open* means a double click, a timeout retry and a network blip all share a key (same action), while a second tab is a second action. Flipping the global default would put every future mutation (including ones that are *not* idempotent) back at risk; opt-in keeps "a write is retried only where someone decided it is safe" true.

## What is *not* in this ticket (stated now, confirmed at the end)

- **A scheduler for the purge**: it needs T-45 (background work). This ticket ships a tested `purgeExpiredKeys(db, now)` and wires it next to the existing token purge only if `maintenance.ts` is the right home (see results).
- **Keys on `PATCH`/`DELETE`**: `DELETE` is already idempotent in effect; `PATCH` has optimistic locking (`expectedUpdatedAt`). Not asked for.
- **Cross-service keys, key reuse across users, response streaming**: no evidence they are needed.
