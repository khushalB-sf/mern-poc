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
