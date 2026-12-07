## What and why

<!-- One or two sentences a teammate could understand without opening the diff. The problem first, then the change. -->

## How

<!-- The approach in plain words, and the alternatives you rejected (and why). If a decision is worth keeping, say where you recorded it (docs/201/ or the How it works page). -->

## 201 modules practised

<!-- e.g. 1.11 Querying at scale. Leave blank if none. -->

## The explain-it-yourself check

The rule for this repository: **you must be able to explain every line you ship, with no assistant open.** It is checked on three random sections of the diff.

- [ ] I read the whole diff, including generated or assistant-written code.
- [ ] I can explain, without notes, why each of the three most important sections is the way it is: `____`, `____`, `____`
- [ ] I can say what would break if I deleted each of them.

## AI assistance

- [ ] I used an assistant on this change (tool and model: `____`)
- [ ] I did not use an assistant on this change

If you did: **what did it get wrong, and what did you change so it would not happen again?** Add the real entries to [docs/ai-log.md](../docs/ai-log.md). If it got nothing wrong, say so here instead of inventing something.

## Verification (evidence, not assertion)

<!-- Commands you ran and what they printed: tests, lint, typecheck, a manual check. Anything you did NOT run, say so. -->

- [ ] `npm run lint` and `npm run typecheck`
- [ ] `npm test -w @qb/api` and `npm test -w @qb/web` (counts: `____` / `____`)
- [ ] New behaviour has a test that **fails** without the change (you broke the code on purpose and saw it fail)
- [ ] Browser journeys (`npm run e2e -w @qb/web`) if a user-visible flow changed

## Risk and rollback

<!-- What could go wrong in production, and how you would undo this. Migrations: is it safe to run during traffic? Is it reversible? -->

## Docs

- [ ] Anything that said the old behaviour is updated (README, `docs/`, the How it works page)
- [ ] A teaching note exists in `docs/201/` if this is a 201 task (what, why, how, rejected alternatives, check-yourself questions)
- [ ] The 201 tasks page has an entry for this ticket (`apps/web/src/features/how-it-works/tasks201.ts`: what we did, decisions, before/after, screenshots, this PR's link)
