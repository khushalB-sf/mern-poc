# Query performance (T-20, partial)

**Status:** the first two sections below were measured once on ~5,000 rows. The section **"T-28: re-measured at 5,000 and 10,000 rows"** at the end of this file is the current measurement (10k done, repeatable with `npm run perf -w @qb/api`). None of it is a load test: one client, warm cache, local Docker Postgres 17 on an Apple-silicon Mac.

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

## T-28: re-measured at 5,000 and 10,000 rows

**How it was measured (repeatable):** `apps/api/perf/perf.ts`, run against two scratch databases (`qb_perf5k`, `qb_perf10k`, never the dev or test database; the script refuses any database whose name lacks `_perf`). It calls the *real* `searchQuestions()` and `findSimilarQuestions()`. For the plan it hands the function a stand-in database handle that re-runs the same statement under `EXPLAIN (ANALYZE, BUFFERS)`, so the plan cannot drift from the code. Wall-clock is 200 timed runs after 20 warm-up runs. `ANALYZE` ran after the data load.

**How the data was built, and a correction.** The seed refuses to store two identical questions and its templates only make about 1,840 distinct ones, so it **cannot** produce 5,000 rows (the older "5,004 rows" figure in these docs came from an earlier, bigger vocabulary). The script therefore *grows* a seeded database by cloning approved rows (and their tags) with a ` (variant N)` suffix and a later `created_at`. Consequences, stated plainly: the data has the right size, tag spread and department mix, but the clones are near-duplicates of their originals, so keyword and ordering numbers are meaningful while the **duplicate-check numbers are an upper bound**, not a typical case.

Users: a read-only user granted one department (sees about 70% of rows) and the admin (sees all). The 5k database has 4,269 department-restricted rows, the 10k database 8,538.

| Scenario (limit 20) | 5k: p50 / p95 ms | 10k: p50 / p95 ms | 10k: EXPLAIN execution ms (one run) |
|---|---|---|---|
| Newest first (reader) | 3.6 / 15.5 | 3.6 / 5.0 | 7.3 |
| Keyword `cache` (reader) | 3.7 / 5.6 | 5.9 / 7.8 | 3.7 |
| Keyword + tag `technology:react` (reader) | 1.4 / 2.4 | 1.6 / 2.2 | 0.4 |
| Tag `technology:react` only (reader) | 3.7 / 4.8 | 3.6 / 13.1 | 1.2 |
| **Page 1, offset 0 (admin)** | 2.7 / 4.2 | 3.6 / 5.8 | **0.18** |
| **Deep page, offset 9,980 (admin)** | 4.1 / 5.4 | **11.3 / 13.8** | **16.3** |
| Duplicate check (trigram, index forced) | 5.7 / 7.8 | 6.9 / 9.4 | n/a (see caveat above) |

How to read it:
- **Wall-clock is higher than EXPLAIN time** because it includes the round trips, the second `count(*)` statement and the tag lookup that follow. EXPLAIN time is *inside* the database for the page statement only.
- **p99 is not reported in the table because it is noise on this machine**: individual runs spiked to 40 to 60 ms in different scenarios in different runs (a laptop also running Docker). Do not quote a p99 from here. p50 and p95 repeated within a few ms across runs.
- **Single EXPLAIN runs vary** (the keyword statement measured 2.1 ms in one run and 6.2 ms in another). Treat them as an order of magnitude, and use the wall-clock columns to compare.

### The finding that matters: offset paging gets slower the deeper you go

| | Plan | Cost |
|---|---|---|
| Page 1 | `Index Scan using question_created_at_id_idx`: walks the index in order and **stops after 20 rows** | 0.18 ms, 36 buffers |
| Offset 9,980 (10k rows) | `Seq Scan on question` of all 10,000 rows, then `Sort ... external merge Disk: 3424kB`, then `Limit` throws away the first 9,980 | 16.3 ms, spills to disk |

The planner stops using the index once the offset is large because it must produce (and discard) every row before the offset anyway. So the cost of page *N* grows with *N*, even though the page itself is always 20 rows. This is the evidence behind the cursor-pagination decision in `docs/201/T-30-cursor-pagination.md`.

At 5k the same deep offset lands past the end of the data (the admin sees ~5,000 rows) and still costs 4 ms: the full read and sort happen even though no row comes back.

### What this does not show
- One client, no concurrency, warm cache. It says nothing about throughput under load (that is the k6 task, T-44).
- The cloned data is not what real questions look like; do not read the 10k keyword numbers as a forecast for a production bank.
- No index was added. The existing indexes were enough for every scenario except the deep offset, which is a paging-method problem, not a missing index.
