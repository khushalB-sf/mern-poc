# T-28 · Close the gaps the repo already admits

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 modules practised:** 2.11 CI/CD, 2.7 Performance, 1.14 Testing (and honest documentation).
**Branch:** `feat/T-28-close-the-gaps` (cut from `dev`). **One commit per subtask**, so `git log` reads like the plan.

> How to read this file: each section is one subtask. Every section answers **What** (what changed), **Why** (the problem it solves), **How** (the steps, so you can repeat them), and ends with **Gotchas**. The "Check yourself" questions at the bottom are the ones you should be able to answer with no notes.

## Starting point (measured on `dev` before any change)

| Check | Result |
|---|---|
| `npm run lint` | clean |
| `npm run typecheck` | clean |
| `npm test -w @qb/api` | 30 files, **628 passed, 1 skipped** |
| `npm test -w @qb/web` | 27 files, **242 passed** |
| GitHub Actions, first ever run (push to `main`) | **red**, only the step "Dependency audit (critical)" failed |

Write a baseline like this down **before** you change anything. Without it, you cannot tell a regression you caused from a failure that was already there.

---

## 1. Run CI on GitHub for the first time and fix what breaks

### What
CI had been written and checked by hand on a laptop but had **never run on GitHub**. It ran for the first time when `main` was pushed. Every step passed except one: `npm audit --omit=dev --audit-level=critical`.

The failing advisory was `cross-spawn` 7.0.0 to 7.0.6 (command injection on Windows when spawning `.bat` files), rated **critical**. We changed one thing: `package-lock.json` now resolves `cross-spawn` to **7.1.2**.

### Why
A CI check that is red teaches everyone to ignore CI. The gate is deliberately set to fail only on **critical** findings, so this one critical advisory was the whole reason the pipeline was red.

`cross-spawn` is not a library we call. It arrives through the dev tool Stryker (mutation testing) via `execa`. It never ships in the production image, and the Windows-only attack does not apply to a Linux container. We fixed it anyway: the fix was free and non-breaking, and a green gate is only useful if it stays green.

### How
```bash
npm audit --omit=dev --audit-level=critical   # reproduce the CI failure locally first
npm audit fix                                  # NOT --force
git diff --stat                                # expect: package-lock.json only, a few lines
npm audit --omit=dev --audit-level=critical; echo $?   # 0 means the gate passes
```

### Decision: `npm audit fix`, not `npm audit fix --force`
`--force` is allowed to make **breaking** upgrades. The audit report offered it for the six *high* findings (`prisma`, `react-router`, ...), and those would have changed pinned versions of core dependencies. We did **not** take that:

| Option | Verdict |
|---|---|
| `npm audit fix` (lockfile bump of a transitive dependency) | **Chosen.** Smallest change that turns the gate green. |
| `npm audit fix --force` | Rejected. Bumps pinned `prisma` and `react-router`; a dependency upgrade is its own task with its own testing. |
| Lower the gate to ignore everything | Rejected. Hides real problems; the gate is the point. |
| Add an `overrides` entry in `package.json` | Rejected. Needless when a plain lockfile refresh already resolves it. |

### Known and accepted: 6 *high* advisories remain
They do not fail the gate (it is critical-only), and each is explained rather than ignored:

| Package | Advisory | Why it does not hurt us today |
|---|---|---|
| `prisma` → `@prisma/config` → `deepmerge-ts`, `effect`, `mysql2` | stack exhaustion, ReDoS, MySQL auth downgrade | Prisma **CLI** (build/migrate time) only. We use PostgreSQL; `mysql2` is never loaded at runtime. A patch release (7.10.1) exists but is outside our exact pin. |
| `react-router` 8.0.0 to 8.5.0 | DoS and prototype pollution in **server-side rendering** | We ship a client-only single-page app (no SSR). |

Follow-up (not part of T-28): bump `prisma` to 7.10.1 and `react-router` to 8.5.3 as a dedicated dependency-upgrade task, with the full test suite.

### Gotchas
- `npm audit ... | tail` hides the exit code. Check `$?` (or run without a pipe) when you test a gate.
- CI runs on `main`/`dev` pushes. This branch's fix only reaches `main` after it is merged, so the badge stays red until then.

---

## 2. Run performance at 10,000 rows and re-measure the duplicate check

### What
- New script `apps/api/perf/perf.ts` (`npm run perf -w @qb/api`): measures the app's **real** search and duplicate-check functions and prints EXPLAIN time plus p50/p95/p99 wall-clock.
- `docs/perf.md` has a new section with 5,000 and 10,000 row results and the plans behind them.
- It found two things nobody had written down: **the seed cannot build more than about 1,840 questions** (so the old "5,004 rows" figures were from an older, bigger vocabulary), and **offset paging gets slower with depth** (the evidence T-30 needs).

### Why
"It is fast" is not a measurement. `docs/perf.md` only had one warm run at 5k rows and an explicit "not measured at 10k". 201 module 2.7 says *measure, change one thing, measure again*; this subtask is the first "measure".

### How
1. **A scratch database, never real data.** `qb_perf5k` and `qb_perf10k` are created next to `qb`, migrated and seeded. The script refuses to run on a database whose name does not contain `_perf`, so a typo cannot point it at real data. (It stopped *me* once: I had named the databases so that my own first version of the check rejected them. That is the guard working.)
2. **Grow the table.** The seed refuses duplicate texts and runs out of vocabulary at ~1,840 rows. `--grow=N` clones approved rows plus their tags (with a ` (variant N)` suffix) until the table has N rows, then runs `ANALYZE`.
3. **Measure the real code, not a copy of its SQL.** `searchQuestions(db, actor, filters)` receives a database handle. The script passes a stand-in handle whose `$queryRaw` re-runs the same statement prefixed with `EXPLAIN (ANALYZE, BUFFERS)`. The plan therefore belongs to the statement the API really sends, and it cannot drift from the code.
4. **Two kinds of number.** EXPLAIN time = how long the statement took *inside Postgres*. Wall-clock p50/p95 = how long the whole function took (round trips, the second `count(*)` query, tag lookup). They answer different questions; never mix them in one comparison.

### Decisions and rejected alternatives
| Decision | Rejected | Why |
|---|---|---|
| Grow by cloning rows in SQL | Make the seed produce more distinct questions | The seed's "no duplicate texts" rule is deliberate and tested. Changing the seed to feed a benchmark would change demo data for everyone. |
| Revert my own `--count=N` seed flag | Keep it | It looked useful but did nothing above ~1,840 questions: a flag that silently does not do what it says is worse than no flag. |
| Report p50 and p95; do not quote p99 | Quote p99 | On a laptop also running Docker, single p99 runs spiked to 40 to 60 ms in *different* scenarios in different runs. That is noise, not signal. |
| Run `ANALYZE` after loading | Skip it | Without statistics the planner guesses row counts from an empty table and picks different (meaningless) plans. |
| Put the script in `apps/api/perf/` and add it to `tsconfig.json` `include` | Put it in `src/` | `src/` is what gets built into the production image; a benchmark has no business in production. Listing it in `include` keeps it typechecked. |

### Result in one paragraph
Everything except one case stayed in single-digit milliseconds at 10,000 rows. The exception is a **deep page**: `offset 9980` costs 11.3 ms p50 (vs 3.6 ms for page 1) and 16.3 ms inside Postgres, because the planner abandons the index, reads all 10,000 rows, sorts them (spilling 3.4 MB to disk) and then throws 9,980 of them away. That is the textbook reason not to use deep `OFFSET`, and it now has a number attached.

### Gotchas
- A single `EXPLAIN` run is one sample. The same keyword statement measured 2.1 ms in one run and 6.2 ms in another. Compare with p50 over many runs.
- Cloned rows are near-duplicates of each other, so the **duplicate-check** time is an upper bound. Say so whenever you quote it.
- At 5,000 rows the "deep page" (offset 9,980) is *past the end* of the data and still costs ~4 ms: the database does the full read and sort even though no row comes back.
- `Promise.all` runs the page query and the count query at the same time; the stand-in handle returns an empty array for the count (it has no `ORDER BY`), which is why the script only explains the page query.

### Duplicate check (the `enable_seqscan = off` decision, re-measured)
`findSimilarQuestions` forces Postgres to use the trigram index (`SET LOCAL enable_seqscan = off`) because the planner under-estimates how many rows the `%` operator matches and picks a slow sequential scan (72 ms vs 5.7 ms at 5k, measured earlier). Re-measured with the force on: **p50 5.7 ms at 5k (matches the earlier 5.7 ms) and 6.9 ms at 10k.** The cost grows slowly, so forcing the index is still the right call at this size. We did **not** re-measure the *unforced* plan at 10k; `docs/perf.md` says so instead of inventing a number.

---

## 3. Write `docs/verification.md`: every requirement verified, or honestly not

### What
One file, [`docs/verification.md`](../verification.md), listing each requirement from `docs/01-requirements-analysis.md` with a **verdict** and the **evidence**: which test file or command, run on which day, on which commit.

### Why
Before this, the docs said things like "R-07 CI: not built" (it was built), "T-24 not started" (it existed) and "5,004 questions" (the seed makes 1,507). Nobody was lying: the code moved faster than the sentences about it. A verification report fixes that by forcing a re-check, and it answers the question a reviewer asks first: *"how do you know?"*

### How (the method you can reuse on any project)
1. **Run everything once, on one commit, and save the raw output.** We ran lint, typecheck, API tests, web tests, both builds and the Playwright journeys, writing the test results to JSON so we could count per file.
2. **Map requirement to evidence by reading the tests**, not by trusting the old traceability table. The requirement IDs (SEC-04, AUTH-03...) are in many test titles, which makes this a search. Where an ID is *not* in a title, say so ("file level") instead of pretending the match is exact.
3. **Give each row exactly one honest verdict**:

   | Verdict | Meaning |
   |---|---|
   | Verified | something ran today and passed |
   | Superseded | the requirement changed later (FR-10: a reviewer now *decides*, they no longer edit) |
   | Not built | decided and documented as not done (row-level security) |
   | Partially verified | e.g. CI: it ran, but green is unconfirmed |
   | Not verified | we did not run it; reason given |

4. **Verify the hardest, most environment-dependent claim for real.** "It starts with `docker compose up` from a clean clone" is the one people skip. We cloned into a new folder, gave it **a different compose project name (`-p qbverify`) and different ports**, started it, checked health, migrations, the seed count and a login, then `down -v --rmi local`. Because the project name differs, `down -v` could only delete *that* project's volume. The stack that was already running was untouched, and we checked it afterwards.
5. **Do not leave a skip as a skip when you can run it.** One API test was skipped because it needs a Redis server. We started a throwaway Redis container, ran just that file (3 tests passed), and removed the container.

### Decisions and rejected alternatives
| Decision | Rejected | Why |
|---|---|---|
| Verdicts are only "Verified" when run today on a named commit | Copy the old "verified by" column | The old column said what *would* verify something, not that it had just been run. |
| Mark FR-10 **Superseded**, not "Failed" | Mark it failed, or silently drop it | The requirement was deliberately changed (document §9). A failed mark would hide a decision; a silent drop would hide the history. |
| Say "CI green is unconfirmed" | Say "CI passes" because every step passes locally | CI's green is a fact about GitHub, not about our laptop. We can only claim it after it runs there. |
| Clean clone under another project name and ports | `docker compose down -v` in the working repo, or reuse the running stack | `down -v` in the working directory would have deleted the developer's real database. Never test destructive steps on the thing you are protecting. |
| List the 6 remaining high advisories as "not verified / accepted" | Hide them or `--force` them away | A known, explained gap is honest; a forced major upgrade without tests is a new risk. |

### Gotchas
- A test file passing does not prove the *right* thing passed. For rows mapped "at file level" we say so, so a reader knows the match is topical, not exact.
- Compose project names matter: `docker compose -p NAME` prefixes containers, networks and volumes. Two stacks with the same project name share volumes and will fight over them.
- `docker compose down -v --rmi local` removes the images built for the project. It does not remove shared layers other images still use.
- Your own safety checks can fire on you. The perf script refused to run on my first database names; I changed the *rule* (name must contain `_perf`), not the check.

---

## 4. Update `05-progress.md` and `04-task-plan.md` to match reality

### What
Corrected every stale statement we found while verifying:

| Where | Was | Now |
|---|---|---|
| `05-progress.md` T-07 | "5,004 unique questions" | 1,507 by default (the seed's unique-text rule caps it near 1,840) |
| `05-progress.md` T-20 | Partial (5k only) | Done at 5k and 10k, with caveats |
| `05-progress.md` T-24, T-25 | Not started | CI exists (first run red on the audit, fixed); Playwright has 11 passing journeys |
| `05-progress.md` T-26 | walkthrough and security review "not written" | both exist |
| `05-progress.md` T-27 | Not started | Done: `docs/verification.md` |
| `05-progress.md` known issues | "4 high findings" | 6 high, 0 critical (and why each is acceptable) |
| `04-task-plan.md` | status "mostly executed", R-07 "no `.github/`" | updated; plus a new **201 track** table |
| `README.md` | "has not yet run on GitHub" | ran once; red only on the audit; fixed; green after merge |

### Why
A wrong document is worse than a missing one: the reader trusts it. These files are the first thing a new engineer opens. Stale "not started" lines send people to redo finished work, and stale "done" lines hide gaps.

### How
1. Verify first (subtask 3), **then** edit. Every changed line points to something we ran.
2. Where a fact has an owner elsewhere, **link instead of copying**. `04-task-plan.md` now says "live status is `05-progress.md`", and `05-progress.md` links to `verification.md`. One fact in one place goes stale less often.
3. Keep the original plan readable. `04-task-plan.md` is a *baseline*; we mark differences "Built:" instead of rewriting history. That lets you see what we planned *and* what happened.

### Decision: do not edit `05-progress.md` from T-29 and T-30
Three branches (T-28, T-29, T-30) were cut from the same `dev`. If all three edit the same table, the second merge conflicts. So **only T-28 edits the shared progress files**; T-29 and T-30 record their status in their own `docs/201/T-xx-*.md` file, and the progress table just points to those. (General rule: when several branches will change the same shared file, give each branch its own file and link them from the shared one.)

### Gotchas
- Dates rot. We wrote absolute dates ("2026-12-01"), never "last week" or "today".
- Counts rot faster. `05-progress.md` already says "counts are deliberately not written here"; the verification file *does* state counts, but each is tied to a date and commit.

---

## Check yourself (answer these with no notes)

1. The first CI run failed. How do you find the one failing step without reading 4,000 lines of log, and what does `--audit-level=critical` mean?
2. Why did we run `npm audit fix` and **not** `npm audit fix --force`? What does `--force` change that a plain `fix` does not?
3. What is the difference between an EXPLAIN time of 16 ms and a p50 of 11 ms for the same query? Which one includes the network round trip and the count query?
4. Why can a single EXPLAIN result not be trusted on its own? What do we use instead for comparisons?
5. Why does `OFFSET 9980` cost far more than `OFFSET 0` even though both return 20 rows? Describe what the plan does in each case.
6. The seed could only make ~1,840 questions. Why did we not simply "fix the seed", and what did we do instead? What does that change about how you read the duplicate-check timing?
7. Why did we test a clean clone under a different compose project name and ports, rather than running `docker compose down -v` in the repo?
8. FR-10 is marked "Superseded". What does that mean, and why is it not marked "Failed"?
9. Name one thing in `verification.md` that is **not** verified and say why we left it that way instead of guessing.
10. Why do T-29 and T-30 not edit `05-progress.md`?

**Where to look to check your answers:** 1 → sections 1; 2 → section 1 decision table; 3 and 4 → section 2; 5 → section 2 "Result"; 6 → section 2 decisions; 7 and 8 → section 3; 9 → `docs/verification.md` "Not verified"; 10 → section 4.
