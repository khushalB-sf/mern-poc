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
