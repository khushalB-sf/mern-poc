# Two browser tabs: what a person sees

The server tests (`docs/concurrency.md`) prove the data is safe when requests overlap. This page is the other half: **what the second tab shows**, because nobody reads audit rows. Each scenario is a Playwright journey in `apps/web/e2e/two-tabs.spec.ts` (two tabs of one browser share one sign-in, like a person with two tabs open, against the real API and database). Keep this page and that file in step.

Rule for every scenario: **the second tab is told, in words, what happened and what to do; nothing is silently lost; nothing of the second tab's action is half-saved.**

| # | Scenario | First tab | Second tab (still showing the old page) | Expected in the second tab |
|---|---|---|---|---|
| S1 | **Edit conflict**: one author, one question, two edit forms | saves a change | changes something else and saves | An alert "Someone else changed this question while you were editing it", a **Load their version** button; nothing of this tab was saved; the button loads the first tab's text into the form |
| S2 | **Double approve**: one reviewer, two tabs on a pending question | clicks Approve | clicks Approve (the buttons are still there) | An alert "Someone else already reviewed this question"; after a reload it shows *Approved* and no buttons |
| S3 | **Edit after delete**: an admin has the edit form open in tab B | deletes the question | saves an edit | An alert "This question no longer exists: someone deleted it while you were editing" and the changes are not saved. *(Found by this journey: it used to show nothing at all.)* |
| S4 | **Department deleted under a new-question form** | an admin deletes the department | the author submits a question for that department | "That department isn't available to you." on the department field |
| S5 | **Signed out elsewhere** | signs out | opens any page | Sent to the sign-in page |

## Not covered by a journey, and why

| Scenario | Why not |
|---|---|
| Two authors add the same question at the same time | The second gets the duplicate dialog. The server race is tested (`duplicates.concurrency.test.ts`); the dialog itself has component tests. |
| An admin deletes a user whose request is already running | The request completes and the next one is refused. Tested on the server (`concurrency.users.test.ts`); a browser would need a timing trick that proves nothing extra. |
| Review of text the reviewer has not seen | A known limitation (see `docs/concurrency.md`): the review request carries no version. Fixing it needs an API change. |

## How to add one

1. Write the row here first: what each tab does, and the sentence the second tab must show.
2. Create the data through the API in the test (`createQuestion` in the spec), open **two pages from the same context**, and assert on the second one.
3. Break the behaviour on purpose and watch the journey fail (S3 was shown red this way).
