# Spike: Postgres row-level security (RLS) behind the visibility rule

**Date:** 2026-12-02 · **Ticket:** T-34 subtask 4 · **Status:** experiment only. Nothing here is enabled in the product.
**Reproduce:** `npm run rls-spike -w @qb/api` (needs `DATABASE_URL` for the server; it makes one scratch database and three scratch roles named `qb_rlsspike_<time>…` and drops them all at the end; the numbers below are from one run on a laptop with Postgres 17 in Docker, so compare the columns with each other, not with a capacity claim).

## Verdict

**Keep RLS deferred (ADR-005 stands). Do not enable it now.** It is not that it cannot work: with its own role and an identity on every request it gave **exactly the same answer as our rule for all 150 users (0 mismatches)**. It is that, measured, it costs more than the protection it adds, and it adds a new way to leak.

| | Finding | Evidence below |
|---|---|---|
| 1 | It enforces **nothing** for the database user the API connects as today (a superuser, and the owner of every table). Turning it on would look like protection and be none. The API would need a second, ordinary role. | section 1 |
| 2 | It is a **second copy of the rule, in SQL**. They stay equal only because the equivalence check exists. | section 2 |
| 3 | The identity has to be set **per request, inside a transaction**. Do it wrong once (the session-level form) and one user's identity leaks into the next request on that connection. | section 3 |
| 4 | **Keyword search became 10 to 50 times slower** (USER: 1.1 ms to 55 ms at the 50th percentile, 50 times; AUTHOR 13 times; REVIEWER and ADMIN about 10 times; 10,000 rows). The plan changes from a bitmap scan of the search index to a **sequential scan of all 10,000 rows**. The list page went from about 2.5 ms to about 7 ms. | section 4 |
| 5 | A missing write policy does not error: an `UPDATE` matched **0 rows, silently**. | section 3 |

When it would be worth revisiting: a compliance requirement for a second enforcement layer, or a second service that reads the question table without going through `question.repo.ts`. Before that, the search plan above has to be understood and fixed, because as measured it is the blocker.

**What it changed for ADR-005:** the old reason for deferring was "the failure mode is hard to debug". That was the weaker reason. The real ones are the superuser bypass (1), the duplicated rule (2), and the search plan (4); they are now measured, not guessed.

## What was measured

Scratch database `qb_rlsspike_1796220162439`: 9800 live questions of 10,000 rows, 25 departments (2 deleted), 150 users, Postgres 17.12 (Debian 17.12-1.pgdg13+1).

## 1. Does RLS enforce anything for the role we connect as?

| Connecting as | Rows it can count (of 9800 live) |
|---|---|
| the migration/connection role today (`qb`, superuser: true), RLS on, set to a plain USER | **10000** |
| a non-superuser table OWNER, RLS on (no FORCE), set to a plain USER | **10000** |
| the same owner after `FORCE ROW LEVEL SECURITY` | **1960** |
| a non-owner, non-superuser role (`app`), set to a plain USER | **1960** |
| the same `app` role with no identity set (the policy must fail CLOSED) | **0** |

A superuser, and a table owner without `FORCE`, **bypass RLS entirely**: switching it on while the API connects as the database's first user (which is what `compose.yaml` does) would enforce nothing and look like it did. The API would need its own role.

## 2. Is the policy the same rule as the application's?

150 users, every role: the number of questions the application's own rule lets them see, against the number RLS alone lets them see. **Mismatches: 0.**

The policy had to be written a second time, in SQL, by hand (see `POLICY` in this file). The two stay equal only because this check exists; change one and not the other and this is where it shows.

## 3. How the database learns who is asking

One connection shared by everyone (a pool of size 1), two users taking turns:

| Step | Rows seen |
|---|---|
| admin, identity set transaction-locally (`set_config(..., true)`) | 9800 |
| a plain USER next, on the same connection | 1960 |
| a request that forgot to set an identity, right after | **0** (fails closed: the setting vanished at COMMIT) |
| after one request used the SESSION-level form (`set_config(..., false)`), a request that forgot to set one | **9800** (the previous admin's identity leaked into it) |

Only the transaction-local form is safe, and it needs a transaction on **every** request (Prisma: an interactive `$transaction`). A single code path that forgets it is not a bug that fails a test by accident: it is a cross-user leak that returns data.

### A pitfall that does not announce itself: writes

With RLS on and a policy only for `SELECT`, an `UPDATE` by an admin affected **0 rows, with no error**. RLS denies by default per command, so every write (and `SELECT … FOR UPDATE`, which our row locks use) needs its own policy, and a missing one looks like "nothing matched".

## 4. What it costs

Wall clock of the real `searchQuestions` (one page of 20; and a keyword search), 150 runs after 20 warm-up runs, ms at the 50th / 95th percentile. Same machine, one client, warm cache: the numbers are for comparing the rows with each other, not for a capacity claim.

| Role | Query | App rule only (today) | RLS only (identity set, app rule neutralised) | Both (defence in depth) |
|---|---|---|---|---|
| USER | page | 2.57 / 4.82 | 7.29 / 9.46 | 22.33 / 26.07 |
| USER | search | 1.11 / 1.61 | 55.22 / 62.81 | 61.97 / 71.00 |
| AUTHOR | page | 2.98 / 3.77 | 9.86 / 12.49 | 24.79 / 28.22 |
| AUTHOR | search | 8.16 / 11.33 | 103.98 / 118.21 | 110.87 / 125.39 |
| REVIEWER | page | 3.19 / 3.77 | 9.25 / 10.89 | 23.94 / 27.48 |
| REVIEWER | search | 12.89 / 16.15 | 129.05 / 141.48 | 136.04 / 154.21 |
| ADMIN | page | 2.20 / 3.06 | 7.63 / 10.37 | 7.63 / 9.45 |
| ADMIN | search | 12.69 / 14.23 | 125.00 / 141.60 | 124.08 / 134.37 |

**The price of carrying identity, per request, with nothing else in it** (`SELECT 1`, 150 runs, local socket): 0.45 ms plain, 1.36 ms inside a transaction that first sets the identity (`BEGIN`, `set_config`, the query, `COMMIT`: four round trips instead of one). Against a database on another host the difference is roughly three extra network round trips.

### The plans (EXPLAIN ANALYZE, BUFFERS)

**USER page, app rule only**

```
Limit  (cost=0.58..480.73 rows=21 width=253) (actual time=0.060..0.153 rows=21 loops=1)
  Buffers: shared hit=60
  ->  Nested Loop Left Join  (cost=0.58..86588.24 rows=3787 width=253) (actual time=0.059..0.151 rows=21 loops=1)
        Join Filter: (c.id = q.department_id)
        Rows Removed by Join Filter: 525
        Buffers: shared hit=60
        ->  Nested Loop Left Join  (cost=0.58..85189.76 rows=3787 width=182) (actual time=0.043..0.083 rows=21 loops=1)
              Buffers: shared hit=59
              ->  Nested Loop  (cost=0.43..84559.63 rows=3787 width=174) (actual time=0.042..0.077 rows=21 loops=1)
                    Buffers: shared hit=59
                    ->  Nested Loop Anti Join  (cost=0.29..83930.04 rows=3787 width=166) (actual time=0.034..0.057 rows=21 loops=1)
                          Join Filter: (dc.id = q.department_id)
                          Rows Removed by Join Filter: 42
                          Buffers: shared hit=17
                          ->  Index Scan using question_created_at_id_idx on question q  (cost=0.29..83805.31 rows=4116 width=166) (actual time=0.028..0.044 rows=21 loops=1)
                                Filter: ((deleted_at IS NULL) AND (status = 'APPROVED'::"QuestionStatus") AND ((department_id IS NULL) OR (ANY (department_id = (hashed SubPlan 2).col1))))
                                Rows Removed by Filter: 89
                                Buffers: shared hit=16
                                SubPlan 2
                                  ->  Bitmap Heap Scan on department_grant g  (cost=4.31..10.58 rows=5 width=16) (actual time=0.009..0.012 rows=5 loops=1)
                                        Recheck Cond: (user_id = '0801ebc7-2fbf-428c-8cc6-b84ed0f916ef'::uuid)
                                        Heap Blocks: exact=4
Planning Time: 0.485 ms
Execution Time: 0.185 ms
```

**USER page, RLS only**

```
Limit  (cost=0.58..2275.63 rows=21 width=253) (actual time=0.046..0.159 rows=21 loops=1)
  Buffers: shared hit=61
  ->  Nested Loop Left Join  (cost=0.58..98044.65 rows=905 width=253) (actual time=0.045..0.157 rows=21 loops=1)
        Join Filter: (c.id = q.department_id)
        Rows Removed by Join Filter: 525
        Buffers: shared hit=61
        ->  Nested Loop Left Join  (cost=0.58..97709.47 rows=905 width=182) (actual time=0.034..0.094 rows=21 loops=1)
              Buffers: shared hit=60
              ->  Nested Loop  (cost=0.43..97547.66 rows=905 width=174) (actual time=0.033..0.088 rows=21 loops=1)
                    Buffers: shared hit=60
                    ->  Nested Loop Anti Join  (cost=0.29..97386.08 rows=905 width=166) (actual time=0.030..0.073 rows=21 loops=1)
                          Join Filter: (dc.id = q.department_id)
                          Rows Removed by Join Filter: 42
                          Buffers: shared hit=18
                          ->  Index Scan using question_created_at_id_idx on question q  (cost=0.29..97355.31 rows=984 width=166) (actual time=0.027..0.063 rows=21 loops=1)
                                Filter: ((deleted_at IS NULL) AND (deleted_at IS NULL) AND (NULLIF(current_setting('app.role'::text, true), ''::text) IS NOT NULL) AND (NOT (ANY (department_id = (hashed SubPlan 2).col1))) AND ((current_setting('app.role'::text, true) = 'ADMIN'::text) OR (((department_id IS NULL) OR (ANY (department_id = (hashed SubPlan 4).col1))) AND ((current_setting('app.role'::text, true) = 'REVIEWER'::text) OR (status = 'APPROVED'::"QuestionStatus") OR ((current_setting('app.role'::text, true) = 'AUTHOR'::text) AND (author_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid))))))
                                Rows Removed by Filter: 89
                                Buffers: shared hit=17
                                SubPlan 2
                                  ->  Seq Scan on department dc_1  (cost=0.00..1.25 rows=2 width=16) (actual time=0.004..0.004 rows=2 loops=1)
                                        Filter: (deleted_at IS NOT NULL)
                                        Rows Removed by Filter: 23
Planning Time: 0.371 ms
Execution Time: 0.189 ms
```

**USER page, both**

```
Limit  (cost=0.29..21026.42 rows=21 width=253) (actual time=0.085..0.425 rows=21 loops=1)
  Buffers: shared hit=23
  ->  Nested Loop Left Join  (cost=0.29..181225.52 rows=181 width=253) (actual time=0.085..0.423 rows=21 loops=1)
        Join Filter: (c.id = q.department_id)
        Rows Removed by Join Filter: 525
        Buffers: shared hit=23
        ->  Nested Loop Left Join  (cost=0.29..181157.50 rows=181 width=182) (actual time=0.075..0.361 rows=21 loops=1)
              Join Filter: (rv.id = q.reviewed_by_id)
              Rows Removed by Join Filter: 3150
              Buffers: shared hit=22
              ->  Nested Loop  (cost=0.29..180746.38 rows=181 width=174) (actual time=0.037..0.089 rows=21 loops=1)
                    Join Filter: (u.id = q.author_id)
                    Rows Removed by Join Filter: 42
                    Buffers: shared hit=20
                    ->  Nested Loop Anti Join  (cost=0.29..180337.47 rows=181 width=166) (actual time=0.034..0.077 rows=21 loops=1)
                          Join Filter: (dc.id = q.department_id)
                          Rows Removed by Join Filter: 42
                          Buffers: shared hit=18
                          ->  Index Scan using question_created_at_id_idx on question q  (cost=0.29..180330.31 rows=197 width=166) (actual time=0.029..0.067 rows=21 loops=1)
                                Filter: ((deleted_at IS NULL) AND (deleted_at IS NULL) AND (NULLIF(current_setting('app.role'::text, true), ''::text) IS NOT NULL) AND (NOT (ANY (department_id = (hashed SubPlan 4).col1))) AND ((current_setting('app.role'::text, true) = 'ADMIN'::text) OR (((department_id IS NULL) OR (ANY (department_id = (hashed SubPlan 6).col1))) AND ((current_setting('app.role'::text, true) = 'REVIEWER'::text) OR (status = 'APPROVED'::"QuestionStatus") OR ((current_setting('app.role'::text, true) = 'AUTHOR'::text) AND (author_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid))))) AND (status = 'APPROVED'::"QuestionStatus") AND ((department_id IS NULL) OR (ANY (department_id = (hashed SubPlan 2).col1))))
                                Rows Removed by Filter: 89
                                Buffers: shared hit=17
Planning Time: 0.294 ms
Execution Time: 0.456 ms
```

**USER search, app rule only**

```
Limit  (cost=13119.50..13119.55 rows=21 width=279) (actual time=0.597..0.599 rows=0 loops=1)
  Buffers: shared hit=209
  CTE hits
    ->  Nested Loop Anti Join  (cost=108.27..13057.78 rows=757 width=178) (actual time=0.591..0.592 rows=0 loops=1)
          Join Filter: (dc.id = q_1.department_id)
          Buffers: shared hit=209
          ->  Bitmap Heap Scan on question q_1  (cost=108.27..12645.77 rows=823 width=174) (actual time=0.591..0.591 rows=0 loops=1)
                Recheck Cond: (((setweight(to_tsvector('english'::regconfig, text), 'A'::"char") || setweight(to_tsvector('english'::regconfig, answer_notes), 'B'::"char")) @@ '''transact'''::tsquery) AND (status = 'APPROVED'::"QuestionStatus"))
                Filter: ((deleted_at IS NULL) AND ((department_id IS NULL) OR (ANY (department_id = (hashed SubPlan 2).col1))))
                Rows Removed by Filter: 1000
                Heap Blocks: exact=193
                Buffers: shared hit=209
                ->  BitmapAnd  (cost=108.27..108.27 rows=1400 width=0) (actual time=0.257..0.257 rows=0 loops=1)
                      Buffers: shared hit=10
                      ->  Bitmap Index Scan on question_search_idx  (cost=0.00..22.82 rows=2000 width=0) (actual time=0.126..0.126 rows=2000 loops=1)
                            Index Cond: ((setweight(to_tsvector('english'::regconfig, text), 'A'::"char") || setweight(to_tsvector('english'::regconfig, answer_notes), 'B'::"char")) @@ '''transact'''::tsquery)
                            Buffers: shared hit=3
                      ->  Bitmap Index Scan on question_status_idx  (cost=0.00..84.78 rows=7000 width=0) (actual time=0.126..0.126 rows=7000 loops=1)
                            Index Cond: (status = 'APPROVED'::"QuestionStatus")
                            Buffers: shared hit=7
                SubPlan 2
                  ->  Bitmap Heap Scan on department_grant g  (cost=4.31..10.58 rows=5 width=16) (actual time=0.005..0.008 rows=5 loops=1)
Planning Time: 0.427 ms
Execution Time: 0.645 ms
```

**USER search, RLS only**

```
Limit  (cost=102040.74..102040.80 rows=21 width=279) (actual time=27.544..27.547 rows=0 loops=1)
  Buffers: shared hit=200
  CTE hits
    ->  Nested Loop Anti Join  (cost=0.00..102017.47 rows=181 width=178) (actual time=11.449..11.450 rows=0 loops=1)
          Join Filter: (dc_1.id = q_1.department_id)
          Buffers: shared hit=200
          ->  Seq Scan on question q_1  (cost=0.00..101918.00 rows=197 width=174) (actual time=11.449..11.449 rows=0 loops=1)
                Filter: ((deleted_at IS NULL) AND (deleted_at IS NULL) AND (NULLIF(current_setting('app.role'::text, true), ''::text) IS NOT NULL) AND (NOT (ANY (department_id = (hashed SubPlan 2).col1))) AND ((current_setting('app.role'::text, true) = 'ADMIN'::text) OR (((department_id IS NULL) OR (ANY (department_id = (hashed SubPlan 4).col1))) AND ((current_setting('app.role'::text, true) = 'REVIEWER'::text) OR (status = 'APPROVED'::"QuestionStatus") OR ((current_setting('app.role'::text, true) = 'AUTHOR'::text) AND (author_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid))))) AND ((setweight(to_tsvector('english'::regconfig, text), 'A'::"char") || setweight(to_tsvector('english'::regconfig, answer_notes), 'B'::"char")) @@ '''transact'''::tsquery))
                Rows Removed by Filter: 10000
                Buffers: shared hit=200
                SubPlan 2
                  ->  Seq Scan on department dc  (cost=0.00..1.25 rows=2 width=16) (actual time=0.062..0.062 rows=2 loops=1)
                        Filter: (deleted_at IS NOT NULL)
                        Rows Removed by Filter: 23
                        Buffers: shared hit=1
                SubPlan 4
                  ->  Bitmap Heap Scan on department_grant g  (cost=4.32..10.64 rows=5 width=16) (actual time=0.012..0.016 rows=5 loops=1)
                        Recheck Cond: (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)
                        Heap Blocks: exact=4
                        Buffers: shared hit=6
                        ->  Bitmap Index Scan on department_grant_pkey  (cost=0.00..4.32 rows=5 width=0) (actual time=0.005..0.006 rows=5 loops=1)
                              Index Cond: (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)
Planning Time: 0.270 ms
Execution Time: 28.972 ms
```

**USER search, both**

```
Limit  (cost=184924.08..184924.13 rows=21 width=279) (actual time=31.304..31.307 rows=0 loops=1)
  Buffers: shared hit=200
  CTE hits
    ->  Nested Loop Anti Join  (cost=0.00..184913.79 rows=36 width=178) (actual time=11.029..11.030 rows=0 loops=1)
          Join Filter: (dc_1.id = q_1.department_id)
          Buffers: shared hit=200
          ->  Seq Scan on question q_1  (cost=0.00..184893.00 rows=39 width=174) (actual time=11.028..11.029 rows=0 loops=1)
                Filter: ((deleted_at IS NULL) AND (deleted_at IS NULL) AND (NULLIF(current_setting('app.role'::text, true), ''::text) IS NOT NULL) AND (NOT (ANY (department_id = (hashed SubPlan 4).col1))) AND ((current_setting('app.role'::text, true) = 'ADMIN'::text) OR (((department_id IS NULL) OR (ANY (department_id = (hashed SubPlan 6).col1))) AND ((current_setting('app.role'::text, true) = 'REVIEWER'::text) OR (status = 'APPROVED'::"QuestionStatus") OR ((current_setting('app.role'::text, true) = 'AUTHOR'::text) AND (author_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid))))) AND (status = 'APPROVED'::"QuestionStatus") AND ((setweight(to_tsvector('english'::regconfig, text), 'A'::"char") || setweight(to_tsvector('english'::regconfig, answer_notes), 'B'::"char")) @@ '''transact'''::tsquery) AND ((department_id IS NULL) OR (ANY (department_id = (hashed SubPlan 2).col1))))
                Rows Removed by Filter: 10000
                Buffers: shared hit=200
                SubPlan 4
                  ->  Seq Scan on department dc  (cost=0.00..1.25 rows=2 width=16) (actual time=0.079..0.080 rows=2 loops=1)
                        Filter: (deleted_at IS NOT NULL)
                        Rows Removed by Filter: 23
                        Buffers: shared hit=1
                SubPlan 6
                  ->  Bitmap Heap Scan on department_grant g_1  (cost=4.32..10.64 rows=5 width=16) (actual time=0.015..0.018 rows=5 loops=1)
                        Recheck Cond: (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)
                        Heap Blocks: exact=4
                        Buffers: shared hit=6
                        ->  Bitmap Index Scan on department_grant_pkey  (cost=0.00..4.32 rows=5 width=0) (actual time=0.009..0.009 rows=5 loops=1)
                              Index Cond: (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)
Planning Time: 0.303 ms
Execution Time: 33.464 ms
```


## Reading the numbers honestly

- The page query itself, as `EXPLAIN ANALYZE` shows it, runs in about 0.2 to 0.5 ms in all three variants. The extra time in the wall-clock **page** rows comes from the *other* statement in `searchQuestions`, the one that counts the total, whose plan this spike did not capture. I have not proved that cause; it is the statement the plans do not show.
- For **search**, the plan is the explanation: with the application's rule the planner uses the full-text index (a bitmap scan, 1,000 rows removed by the filter after it); with RLS it scans the whole table (`Seq Scan on question`, 10,000 rows removed). The documented reason is that Postgres applies a row-security policy *before* any operator in the user's query that is not marked leakproof, so it cannot narrow by the search index first. I observed the effect, not the cause in the planner's source.
- "Both" (our rule and RLS together, which is what defence in depth would be) is never faster than RLS alone, and is the slowest for the list page.
