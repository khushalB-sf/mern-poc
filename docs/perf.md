# Query performance (T-20, partial)

**Status:** measured once on 5,004 rows. Not yet measured at 10k (optional item O-01), and this is **not a load test**: one warm run each, local Docker Postgres 17 on an Apple-silicon Mac.

Method: `EXPLAIN (ANALYZE, BUFFERS)` of the exact query shape built by `question.repo.ts` (visibility + keyword + tag filters + ranking + `LIMIT 20`), user granted for one client, on the seeded dev database.

| Query | Execution | Plan highlights |
|---|---|---|
| Visibility + keyword `cache` (matches 1,297 of 5,004 rows, i.e. a deliberately unselective word) + 2 tag categories, ranked | **19.5 ms** (planning 10.8 ms) | Bitmap Index Scan on `question_search_idx` (GIN); Index Only Scans on `question_tag_tag_id_question_id_idx` (0 heap fetches) for both tag categories; visibility is a hashed lookup of the user's granted client ids; top-N heapsort |
| Visibility + one tag category, newest first (most common UI request) | **1.3 ms** | Ordered Index Scan on `question_created_at_id_idx`, semi-join probes into `question_tag` index-only; stops after 20 rows |
| Duplicate check (`%` trigram) | 5.7 ms with the index forced vs **72 ms** as the planner chooses | The planner under-estimates `%` selectivity and seq-scans. `findSimilarQuestions` therefore sets `enable_seqscan=off` locally inside its transaction (commented `ponytail:` in the code) |

What this does and does not show:
- It shows the filter, keyword and visibility predicates are index-backed and run in one statement, with nothing fetched broadly and filtered in application code.
- It does not show behaviour under concurrency, cold cache, or at 10k+ rows. The remaining unselective-keyword cost is dominated by an index-only scan over a low-selectivity tag (2,907 rows, ~12 ms); at 10k rows I expect it to scale roughly linearly and would then consider a combined partial index or paging earlier. That is a prediction, not a measurement.
- Planning time (10.8 ms) is significant relative to execution on the combined query; Prisma issues it as a simple query on every request. Not optimised.

No indexes were added in response to these plans; the ones in the init migration were sufficient at this size.

## Re-check after roles and review status (visibility predicate changed)

Same method, 5,007 rows seeded (5,000 generated, 4 fixtures, 3 pending/rejected demo rows), one warm run each, `ANALYZE` first, users granted Acme. Execution times in ms:

| Role | Newest first | Keyword `cache` | `status=PENDING` queue |
|---|---|---|---|
| USER | 0.07 | 24.2 | 0.02 (planner proves it empty: approved-only AND pending) |
| AUTHOR | 0.05 | 23.6 | 0.03 (`question_status_idx`) |
| REVIEWER | 0.05 | 27.8 | 0.04 (`question_status_idx`) |
| ADMIN | 0.03 | 26.2 | 0.03 (`question_status_idx`) |

The role and status terms did not change the plans: newest-first still walks `question_created_at_id_idx` and stops at 20 rows, keyword search still uses the GIN `question_search_idx`, and the grant check is still a lookup into the tiny `department_grant` table. The keyword numbers are a little above the earlier 19.5 ms, but that earlier run also had tag filters and a different machine state, so this is not a like-for-like regression claim. Duplicate-check (`%` trigram) was not re-measured; its predicate only gained the same status term.

## T-30: cursor paging, measured at 5,000 and 10,000 rows

Same harness, data and method as the T-28 section above (`npm run perf -w @qb/api`, scratch databases, 300 timed runs after 20 warm-up runs, cloned rows). The harness now also reaches a position **by cursor**, so "the same page" can be compared by offset and by cursor.

| Scenario (limit 20) | 5k p50 / p95 ms | 10k p50 / p95 ms | 10k EXPLAIN execution ms (one run) |
|---|---|---|---|
| Page 1 (admin) | 2.5 / 4.6 | 3.8 / 6.8 | 0.12 |
| **Deep position by offset 9,980 (admin)** | 7.7 / 19.2 | **13.8 / 17.0** | **18.4** |
| **The same position by cursor (admin)** | not run (5k has too few rows past it) | **3.5 / 10.1** | **0.18** |
| Keyword `cache`, page 2 by offset 20 (reader) | 4.4 / 7.1 | 5.8 / 10.5 | 6.1 |
| Keyword `cache`, page 2 by cursor (reader) | 4.0 / 7.3 | 6.2 / 9.4 | 3.6 |

**What it shows**
- **A deep page by cursor costs the same as page 1.** The plan is `Index Scan using question_created_at_id_idx` with `Index Cond: (ROW(created_at, id) < ROW(<cursor>))` and 7 buffers, against reading and sorting all 10,000 rows (and spilling to disk) for the same page by offset. Inside Postgres that is about **100x** less work (0.18 ms vs 18.4 ms); end to end, about **4x** (3.5 vs 13.8 ms p50), because the round trips and the count query are the same for both.
- **No new index.** The existing `(created_at, id)` index answers the cursor condition. `prisma migrate diff` stays empty because there is no migration.
- **Keyword paging did not get slower.** See the next section: the first version of the cursor query was 2.5x slower than offset for keyword pages, and was fixed.

### A regression we caught and fixed (read this one)
The first working version compared and sorted on `ts_rank(...)` directly. Page 2 of a keyword search then took **15.3 ms p50 at 10k rows against 6.2 ms by offset** for the same page. The plan showed why: `ts_rank` is not stored, it is computed from the text (`to_tsvector(...)`), and the cursor condition made Postgres compute it in the scan's filter *and again* in the sort. Fix: compute the relevance **once** per matching row in a `MATERIALIZED` CTE and compare and sort on that column. After the fix keyword page 2 by cursor is **6.2 ms p50, equal to offset (5.8 ms)**, and page 1 did not change. The newest-first query deliberately does **not** use the CTE: a CTE would hide the table from the planner and stop it using the `(created_at, id)` index.

### What this does not show
- Single client, warm cache, cloned data (same caveats as above); p99 is noise on this machine and is not quoted.
- Keyword paging still costs the same per page as page 1: it must score every matching row to sort by relevance. Cursor paging does not make *that* cheaper; it removes the extra cost that grows with depth. Matching sets are bounded by the keyword, so this stays small.
- `total` is still a second `count(*)` on every page (cheap at this size). If it ever matters, the follow-up is an `includeTotal=false` option.
