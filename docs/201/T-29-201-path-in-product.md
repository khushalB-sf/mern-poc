# T-29 · Put the 201 path inside the product

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 modules practised:** all of them, in a small way: this task makes the learning path *visible and usable inside the app that is the learning vehicle*. Specific technical practice: 1.7 Migrations (idempotent data migration), 1.14 Testing (tests that stop a document lying), 2.11 CI conventions (PR template).
**Branch:** `feat/T-29-201-path-in-product` (cut from `dev`). **One commit per Zoho subtask.**

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. A section is written *when the decision was made*, before the code that follows it. The last section has questions to answer with no notes.

## The idea in plain words

This repository already teaches the *React to Full Stack 101* path (a "How it works" tab maps each 101 topic to code). The **201** path is the next level: 43 modules across three stages. T-29 does four things so a person can *use* 201 inside the product:

1. **A 201 tab on the How it works page.** Every one of the 43 modules, with an honest status (*Built*, *Partly*, *Planned*, *Not applicable*), where in this code it lives, and what is missing.
2. **A "Learning module" tag category** (1.1 to 3.9) so any interview question can be tagged with the module it assesses, and the question list can filter by it.
3. **About 130 interview questions**, three per module, already tagged, so the bank is useful for 201 on day one.
4. **A pull-request template and an AI log**, because the 201 path also assesses *how you work with an AI assistant* ("you must be able to explain every line you ship").

## A rule for this task: the status table must be true

A page that says "Built" about something that is not built is worse than no page. So:

- Every row's evidence is a **file path in this repository**, and a test checks the path exists. If someone renames a file, the test fails and the page cannot silently lie.
- A row is **Built** only when *every topic of that module* is covered or marked not applicable. If even one topic is missing it is **Partly**, and the note says which.
- The table describes **`dev` as it stands**. Two other tasks (T-28, T-30) are on separate branches and change the truth of some rows (cursor paging for question lists, 10,000-row performance). Those rows say what is true *today*, and the section "Rows that change when T-28 and T-30 merge" lists exactly what to update.

---

## Decision 1: the curriculum is data, kept in one place

### What
One TypeScript catalogue (`apps/api/src/seed/learning201.ts`) lists the 43 modules: a short id (`1.8`), a title, and its stage. Everything else is generated from it: the tags, the migration check, the seeded questions' tags.

### Why
The same list of 43 modules would otherwise be typed in four places (the migration, the seed, the questions and the web page). Four copies drift. One catalogue plus **tests that compare the copies** means a typo fails a test instead of reaching a user.

### Rejected
| Option | Why not |
|---|---|
| Hand-write the 43 tags in the migration only | The seed and the page would then re-type them. |
| Put the catalogue in a shared package both apps import | Heavy for one list; this repo deliberately has no shared package. A test that reads one file from the other is lighter. |

---

## Decision 2: a new tag category needs **no code change**, and we prove it

### What
The "Learning module" category is **data**: one `tag_category` row (`learning-module`) and 43 `tag` rows (`1.1` ... `3.9`).

### Why we are sure no parser or UI change is needed (and how we check)
- The tag *syntax* is `category:value` with a pattern that already allows a hyphen in the category and dots in the value, so `learning-module:1.8` is valid as is.
- `resolveTagGroups` (turns `category:value` into ids) looks the category up in the database; it has no list of known categories.
- The filter bar and the tag picker `map` over whatever categories the API returns; a category with no assigned colour falls back to a neutral dot.

We do not trust that reading. **A test filters the question list by `learning-module:1.8`** through the real API and expects exactly the questions tagged with it. If the assumption were wrong, the test would fail and we would change the parser then, not before.

### Rejected
- A new `learning_module` column or table on `question`: a schema change and a migration for something tags already express.
- A separate "curriculum" page of its own: duplicates the question list's search and filter.

---

## Decision 3: how the data gets into a database (the trap)

There are two kinds of database, and they get data differently:

| Database | How it is created | What it has to receive |
|---|---|---|
| **Fresh** (new clone, tests, e2e) | `migrate` runs, **then** the seed runs | the category and tags, then the questions |
| **Existing** (the one running on your laptop, a deployed one) | already migrated and seeded; the seed **refuses** a non-empty database | the category and tags, then the questions |

### The collision
If a migration inserts the `learning-module` category and the seed *also* does `tagCategory.create` for it, then on a fresh database the seed hits a **unique-constraint error** (the migration already created it). The mistake is easy to make and only shows on a fresh database.

### Decision
1. **The migration is idempotent**: `INSERT ... ON CONFLICT DO NOTHING`. Existing databases get the category and the 43 tags when they next migrate.
2. **The seed uses find-or-create (upsert)** for the category and its tags, so it works whether or not the migration already created them.
3. **Questions need an author, so they cannot be created in a migration** (no user exists yet on a fresh database). They come from a function, `addLearningQuestions(db)`, called by the seed *and* runnable by itself on an existing database (`npm run seed:learning -w @qb/api`). It is **idempotent**: a question whose exact text already exists is skipped. One code path, two entry points.
4. The class of bug is guarded by a test that does exactly the risky thing: runs the real migration-then-seed order on an empty database.

### Rejected
- `ON CONFLICT` in the seed with a raw SQL insert: Prisma's `upsert` does the same thing and stays in the typed client.
- Re-seeding existing databases: the seed refuses on purpose, because it would destroy real data.
- Questions in a migration: would need a fake author row in a migration, which every deployment would then carry.

---

## Decision 4: the seeded questions must not disturb what already works

- **Global, not department-restricted, and already APPROVED**, so every role (including a user with no grants) can see them. A curriculum nobody can read is no curriculum.
- **Appended deterministically.** The seed uses a seeded pseudo-random generator so the demo data is the same every run. If our new questions drew from that generator, every *existing* generated question would change. So they come from a **fixed data array** and are added *after* the generated ones. Nothing that was generated before changes.
- **Appended to the tag categories by position, not inserted.** The seed refers to `CATEGORIES[0]` and `[1]` by index; we append the new category (or handle it separately) so those indexes still mean technology and seniority.
- **Older than everything else** (their `created_at` is before the seed's start date), so they sit at the *bottom* of the default newest-first list instead of burying the demo questions people look for.
- **A fixed author** (an existing author account), not a random one.

---

## Decision 5: the AI rule, made practical

The 201 page ends with one rule: *you must be able to explain every line you ship, with no assistant open*, checked at every module on three random sections of your diff.

- **`.github/pull_request_template.md`** puts that rule in front of every PR author: a checklist, the three sections you can explain, what the AI tool got wrong, how you verified.
- **`docs/ai-log.md`** records **real** things the tool got wrong and what changed so it would not recur. We only write entries that actually happened; an invented log is worse than an empty one.

---


---

## How it was built

### 1. The Learning module tags (API)
- **`apps/api/src/seed/learning201.ts`**: the catalogue. `stage(1, [...titles])` numbers the modules, so the ids (`1.1` ... `3.9`) are generated, not typed.
- **`prisma/migrations/20261202090000_learning_module_tags/migration.sql`**: generated *from the catalogue* by a throwaway script (not typed by hand), so the two cannot disagree. Two inserts, both `ON CONFLICT DO NOTHING`.
- **`seed/learning.ts` `ensureLearningTags`**: find-or-create with `upsert`.
- **`modules/tags/routes.ts`**: the one change to shared code. Tag labels sort as text, which would show the filter as `1.1, 1.10, 1.11 ... 1.16, 1.2`. A numeric-aware sort (`Intl.Collator('en', { numeric: true })`) puts `1.2` before `1.10`. Plain words (`Junior`, `React`) sort exactly as before.

### 2. The 129 questions (API)
- **`seed/learning201.questions.ts`**: plain data, three per module, each written from that module's own topics (for example 1.8 is about two tabs racing, lost updates and isolation levels; 2.9 is about two instances running one nightly job and a 02:30 job at a daylight-saving change). Typographic apostrophes (`’`) are used inside the strings so a quote can never end a string early.
- **`seed/learning.ts` `addLearningQuestions`**: creates each question, its three tags (module, type, seniority) and its audit event **in one transaction**, like a question created through the API. Skips a question whose exact text exists (even a soft-deleted one, so an admin's deletion is respected). Throws a clear message if a needed tag is missing, instead of half-adding.
- **Two entry points, one function**: the seed calls it at the end, and `npm run seed:learning -w @qb/api` calls it on an existing database.

### 3. The 201 tab (web)
- **`path201.ts`**: 43 rows: `{ id, title, status, evidence[], note, tasks[] }`. `EngineeringPanels.tsx` renders them; `HowItWorksPage.tsx` adds the tab; `content.tsx` registers a mind map built from the same rows (counts per stage).
- **Why a status is a word and the symbol is decoration**: someone who cannot see colour or symbols still reads "Partly". The symbol is `aria-hidden`.

### 4. The explain-it-yourself artefacts
- `.github/pull_request_template.md` and `docs/ai-log.md`. The log only holds things that happened.

---

## The tests, and what each one stops

| Test | What it stops |
|---|---|
| Catalogue has 43 modules, ids `1.1` to `3.9` in order | a missing or misnumbered module |
| Migration SQL rows equal the catalogue (values **and** labels) | the migration and the seed disagreeing |
| Migration runs twice and on top of the seed | a non-idempotent migration |
| **Migration first, then the seed, on an empty database** | the collision trap in Decision 3 |
| Seed works even when the migration did not run | the opposite ordering |
| Three questions per module; texts unique; within API limits | an incomplete or invalid curriculum |
| Standalone command: creates all, is idempotent, never resurrects a deleted one, audit event per question, clear error when a tag is missing | a broken or unsafe command for existing databases |
| Every role (including a user with no grants) finds a module's three questions by tag | questions nobody can read |
| `learning-module:9.9` is a clean 400 | a crash on an unknown module |
| `GET /tags` lists the modules in numeric order | `1.10` sorted before `1.2` |
| Web: 201 data equals the API catalogue's titles; every cited file exists; Built needs evidence; every gap names a 201 task | a page that says something false |
| Web: the filter bar offers the new category with no code change | the assumption in Decision 2 |

**Mutation-checked** (we broke the code on purpose): a plain `create` instead of `upsert` fails 3 tests; removing `ON CONFLICT` fails 2; removing the numeric sort fails 1; renaming a cited file, changing a title, dropping a task id, dropping a Built row's evidence and using a task id outside T-28 to T-53 each fail the web data tests.

---

## Rows that change when T-28 and T-30 merge

> **Applied** in the commit that merged `dev` (T-28, T-30) into this branch: rows 1.11 (Built), 2.7, 2.11 and 1.14 were updated as described below.

The 201 table describes `dev` as it stands. These rows are written to be true *today* and need a small edit after the other branches merge (the tests will not force it, so do it in the merge):

| Row | Today (dev) | After the merge |
|---|---|---|
| **1.11 Querying at scale** | Partly: the question list still pages by capped offset | **Built** (T-30: cursor paging, microsecond-safe cursor, tests, measured). Remove `T-30` from its tasks; add `docs/201/T-30-cursor-pagination.md` as evidence |
| **2.7 Performance** | Partly: only about 5,000 rows measured | Still **Partly** (no load test), but the note should say a repeatable 10,000-row harness exists (T-28: `apps/api/perf/perf.ts`, `docs/perf.md`); add them as evidence |
| **2.11 CI/CD** | Partly | Still **Partly**; the note can add that the first GitHub run failed only on a dependency audit that T-28 fixed |
| **1.14 Testing** | Built | Stays **Built**; add `docs/verification.md` as evidence |

---

## Gotchas and things that went wrong

1. **The migration and the seed both create the same row.** On a *fresh* database the migration runs first, so a plain `create` in the seed fails with a unique-constraint error. It never fails on the author's own database (already migrated and seeded). Only a test that does the real order catches it, which is why that test exists.
2. **Numbers sort as text.** `1.10` came before `1.2` in the filter. A database `ORDER BY label` is a text sort. We fixed the sort, not the ids.
3. **The seeded questions would have buried the demo questions.** The default list is newest first. They are given dates *before* every other seeded question so they sit at the bottom, and an automated test asserts it.
4. **Adding questions must not change old ones.** The seed's random-number generator makes the same questions every run. Drawing from it for the new questions would have shifted every generated question after it. They come from a fixed array instead, after everything else.
5. **A Prettier reformat broke my "break the code on purpose" check.** The text I replaced to inject a fault had moved, so nothing was injected and the test "passed". Always check a mutation actually applied before reading the result. (Logged in `docs/ai-log.md`.)
6. **The repo's lint refused my shortcut, correctly.** It bans unsafe raw SQL. My migration test first used `$executeRawUnsafe`; the right tool was the `pg` driver, which also runs the whole multi-statement file in one call.
7. **Applying it to your own database is your call.** The standalone command writes 129 questions into whatever database `DATABASE_URL` points at. It was run on throwaway databases, not on the one running on your machine.

---

## How to verify it yourself

```bash
npm test -w @qb/api -- learning          # 23 tests: catalogue, migration, the collision trap, the command, visibility
npm test -w @qb/web -- path201            # the 201 data and tab, mutation-checked
# the real fresh-database flow, on a throwaway database:
docker compose exec db psql -U qb -d postgres -c "CREATE DATABASE qb_scratch"
DATABASE_URL=postgresql://qb:change-me-locally@localhost:5436/qb_scratch npx prisma migrate deploy   # in apps/api
DATABASE_URL=...qb_scratch npm run seed -w @qb/api                    # prints "learning": 129
DATABASE_URL=...qb_scratch npm run seed:learning -w @qb/api           # "0 added, 129 already there"
# in the app: sign in, Filters > Learning module > 1.8 (three questions); How it works > 201 path
```

---

## Check yourself (answer these with no notes)

1. Why did we need **no parser or UI change** for a new tag category? Which three things did we read to be sure, and which test would have told us we were wrong?
2. Describe the collision a plain `create` in the seed causes. On which kind of database does it happen, and why would the developer never see it on their own machine?
3. What does `ON CONFLICT DO NOTHING` do, and why must the migration be safe to run twice?
4. Why are the 129 questions created by a *function*, not by the migration?
5. Why do the curriculum questions use a fixed array and not the seed's random-number generator?
6. Why are they dated before every other question? What would a user see if they were not?
7. `1.10` sorted before `1.2`. Why, and what did we change (and not change) to fix it?
8. A row is "Built" only when... finish the sentence. Why is it better to have many "Partly" rows than a few optimistic "Built" ones?
9. Name three ways the 201 table is stopped from going stale, and the test that does each.
10. The table is written against `dev`. Which row will change when T-30 merges, and why does no test force you to update it?
11. We broke the code on purpose and a test still passed. What was wrong with the experiment, not the test?
12. Why is `docs/ai-log.md` only allowed to contain things that really happened?

**Where to look to check your answers:** 1, 5, 6 → Decisions 2 and 4; 2, 3, 4 → Decision 3 and "Gotchas" 1; 7 → "How it was built" 1 and "Gotchas" 2; 8, 9 → the status rule at the top and "The tests"; 10 → "Rows that change"; 11 → "Gotchas" 5; 12 → Decision 5.
