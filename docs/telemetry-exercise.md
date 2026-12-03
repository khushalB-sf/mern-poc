# Exercise: find the slow request from telemetry alone

**Time:** 30 to 45 minutes. **You need:** `docs/telemetry/exercise-spans.csv` (real telemetry, below) and either `sqlite3` (offline, this page runs end to end) or an Application Insights workspace (the KQL versions: **not run live**, see `docs/observability.md` section 4).

## The situation

Someone reports: *"the question search is slow, sometimes. The reference on my screen was `afea175bb1790343e23842bc0fbe4ceb`."* You have no access to the machine, only telemetry. Find out **which requests are slow, which step of them is slow, and what they have in common**, without guessing first.

## The data

`docs/telemetry/exercise-spans.csv`: **1,441 rows** captured from the built API (plain `node`, `TELEMETRY=azure`) sending to a fake ingestion endpoint on a laptop, over a **100,000-row** table, **126 workload requests** plus one readiness probe made by the starter. Columns are the Application Insights ones: `itemType` (request or dependency), `name`, `operation_Id` (the trace id), `id`, `operation_ParentId`, `duration_ms`, `success`, `resultCode`, `type`, `target`, `data` (the SQL, shortened to 100 characters), `customDimensions` (our span attributes, as JSON).

Make it again with `npm run telemetry-exercise -w @qb/api` (builds the API, makes a scratch database `qb_teleex_<time>`, drops it afterwards). It will give **different milliseconds**; the test `apps/api/test/telemetry.exercise.test.ts` checks the answer key below against the committed file, so regenerate **and** re-check the numbers together.

## Load it (offline)

```sh
cd docs/telemetry
sqlite3 :memory:
.mode csv
.import --csv exercise-spans.csv spans
.mode column
.headers on
```

## The questions

1. Which **route** is slowest on average, and how many requests did each get?
2. That route did very different things. Split it by what the **search span recorded** (`qb.search.has_keyword`, `qb.search.total`). Which group is slow?
3. Open **the trace the user quoted**. Which **step** took the time? Which statement is it?
4. Is it the same step in the *other* slow requests? How much of each request is that one statement?
5. What would you check next, and what would you **not** conclude yet?

Try each before reading on.

## Queries that were run (sqlite3 3.51, on the committed file)

**Q1: by route** (probes excluded)

```sql
SELECT name, count(*) AS n, round(avg(CAST(duration_ms AS REAL)),1) AS avg_ms, max(CAST(duration_ms AS REAL)) AS max_ms
FROM spans WHERE itemType='request' AND name NOT LIKE 'GET /api/health%' GROUP BY name ORDER BY avg_ms DESC;
```
```
name                    n   avg_ms  max_ms
GET /api/questions      80  18.7    88.8
GET /api/departments    16  7.7     39.07
GET /api/tags           14  5.8     9.37
GET /api/questions/:id  16  4.7     6.36
```

**Q2: the same route, split by the custom span's attributes**

```sql
SELECT json_extract(s.customDimensions,'$."qb.search.has_keyword"') AS has_keyword,
       json_extract(s.customDimensions,'$."qb.search.total"') AS total,
       count(*) AS n, round(avg(CAST(r.duration_ms AS REAL)),1) AS avg_ms,
       min(CAST(r.duration_ms AS REAL)) AS min_ms, max(CAST(r.duration_ms AS REAL)) AS max_ms
FROM spans r JOIN spans s ON s.operation_Id=r.operation_Id AND s.name='questions.search'
WHERE r.itemType='request' GROUP BY 1,2 ORDER BY avg_ms DESC;
```
```
has_keyword  total   n   avg_ms  min_ms  max_ms
true         20000   6   76.0    68.35   88.8
false        100000  29  18.9    14.98   56.44
true         400     45  11.0    8.68    19.13
```

**Q3: the trace the user quoted** (`afea175b…`, without the pool-connection rows)

```sql
SELECT itemType, name, CAST(duration_ms AS REAL) AS ms, substr(data,1,46) AS statement, id, operation_ParentId AS parent
FROM spans WHERE operation_Id='afea175bb1790343e23842bc0fbe4ceb' AND name NOT LIKE 'pg-pool%'
ORDER BY time, CAST(duration_ms AS REAL) DESC;
```
```
request     GET /api/questions            69.51
dependency  questions.search              66.82   (child of the request)
dependency  pg.query:WITH …               65.43   WITH hits AS MATERIALIZED ( SELECT q.*, ts_ra…   (child of questions.search)
dependency  pg.query:SELECT …             9.67    SELECT count(*) AS n FROM question q WHERE ((q…  (child of questions.search)
dependency  pg.query:SELECT …             0.79    SELECT qt.question_id … (the tags of the page)
dependency  pg.query:SELECT …             0.66 and 0.48   (the user and the session lookups of the sign-in check)
```

## Answer key

1. **`GET /api/questions`**: 80 requests, 18.7 ms on average, worst case 88.8 ms. The other routes are 5 to 8 ms (one `departments` outlier of 39 ms is a single cold call).
2. The route is three different things. **Keyword searches whose result is huge (`has_keyword = true`, `total = 20000`) are the slow group: 6 requests, 76.0 ms on average, and they are the six slowest requests of the whole file.** Keyword searches with a small result (`total = 400`): 45 requests, 11.0 ms (the broad ones are about 7 times slower). Plain lists (`total = 100000`, no keyword): 29 requests, 18.9 ms (slower than a narrow search because of the `count(*)`, but nowhere near the broad one).
3. **The statement `WITH hits AS MATERIALIZED (SELECT q.*, ts_rank(…`: 65.4 ms of the request's 69.5 ms.** The `count(*)` is 9.7 ms; everything else is under 1 ms. The span tree is the request, then `questions.search`, then the statements: the parent ids show it.
4. Yes: in all six broad searches the longest statement is that ranking query, and it is **at least 90 % of the request** (the test asserts it). The common thing is in the custom attributes, not in the URL: a **keyword that matches a fifth of the table**.
5. **Next:** `EXPLAIN (ANALYZE, BUFFERS)` of that statement on a copy of the data, to see *why* (the search ranks every one of the 20,000 matches before it can return page one). **Do not conclude yet** that "search is slow": 45 of 51 keyword searches were fast. And do not conclude from this file what it costs in production: one laptop, one client, a warm cache, a fake endpoint. Options to evaluate afterwards (not decided here): a minimum keyword specificity, a cap on how many matches are ranked, caching the broad terms. Measure before choosing.

## A thing that went wrong while making this data (kept because it teaches)

The first version of the data had **no rows in the `department` table**. Every plain list then took about 250 ms instead of 0.2 ms, and the telemetry said so clearly: the slow statement was the page query itself. `EXPLAIN` on a copy showed why: with an empty table the planner expected *one* row, and chose to scan and sort all 100,000 questions instead of walking the newest-first index; with five departments the same query ran in 0.17 ms. The telemetry found *where*; it took `EXPLAIN` to find *why*; and the *why* was in the test data. Check your data before you believe a number. (Production databases with departments are not affected; a brand-new deployment with 100,000 questions and no department yet would be.)

## The same questions in KQL (not run against a live workspace)

Queries 1 to 4 in `docs/observability.md` section 4 are these questions. To use them you need telemetry in a workspace (`TELEMETRY=azure`) and to replace the example operation id with the one you were given.

## A second thing that went wrong (the capture had a hole)

An early capture had **one request missing** out of 126 (79 requests to `GET /api/questions` instead of 80). The likely cause is **my fake ingestion endpoint**, which answered every batch with "0 received, 0 accepted", which the exporter can read as a partial failure (not proved: after the fake was made to answer with the true counts the hole did not come back in the one run made, which is evidence, not proof). The generator now **checks that every request it sent is in the capture** and stops with the missing indexes if not. A telemetry file you cannot account for is not evidence.
