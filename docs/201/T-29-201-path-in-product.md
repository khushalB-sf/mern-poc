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

## What changes, file by file (filled in as each part lands)

See the sections below, one per subtask.
