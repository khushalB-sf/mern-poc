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
| **A. "Load more" (append pages, no Previous)** | Simplest, but changes how the page feels, keeps growing the DOM, and loses the Previous/Next navigation the tests and users know. |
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

## What changes, file by file (filled in as each part lands)

See the sections below, one per subtask.
