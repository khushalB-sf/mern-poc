# T-30 · Cursor pagination for the question list

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 module practised:** 1.11 *Querying at scale* (offset vs cursor, stable sort tie-breakers, response shaping).
**Branch:** `feat/T-30-cursor-pagination` (cut from `dev`). **One commit per Zoho subtask.**

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. A section is written *when the decision was made*, before the code that follows it, so you can see the reasoning and not just the result. The last section has questions to answer with no notes.

## The problem in plain words

The question list shows 20 questions at a time. Today "page 3" is fetched as *"give me 20 rows, **skipping the first 40**"* (`LIMIT 20 OFFSET 40`). That works until someone asks for a page far down the list, because **the database cannot skip rows without first producing them**. It walks (and sorts) every row it is about to throw away.

**The evidence** is from T-28 (`docs/perf.md`, 10,000 rows, same query, only the offset differs):

| | What Postgres does | Time inside the database |
|---|---|---|
| Page 1 (`OFFSET 0`) | walks the `created_at` index in order and **stops after 20 rows** | 0.18 ms (36 buffers) |
| Page 500 (`OFFSET 9,980`) | reads **all 10,000 rows**, sorts them (spilling 3.4 MB to disk), throws away the first 9,980 | 16.3 ms |

So the cost of a page grows with how deep it is, although every page is 20 rows. We *hid* the problem rather than fixed it: the API refuses offsets above 10,000 and the UI says "Narrow your search to see the rest". Offset paging has a second, quieter flaw: if a row is added or removed while you read, every later page shifts by one, so you see a question twice or miss one.

## The idea: keyset ("cursor") paging

Instead of *"skip 40 rows"* say *"give me the rows that come **after this one**"*. "This one" is the last row you already received, and the thing that identifies its place is its **sort key**.

Our list is sorted newest first, with the row's id as a tie-breaker:

```
ORDER BY created_at DESC, id DESC
```

So "after this one" is a plain condition on the sort key:

```sql
WHERE (created_at, id) < ($last_created_at, $last_id)
ORDER BY created_at DESC, id DESC
LIMIT 20
```

That condition can use the **same index** the sort uses (`question_created_at_id_idx`), so Postgres jumps straight to the right place and reads 20 rows, however "deep" you are. The cost no longer depends on depth. The opaque string we hand to the client, which encodes that sort key, is the **cursor**.

---

## Decision 1: keyset paging, and the cursor carries the sort key itself

### What
`GET /api/questions` accepts `cursor` and returns `page.nextCursor`. The cursor is the sort key of the last row of the page.

### Why the key goes *inside* the cursor (this is a security decision)
A simpler-looking design is "the cursor is the id of the last row; the server looks that row up to find its sort key". **We must never do that.** This repo's central guarantee (requirement SEC-04) is that a user cannot tell a restricted question exists. If the server looked a row up by the id in a cursor, then "cursor names a row" vs "cursor names nothing" would be an *existence oracle*: send a guessed id, see whether the server complains.

Because the cursor contains the **values** (`created_at`, `id`, and the rank when searching) and the server only compares against them, the server never asks "does this row exist?". A cursor naming a restricted row behaves exactly like a cursor naming nothing: you get the visible rows that sort after that position. The visibility rule (`visible(actor)`) is still part of the same `WHERE`, so a cursor can never widen what you see.

### How to detect "is there a next page" cheaply
Ask the database for **`limit + 1`** rows. If `limit + 1` came back there is more: return the first `limit`, and build `nextCursor` from the last of *those*. This avoids a separate "is there more?" query. (The admin lists already do exactly this; we follow the same pattern.)

### Rejected
| Option | Why not |
|---|---|
| Keep offset, raise or remove the 10,000 cap | Makes the slow case reachable instead of fixing it. |
| Cursor = last row's id, server looks it up | The existence oracle above. Also an extra query. |
| A "page token" stored server-side | State to expire and clean up. Our cursor is self-contained: nothing is stored. |

---

## Decision 2: what exactly goes in the cursor

| Sort | Cursor | Row comparison |
|---|---|---|
| Newest first (no keyword) | `[created_at, id]` | `(created_at, id) < (c_at, c_id)` |
| Keyword search (best match first) | `[rank, created_at, id]` | `(ts_rank, created_at, id) < (c_rank, c_at, c_id)` |

Three details that look small and would each cause a real bug:

1. **Precision of time.** Postgres stores `timestamptz` to the **microsecond**. A JavaScript `Date` only holds **milliseconds**. If we put a `Date` in the cursor, two rows created in the same millisecond but different microseconds can be skipped or repeated. So the database formats the timestamp to text itself (`to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`) and we pass that text back untouched.
2. **Rank is a `float4`.** `ts_rank` returns a 4-byte float. We round-trip it as text and cast it back with `::float4` so equality means exactly what it meant on the previous page. Many questions can share an identical rank, which is why the id tie-breaker exists, and why we test **tied ranks** on purpose.
3. **The comparison must match the ORDER BY.** Both are all-descending, so a plain row comparison `<` is correct. If one column were ascending we could not use a row comparison.

### A known limit of rank-sorted paging (state it, do not hide it)
For a keyword search, a question's rank depends on its text. If someone **edits** a question while you are paging, its rank can change, and it may appear again or be missed. Newest-first paging has no such problem because `created_at` never changes. For a human browsing search results this is acceptable; we document it instead of pretending it is solved.

### Rejected
- Rank rounded to a few decimals: reintroduces ties that are not ties.
- Sorting search results by date instead of rank: it would make the keyword useless.

---

## Decision 3: an additive API change (no one breaks)

We **add** `cursor` and `nextCursor` and keep `offset` and `total` working for now.

| Change | Detail |
|---|---|
| New request parameter | `cursor` (opaque string, optional) |
| New response field | `page.nextCursor` (string or `null`) |
| Kept | `offset` (still 0 to 10,000) and `page.total`, marked **deprecated** in the OpenAPI document |
| New rule | sending **both** `cursor` and `offset` is a **400** (they mean different things; guessing would hide a bug) |
| New rule | a malformed cursor, or a cursor of the wrong shape for the search (e.g. a rank cursor without a keyword) is a **400** |
| Always returned | `nextCursor`, even for an offset request, so a client can start with the default page and follow cursors from there |

### Why additive
Old and new clients can run together. The web app switches to cursors in this task; a script that still sends `offset` keeps working until we remove it in a later release (a *deprecation*: announce, support for a while, then remove).

### Why we keep `total`
The list header says "N questions match". Removing it is a product change, not a paging change. Computing the count is *not* the slow part (it is an index-supported scan with no sort, a few milliseconds at 10,000 rows). If it ever matters, the follow-up is an `includeTotal=false` option.

---

## Decision 4 (the biggest UX decision): what happens to "Previous"?

Numbered pages (`?page=3`) **cannot exist** with keyset paging: to land on page 3 you need page 2's last row, which you only have after reading page 2. Something has to give.

| Option | Verdict |
|---|---|
| **A. "Load more" (append pages, no Previous)** | Simplest, and it is what the **admin lists already do**, so it would be consistent. But the question list is the main screen: it already had Previous/Next, shareable page URLs and tests for them, and an ever-growing list is awkward to scan and to share. We kept the navigation people know. |
| **B. Previous / Next with a remembered stack of cursors** | **Chosen.** Keeps the familiar buttons. |
| **C. Cache a cursor per page number and allow "jump to page N"** | Jumping forward still needs every page in between: it brings the old cost back. |

### How option B works
- The **current** cursor lives in the **URL** (`?cursor=...`), so a filtered, paged view is still shareable and the browser's Back button still works.
- The cursors of the **pages already visited** are kept in the browser's navigation `state` (React Router `location.state`). "Previous" pops the last one. That state survives a reload (it lives in the history entry).
- A link opened cold (pasted URL) has a cursor but no stack, so "Previous" is hidden and a **"First page"** link is shown. That is honest: we cannot know the previous page's cursor.
- Any change to the filters or keyword **resets** to the first page (no cursor, no stack), exactly as it reset `page` before.
- The "N to M of total" text goes away (we no longer know the absolute position). The header's "N questions match" stays.

### Consequence we accept
You cannot type `?page=37`. For a question bank that is the right trade: nobody browses to page 37, they narrow the search, and the old UI already told them to.

---


---

## How it was built (one section per layer)

### API: `apps/api/src/http/cursor.ts`, `modules/questions/question.repo.ts`, `routes.ts`
1. **`questionCursor` (zod)** parses the cursor. Wire format is the *same* base64url JSON array the admin lists use. Every part is checked **twice** before it can reach a SQL cast (`::timestamptz`, `::float4`, `::uuid`): first against a strict *shape* pattern, then for a real *value* (the date must exist on a calendar, the rank must fit a 4-byte float). Why twice: a cast of garbage is a *database error*, which would surface as a 500 and leak that you reached the database; a pattern alone lets `2026-02-30` through (see Gotcha 10). A bad cursor must be a clean 400.
2. **`searchQuestions`** builds one `WHERE` (visibility + filters), reuses it for the `count(*)` (so `total` is the whole match count, not "what is left"), then adds the cursor condition **only** to the page query.
3. **Two query shapes.**
   - *Newest first:* a direct walk of the index, `WHERE ... AND (created_at, id) < (cursor) ORDER BY created_at DESC, id DESC LIMIT n+1`.
   - *Keyword search:* a `MATERIALIZED` CTE computes `ts_rank` once per matching row; the outer query compares and sorts on that column.
4. **`routes.ts`**: `cursor` and `offset` are both optional (so "was offset sent?" is visible), a `.refine` rejects both together, and a `.transform` applies the default `offset = 0` *after* that check.
5. **OpenAPI** (`docs/schemas.ts`, `docs/paths.ts`): `nextCursor` documented, `offset` marked `deprecated`. **We did not choose to do this first: the contract test did.** It fails when a real response contains a field the document does not describe, so the new `nextCursor` field broke it until it was documented. That is the test doing its job.

### Web: `filters.ts`, `Pagination.tsx`, `QuestionListPage.tsx`
- `Filters.page` (a number) became `Filters.cursor` (an opaque string, `''` = first page). It is in the URL as `?cursor=`. An old `?page=3` link is simply ignored (you land on page 1) rather than misread.
- `Pagination` is Previous / Page N / Next. The list page remembers the cursors of the pages already visited in the **history entry's state** (`location.state`) and shows "Page N" only when that history is known.
- Every filter or keyword change sets `cursor: ''`, exactly as it used to set `page: 1`.

---

## A worked example (real numbers, 10,000 questions)

You are on the newest-first list. Page 1 returns 20 questions and `nextCursor`:

```
nextCursor = base64url( ["2026-01-01T00:16:00.000000Z", "99cd9f08-a739-47b6-8efb-d9ab5d69222b"] )
```

That is just "the last question you saw was created at 00:16:00, and its id is 99cd...". Page 2 asks:

```sql
WHERE <visibility and filters>
  AND (created_at, id) < ('2026-01-01 00:16:00+00', '99cd9f08-...')
ORDER BY created_at DESC, id DESC
LIMIT 21          -- 20 to show, 1 extra to learn whether there is a page 3
```

Postgres answers this with `Index Scan using question_created_at_id_idx`, `Index Cond: (ROW(created_at, id) < ROW(...))`, **7 buffers, 0.18 ms**. The same page by `OFFSET 9980` read and sorted all 10,000 rows (3.4 MB spilled to disk), **18.4 ms**.

---

## Gotchas and things that went wrong along the way (the useful part)

1. **A passing feature that was slower.** The first cursor version compared `ts_rank(...)` directly and made keyword page 2 take 15 ms against 6 ms by offset. Nothing failed; only measuring against the *old* behaviour showed it. Lesson: when you replace something, benchmark against what it replaced, not against zero.
2. **The tie-breaker is not optional.** Many rows share a `created_at` (the seed gives groups the same instant) and many share a `ts_rank`. Without `id` as the final key two pages can disagree about where one ends. We test ties on purpose.
3. **Mutation checks.** We broke the code on purpose four ways (cut time to milliseconds, `<=` instead of `<`, drop the cursor condition, flip the id order) and confirmed tests fail. A test that has never failed has not proven anything.
4. **A rate limit made my tests lie.** The first test run showed hostile-cursor tests failing with `429 Too Many Requests`, not 400. The questions API limits each user to 120 requests a minute and my file makes hundreds. The assertion was right; the environment was throttling. We lifted the limit *for that test file* instead of weakening the assertions.
5. **A real-browser test raced the UI.** The list keeps showing the previous page (dimmed) while the next one loads. A test that read the rows right after the URL changed read **stale rows**. The fix: wait on the content (`toHaveText` retries), never on the URL.
6. **`fast-check` and `expect`.** A property whose function *returns* `expect(...)...` was treated as failing on the input `""`. Use a block body so the function returns nothing.
7. **The seed's rows are millisecond-precise; real rows are not.** That is exactly why the cursor carries Postgres-formatted microsecond text. Our microsecond test rows (`.000001Z`, `.000002Z`...) prove it.
8. **A possible pre-existing issue, not verified and not fixed here.** The *admin* lists' cursors carry a JavaScript `Date` (millisecond precision). If Postgres stores microseconds for those rows, several rows created in the same millisecond could be skipped or repeated at a page boundary. It is worth a test of its own; it is outside T-30.
9. **Behaviour we accept and have documented.** No "jump to page N". A relevance-sorted search can repeat or miss a question that is edited while you page, because its rank can change. `total` is still a second query.
10. **"Validated" was only half true: shape is not value.** The first cursor check used patterns (`\d{2}` for a month, `\d+` for a rank). A cursor with month 13, February 30, hour 25 or a rank of `1e39` matches those patterns, so it reached `::timestamptz` / `::float4`, and **Postgres answered with an error: the API returned a 500** (we proved this with 8 inputs after a review pointed at it, then confirmed in `psql` that each really is a database error). The tests had not caught it because every "hostile" input was malformed *in shape*, and one property case (`'2026-02-30T00:00:00.000001Z'.trim() + 'x'`) failed on the trailing `x`, not on the date, so it never tested an impossible date at all. The fix validates the value too: the date must survive a round trip through a real calendar, and the rank must stay finite after rounding to a 4-byte float. Lesson: for each check, ask *"which input passes this check and still breaks the thing behind it?"* and write that input. This is the same class this repo already ranked a Medium finding (a NUL byte, or a non-UUID token subject, reaching Postgres).

---

## How to verify it yourself

```bash
npm test -w @qb/api -- pagination.cursor     # 42 tests: no gaps, no repeats, no leaks, 22 hostile cursors
npm test -w @qb/api -- properties            # the cursor codec
npm test -w @qb/web                          # list, Pagination, filters
npm run e2e -w @qb/web                       # a real browser steps Next/Previous against the real API
# performance (needs scratch databases, see docs/201/T-28-close-the-gaps.md):
DATABASE_URL=.../qb_perf10k npm run perf -w @qb/api
# by hand: sign in, open /, press Next, read the URL (?cursor=...), then open that URL in a private window.
curl -s -b cookies 'http://localhost:3000/api/questions?limit=2' | jq .page   # note nextCursor
curl -s -b cookies "http://localhost:3000/api/questions?limit=2&cursor=<that value>" | jq '.page, .items[].id'
curl -s -b cookies 'http://localhost:3000/api/questions?cursor=garbage'       # 400, not 500
```

---

## Check yourself (answer these with no notes)

1. Why is `OFFSET 9980` slow even though it returns 20 rows? What does the plan do that page 1's plan does not?
2. What is a *cursor* here, exactly? What two or three values does it contain, and why those?
3. Why must the cursor carry the sort key **instead of the server looking the row up by id**? Describe the attack the lookup would allow.
4. Why do we fetch `limit + 1` rows?
5. Why is `id` part of the sort and the cursor even though `created_at` already orders the rows?
6. A JavaScript `Date` holds milliseconds and Postgres stores microseconds. What goes wrong if the cursor stores a `Date`, and what do we do instead?
7. Why do keyword searches need a `MATERIALIZED` CTE but newest-first must **not** use one?
8. Why is the new `cursor` parameter an *additive* change, and what must happen before `offset` can be removed?
9. A user opens a pasted `?cursor=...` link. Why do they see "First page" instead of "Previous"?
10. Name two things that behave differently after this change that a user could notice, and one thing that is deliberately *not* fixed.
11. How would you prove, with a test, that no question appears twice while someone adds a new question mid-paging? (Hint: which assertion in `pagination.cursor.test.ts` does this?)
12. Our first cursor version passed every test and was still wrong. How did we find out, and what would you do on your next change to catch the same thing earlier?

13. `["2026-02-30T00:00:00.000000Z", "<a valid uuid>"]` matches the cursor's format pattern. What happened before the fix, why, and what two things does the codec check now? Why did a test with "February 30" in it still not catch the bug at first?

**Where to look to check your answers:** 1 → "The problem in plain words" and `docs/perf.md`; 2, 5, 6 → Decision 2; 3 → Decision 1; 4 → Decision 1 "How to detect"; 7 → "How it was built" step 3 and `docs/perf.md`; 8 → Decision 3; 9, 10 → Decision 4 and "Gotchas" 9; 11 → the "added or removed while you page" test; 12 → "Gotchas" 1; 13 → "Gotchas" 10.
