// One entry per Zoho ticket that was built for the 201 path: what we did, the decisions, how things were before and
// after, and the pull request. Add an entry in the pull request that closes the ticket (the teaching record in
// docs/201/ is the long version; this is the page a newcomer reads first). Tests keep it honest: module ids must exist,
// screenshot files must exist, and every link must be a real pull request URL.

export interface Shot {
  /** Path under apps/web/public (served from the site root). */
  src: string;
  alt: string;
  caption: string;
}

export interface Task201 {
  /** The Zoho ticket, e.g. UNT-T56795. */
  ticket: string;
  /** The plan id, e.g. T-28. */
  id: string;
  title: string;
  /** 201 module ids this task practised (must exist in MODULES_201). */
  modules: string[];
  /** What we did, one line each. */
  did: string[];
  /** Decisions taken: the choice, and the reason for it. */
  decisions: { choice: string; why: string }[];
  before: string[];
  after: string[];
  /** Screenshots of the real app; omitted when the work has nothing to look at. */
  shots?: Shot[];
  pr: { number: number; url: string };
  /** The long version, from the repository root. */
  record: string;
}

const REPO = 'https://github.com/khushalB-sf/mern-poc';

export const TASKS_201: Task201[] = [
  {
    ticket: 'UNT-T56795',
    id: 'T-28',
    title: 'Close the gaps the repo already admits (201 1.14, 2.7, 2.11)',
    modules: ['1.14', '2.7', '2.11'],
    did: [
      'Ran CI on GitHub for the first time. It failed on one step only, the critical dependency audit (cross-spawn). Fixed it with a lockfile bump.',
      'Added a repeatable performance script (npm run perf -w @qb/api) and measured the real queries at 5,000 and 10,000 rows with EXPLAIN (ANALYZE, BUFFERS).',
      'Wrote docs/verification.md: every requirement marked verified or not, with the command that proved it.',
      'Corrected the progress, task-plan and README statements that no longer matched the repository.',
    ],
    decisions: [
      {
        choice: 'npm audit fix, not npm audit fix --force.',
        why: 'The forced fix would have upgraded major versions blind. The plain fix changed only the vulnerable package, and the six remaining high advisories are written down as known and accepted.',
      },
      {
        choice:
          'The perf script grows a scratch database by cloning rows, and refuses any database whose name lacks _perf.',
        why: 'The seed cannot produce more than about 1,840 questions, and a measuring tool must never be able to touch the development database.',
      },
      {
        choice: 'Every claim in the docs must cite something that was actually run.',
        why: 'The docs had drifted (they said 5,004 seeded questions; the seed makes 1,507). A status nobody can check is a guess.',
      },
    ],
    before: [
      'GitHub CI had never gone green: the first run failed at the dependency audit.',
      'Docs claimed 5,004 seeded questions and said CI, Playwright and the walkthrough did not exist. They all existed, and the seed makes 1,507 questions.',
      'Performance was measured at about 5,000 rows only.',
    ],
    after: [
      'CI is green on GitHub (checks and end-to-end journeys).',
      'Measured at 10,000 rows: everything stays in single-digit milliseconds except a deep OFFSET page (16.3 ms inside Postgres), which T-30 then fixed.',
      'docs/verification.md gives a verdict per requirement, with evidence.',
    ],
    pr: { number: 1, url: `${REPO}/pull/1` },
    record: 'docs/201/T-28-close-the-gaps.md',
  },
  {
    ticket: 'UNT-T56796',
    id: 'T-29',
    title: 'Put the 201 path inside the product (all modules)',
    modules: ['1.7', '1.14', '2.11'],
    did: [
      'Added a 201 path tab to How it works: all 43 modules with an honest status, where each lives in the code, and what is missing.',
      'Added a Learning module tag category (1.1 to 3.9) and a filter in the question list.',
      'Seeded 129 interview questions, about three per module, already tagged.',
      'Added a pull-request template ("explain three random sections of your diff") and docs/ai-log.md (what the assistant got wrong, what changed).',
    ],
    decisions: [
      {
        choice: 'The 43 modules live as data in one catalogue, and tests compare every copy to it.',
        why: 'The same list would otherwise be typed in four places (migration, seed, questions, web page). Four copies drift; one copy plus tests that compare them cannot.',
      },
      {
        choice: 'A new tag category needs no code change, and a test proves it.',
        why: 'Tags already use a generic category:value shape, so the parser and the filter UI work unchanged. Proving it is cheaper than rewriting it.',
      },
      {
        choice:
          'Tags reach an existing database through an idempotent migration, not only the seed.',
        why: 'The seed refuses a database that already has data, so a seed-only design would have left every existing database without the tags.',
      },
      {
        choice:
          'The status table must be true: a test fails if an evidence path is renamed or removed.',
        why: 'A progress table that quietly goes stale is worse than none.',
      },
    ],
    before: [
      'The 201 path lived only in a document outside the product.',
      'Questions could be filtered by technology, level and type, but not by the module they assess.',
    ],
    after: [
      'A "201 path" tab on How it works lists all 43 modules.',
      'Learning module is a filter in the question list: module 1.8 returns three questions.',
      '129 AI-written questions are seeded as approved (a trainer should read them).',
    ],
    shots: [
      {
        src: '/201/t29-201-path-tab.png',
        alt: 'The 201 path tab on the How it works page, with a status summary and a table of modules.',
        caption: 'How it works, 201 path tab.',
      },
      {
        src: '/201/t29-learning-filter.png',
        alt: 'The question list filtered to module 1.8, showing three matching questions.',
        caption: 'Questions filtered by Learning module 1.8 (3 questions match).',
      },
    ],
    pr: { number: 3, url: `${REPO}/pull/3` },
    record: 'docs/201/T-29-201-path-in-product.md',
  },
  {
    ticket: 'UNT-T56797',
    id: 'T-30',
    title: 'Cursor pagination for the question list (201 1.11)',
    modules: ['1.11'],
    did: [
      'Changed the question list from OFFSET paging to keyset (cursor) paging on the newest-first and keyword-search orders.',
      'Added a cursor parameter and a nextCursor in the response; the old offset still works and is marked deprecated in the API reference.',
      'Replaced page numbers with Previous and Next in the UI, keeping the way back in the router state.',
      'Tested that inserts and deletes between pages cause no repeats or skips, and that malformed or impossible cursors are refused.',
    ],
    decisions: [
      {
        choice: 'The cursor carries the sort key itself and is never looked up in the database.',
        why: 'A lookup would tell a caller whether a row exists, which leaks hidden questions. Carrying the key also makes the query a single index walk.',
      },
      {
        choice: 'The API change is additive: offset keeps working.',
        why: 'No existing caller breaks on deploy. Deprecation is documentation only for now (no header or removal date).',
      },
      {
        choice: 'Relevance is computed once, in a MATERIALIZED CTE.',
        why: 'The first cursor version made keyword page 2 take 15 ms against 6 ms by offset. Scoring each row once brought it to 6.2 ms.',
      },
      {
        choice: 'The cursor codec checks values as well as shape.',
        why: 'A cursor like month 13 or 1e39 passed the shape check and then crashed Postgres with a 500. It is now a 400.',
      },
      {
        choice: 'Previous and Next replace page numbers; you cannot jump to page N.',
        why: 'A cursor only knows what comes after a row. We accept losing page jumps in exchange for stable, fast paging.',
      },
    ],
    before: [
      'Page 500 of 10,000 rows (OFFSET 9980) read and sorted every row: 18.4 ms inside Postgres, spilling 3.4 MB to disk.',
      'A row added or removed while you read shifted every later page, so you could see a question twice or miss one.',
      'The API refused offsets above 10,000 and the UI told you to narrow your search.',
    ],
    after: [
      'The same deep page is an index walk: 7 buffers, 0.18 ms inside Postgres (about 100x less work, about 4x faster end to end).',
      'Pages never overlap, even while rows are inserted or deleted.',
      'Keyword paging costs the same as before (6.2 ms against 5.8 ms).',
    ],
    shots: [
      {
        src: '/201/t30-cursor-paging.png',
        alt: 'The bottom of page 2 of the question list, with Previous and Next buttons.',
        caption: 'Page 2 of the list with Previous and Next (the URL carries ?cursor=...).',
      },
    ],
    pr: { number: 2, url: `${REPO}/pull/2` },
    record: 'docs/201/T-30-cursor-pagination.md',
  },
  {
    ticket: 'UNT-T56798',
    id: 'T-32',
    title: 'Expand-and-contract drill: finish the client → department API rename (201 1.7, 1.3)',
    modules: ['1.7', '1.3', '2.11'],
    did: [
      'Phase 1 (expand): the API accepted and returned both names: /departments next to /clients, departmentId next to clientId, department next to client. The 698 existing tests passed untouched.',
      'Phase 2 (migrate): the web app moved to the new names only; an old ?clientId= bookmark still works.',
      'Phase 3 (contract): the old names were marked deprecated (a Deprecation header and a counter), the browser journeys proved the web sent none, then they were removed.',
      'Wrote docs/runbook-migrations.md (reversible vs forward-only, a migration failing halfway, deploy order) and a CI check that applies the next migrations to a database that has rows.',
    ],
    decisions: [
      {
        choice: 'Three deployable steps (expand, migrate, contract) instead of one rename.',
        why: 'An API is a promise to callers you cannot see (an old browser tab, a bookmark). Each step can be reverted until the last one.',
      },
      {
        choice: 'A request that sends both the old and the new name is a 400.',
        why: 'Preferring one would hide a bug in the caller, and the form maps server errors back to fields by key, so each name is validated as it was sent.',
      },
      {
        choice: 'The audit log keeps the old spelling (clientId, USER_CLIENTS_CHANGED).',
        why: 'It is append-only, so old rows can never be rewritten, and two spellings would otherwise be needed in the viewer for ever. A test pins it.',
      },
      {
        choice:
          'Each old/new route pair is registered as two routes, not one route with two paths.',
        why: 'The route-manifest test counts an array-path route once, so the security sweeps would have covered only one spelling.',
      },
      {
        choice: 'The ?clientId= address-bar fallback in the web app stays for good.',
        why: 'A URL is a promise to a person: bookmarks outlive every bundle, and reading one more name costs one line.',
      },
    ],
    before: [
      'The database said department; the API said client (/clients, clientId, client, clients), so every newcomer had to learn that client means department.',
      'There was no written way to change a public contract or a table without an outage, and nothing checked that a migration works on a database that has rows.',
    ],
    after: [
      'The product, database, server and API all say department. Only the append-only audit log keeps the old words.',
      'The runbook was checked on a real Postgres: a failed Prisma migration leaves earlier statements applied, and NOT NULL with no default passes on an empty table but fails on a row.',
      'The migration check is green for a safe migration and red for an unsafe one.',
    ],
    pr: { number: 5, url: `${REPO}/pull/5` },
    record: 'docs/201/T-32-expand-and-contract.md',
  },
  {
    ticket: 'UNT-T56799',
    id: 'T-33',
    title: 'Concurrency matrix: prove what a race or a half-failed write leaves behind (201 1.8)',
    modules: ['1.8'],
    did: [
      'Confirmed what was covered (the old "concurrency" test saved, then saved with an old version: not actually concurrent) and wrote down the isolation level and the lock for every write in docs/concurrency.md.',
      'Built a race helper that holds the lock both requests need, sees both inside their transactions, then lets them through in a known order. Every pair runs in both orders: review/review, review/edit, edit/edit, edit/delete, review/delete, delete/delete, restores, last admin, grants vs delete, tag and department names.',
      'Made a later write fail for real (a database trigger) in nine multi-row writes and compared the whole database before and after.',
      'Added a deadlock test (opposite lock order really deadlocks; the code does not) and five Playwright journeys for two browser tabs.',
    ],
    decisions: [
      {
        choice: 'Control the interleaving instead of firing two requests and hoping.',
        why: 'With the lock held, both requests are provably mid-transaction together and in an order we chose, so a missing lock fails every run, not one in fifty, and order-specific outcomes can be checked.',
      },
      {
        choice: 'Look at the row, the audit log and the notifications, not only the status code.',
        why: 'A 200 with a duplicate audit row or a second notification is a bug the status hides.',
      },
      {
        choice: 'Stay on READ COMMITTED with explicit locks, not SERIALIZABLE.',
        why: 'SERIALIZABLE needs a retry loop for every write, and one forgotten retry is a random 500. A lock that names the thing (the row, the list, the text) is simpler to read and to test.',
      },
      {
        choice: 'Prove a rollback with a real database fault, not a mock.',
        why: 'A transaction rolling back whole is a property of Postgres plus our use of it; a mock only tests the mock.',
      },
      {
        choice:
          'Pin what we did not fix (an approval can land on text the reviewer never saw; an edit without a version is last-write-wins).',
        why: 'Each needs an API change. A test that names the limit stops it surprising anyone.',
      },
    ],
    before: [
      'No test could tell if a lock was removed except by luck, and nothing said at which isolation level each write runs.',
      'Five races were open: grants saved on a just-deleted user; two admins adding one tag name (a 500); two renames to one name (duplicate names); two deletes or restores of one department, question or user (two audit rows each).',
      'Saving an edit to a question deleted in another tab showed nothing at all.',
    ],
    after: [
      'Every write has its lock and its proof in docs/concurrency.md, and removing any lock turns its tests red.',
      'The five races are fixed (each test failed before and passes after), and the matrix ran three times in a row with no flake.',
      'The form now says the question no longer exists (screenshots).',
    ],
    shots: [
      {
        src: '/201/t33-edit-conflict.png',
        alt: 'The edit form in the second tab, with an alert saying someone else changed the question and a Load their version button.',
        caption:
          'Second tab after the first one saved: the conflict is explained and nothing was overwritten.',
      },
      {
        src: '/201/t33-deleted-question.png',
        alt: 'The edit form with an alert saying the question no longer exists because someone deleted it.',
        caption: 'Saving an edit to a question deleted in another tab (it used to show nothing).',
      },
    ],
    pr: { number: 6, url: `${REPO}/pull/6` },
    record: 'docs/201/T-33-concurrency-matrix.md',
  },
  {
    ticket: 'UNT-T56800',
    id: 'T-34',
    title: 'Authorization as one policy (201 1.10)',
    modules: ['1.10'],
    did: [
      'Froze what the API did as a 251-row table (9 users, every question state, 5 actions, plus lists, counters and pickers) on the untouched code, then moved eleven scattered rules into one policy module. The table did not change.',
      'Made every one of the 55 routes declare who may reach it, and swept the wrong-department answers: byte-identical to "no such question", with nothing written.',
      "Added read-only API keys: hashed, shown once, default-deny, never more than their owner may see right now, revoked with the owner's sessions, audited, capped and expiring.",
      'Spiked Postgres row-level security on a scratch database and wrote down why it stays off.',
    ],
    decisions: [
      {
        choice:
          "Freeze today's behaviour before moving any rule, and never compute expectations from the policy.",
        why: 'If the expected values came from the policy, editing a policy cell would change the code and the test together and nothing would fail.',
      },
      {
        choice: 'Three outcomes in a fixed order: hidden (404), forbidden (403), conflict (409).',
        why: 'Checking the role before visibility turns every "you may not" into proof that the row exists.',
      },
      {
        choice:
          'API keys are default-deny with a short allowlist, and the key lookup is a SHA-256, not Argon2.',
        why: 'A new route stays closed to keys until someone opens it. A token is 256 random bits, so there is nothing to guess; a slow hash on every call would be a way to keep the server busy.',
      },
      {
        choice: 'Leave row-level security off.',
        why: 'Measured: it bypasses for the current database role, duplicates the rule in SQL, and made keyword search 10 to 50 times slower (the plan falls from the index to a full scan).',
      },
    ],
    before: [
      'Eleven places decided who may do what; a new route could forget its check without any test noticing.',
      "No way to give a script read access without sharing a person's password.",
      'Row-level security was "deferred" with a guess for a reason.',
    ],
    after: [
      'One module and a generated page (docs/permissions.md); a guard test fails if a role check appears anywhere else.',
      'The sweep found a real hole while it was being written: the key allowlist matched /questions/summary.',
      'Keys, with 25 tests and 12 caught mutations; the RLS decision rests on numbers.',
    ],
    pr: { number: 7, url: `${REPO}/pull/7` },
    record: 'docs/201/T-34-authorization-policy.md',
  },
  {
    ticket: 'UNT-T56801',
    id: 'T-39',
    title: 'Correlation id and tracing: link a browser action to a log line (201 2.1, 2.2)',
    modules: ['2.1', '2.2'],
    did: [
      'Made the browser the origin of the id: a W3C traceparent on every API call, the same trace across a 401, the refresh and the retry, shown as "(reference …)" on a server error.',
      'Put that id on every log line of the request and in X-Trace-Id, without touching the server-made request id. A bad header is replaced, never echoed; the logger no longer writes the raw header.',
      'Stopped logging successful health and metrics probes (failing ones are still logged) and extended the redaction tests.',
      'Added OpenTelemetry behind TELEMETRY=azure (off by default) with custom spans for the search and the duplicate check, and proved it on the built API against a fake ingestion endpoint.',
      'Wrote a KQL cheat-sheet and a find-the-slow-request exercise on real captured data, with an answer key a test checks.',
    ],
    decisions: [
      {
        choice: 'One id: the trace id of a W3C traceparent, not a custom correlation header.',
        why: 'The log field and the backend operation id are then the same characters by construction. Two ids would need a join, and the join is what breaks.',
      },
      {
        choice:
          'Spike first: run the built API under plain node against a fake endpoint before deciding anything.',
        why: 'It showed the instrumentation attaches only if telemetry starts before the app is imported, that an unhandled flush error can crash the process, and that a leaner package set would create a second copy of the tracing API.',
      },
      {
        choice:
          'Sampling is our own rate limit; spans carry counts and flags, never text; the query string is scrubbed.',
        why: 'A caller\'s "sampled" flag must not decide our volume, and telemetry is a second copy of the data with a different audience.',
      },
      {
        choice: 'Say what was not proved.',
        why: 'Azure acceptance and the KQL syntax were not run against a workspace. The page says so, next to every query.',
      },
    ],
    before: [
      'The request id was made by the server: nothing a person could quote linked a screen to a log line.',
      'Metrics only: no trace, no way to say which step of a slow request was slow.',
      'Health probes filled the access log.',
    ],
    after: [
      'A server error on screen carries the id; grep the logs or filter the trace by it.',
      'Telemetry is one flag, off by default, and cannot take the service down.',
      'A reproducible exercise shows how to find a slow request from telemetry alone (it found that broad keyword searches were 7 times slower, down to one statement).',
    ],
    pr: { number: 8, url: `${REPO}/pull/8` },
    record: 'docs/201/T-39-correlation-and-tracing.md',
  },
  {
    ticket: 'UNT-T56802',
    id: 'T-41',
    title: 'Resilience: every network call fails eventually (201 2.4)',
    modules: ['2.4'],
    did: [
      'Measured what each edge does today before changing anything, and found waits with no bound: a silent database, a full connection pool and a hung browser request all waited for ever, and with Redis down every request paid about a second per rate limiter.',
      'Gave every wait a number and made them nest (database connect 2 s, statement 15 s, nginx 30 s, browser 35 s) with a test that holds the order; a busy or unreachable database is now a 503 with Retry-After instead of a 500.',
      'Made the browser retry only what is safe: a network failure or 502/503/504 of a GET, twice, after a random wait. Never a 500, a timeout or a write.',
      'Added a circuit breaker around the shared rate-limit store with an in-memory fallback, so Redis being down costs nothing and the limit still holds per process.',
      'Tested SIGTERM (an in-flight request finishes) and ran failure drills on the built API: kill the database, then Redis, and watch it degrade and recover.',
    ],
    decisions: [
      {
        choice: 'The inner wait must give up first: connect < statement < nginx < browser.',
        why: 'Each layer can then report something true. If the browser gave up first, the person would see a generic timeout while the server kept working on a result nobody will read.',
      },
      {
        choice: 'Fall back to in-memory counters while Redis is down, not "let everyone through".',
        why: 'A login limiter that fails open is a free brute-force window. In memory it still holds, per process: with N instances an attacker gets up to N times the allowance, never unlimited.',
      },
      {
        choice: 'One retry layer, in the query client that already retried.',
        why: 'Two layers multiply (3 x 3 = 9 requests for one click). The delay is random between zero and a growing ceiling, so a thousand browsers that failed together do not come back together.',
      },
      {
        choice: 'Say what was not proved.',
        why: 'nginx and Docker settings were not run, and Redis recovery was proved against a fake that speaks the protocol, not a real Redis. The record says so.',
      },
    ],
    before: [
      'A silent database held a request for ever; the browser had no deadline.',
      'Redis down: about a second added to every request, two on login.',
      'The web retried every non-4xx error twice, with no randomness, and could not tell a bug from a busy server.',
      'Nothing tested SIGTERM or an outage.',
    ],
    after: [
      'Every wait has a bound, written in one table and checked by a test.',
      'Redis down: the first few requests find out, everything after costs nothing, and one log line says so.',
      'A drill kills the database and Redis and shows the service alive, honest (503) and recovering without a restart.',
    ],
    pr: { number: 9, url: `${REPO}/pull/9` },
    record: 'docs/201/T-41-resilience.md',
  },
  {
    ticket: 'UNT-T56803',
    id: 'T-42',
    title: 'Idempotency keys: a retry must be safe (201 2.5)',
    modules: ['2.5'],
    did: [
      'Confirmed the problem first: without a key, a retry of a create that had succeeded was refused as a duplicate of itself, with a 409.',
      'Added an optional Idempotency-Key to the create and review requests. The key is claimed in the same database transaction as the work, so a retry is answered and nothing is done twice. A replay re-reads the result, so it is refused if the caller may no longer see it.',
      'The same key with a different request is a 422; a refused request gives the key back; keys belong to their user and expire after a day.',
      'The browser keeps one key per request and retries only these two writes after a lost reply.',
      'Proved it with 17 deliberate breakages, each turning a named test red, and a browser journey that loses the reply after the server saved.',
    ],
    decisions: [
      {
        choice: 'Claim the key inside the transaction that does the work.',
        why: 'Check-then-write races, and a claim in its own transaction can say "done" for work that never happened. One transaction makes both impossible: the claim and the result commit together or not at all.',
      },
      {
        choice: 'Store only successes.',
        why: 'The duplicate flow is submit, refused, "not a duplicate", submit again. If the refusal were stored, the second submit would be a 422.',
      },
      {
        choice: 'The key follows the request, not the form open, and lives in the tab.',
        why: 'If a reply is lost after the server saved and the person then edits the text, a reused key is a 422; an approve, overturn, approve-again would replay the first approval. A changed request or a success gets a new key; a QA pass then showed it must also survive a reload, so it is kept in sessionStorage.',
      },
      {
        choice: 'Say what was not proved.',
        why: "Two API processes were not run (the guarantee is Postgres's unique index), and a few QA findings (F5 to F10) are recorded, not fixed. Both are written down.",
      },
    ],
    before: [
      'A retry after a successful create was told it was a duplicate of itself.',
      "The web never repeated a write, so a lost reply was always the person's problem.",
    ],
    after: [
      'A retry with the same key is answered, and one question exists.',
      'Two tabs still collide: two keys, so the duplicate detector answers the second.',
    ],
    pr: { number: 10, url: `${REPO}/pull/10` },
    record: 'docs/201/T-42-idempotency-keys.md',
  },
  {
    ticket: 'UNT-T56804',
    id: 'T-43',
    title:
      'Security architecture: where the edges are, what scans for the next problem, where personal data lives (201 2.6, 3.6)',
    modules: ['2.6', '3.6'],
    did: [
      'Wrote a STRIDE threat model over eight trust boundaries into the security review. Every mitigation names a file or a test, and a test fails if a named path does not exist.',
      'Put secret scanning (the whole git history), an image scan of the three images and Dependabot into the pipeline. The first image scan was red on all three images, for reasons that were not in our lockfile, so npm was removed from two images and the web image takes the Alpine fixes.',
      'Classified every database column, and what leaves the database, with a retention and an erasure. A test fails when the schema and the document disagree.',
      'A deleted user can be restored for 30 days and is then anonymised in place; the audit trail now records ids, not emails or names.',
      'Removed the published demo password as a default from the config, compose and the web image: seeding without writing a password down is refused.',
    ],
    decisions: [
      {
        choice: 'Run both scanners as pinned containers, and fail only on a fixable CRITICAL.',
        why: 'The same command then works on a laptop and in CI, with no extra action to trust. A gate that is red for ever (every HIGH) teaches people to ignore it; HIGH is reported, not gating.',
      },
      {
        choice: 'Put less in the audit trail instead of weakening it.',
        why: "The trail cannot be edited, so anything personal written into it could never be removed. New events carry ids; the user row, which can be anonymised, holds the email and name. Old rows were not rewritten: that is the owner's decision.",
      },
      {
        choice: 'No default demo password, instead of a different default.',
        why: 'A default is what a deployment gets by doing nothing. With none, a forgotten setting is a refusal with a message that says what to set, not an open door.',
      },
      {
        choice: 'Keep both 201 rows at Partly.',
        why: 'The questions that define the modules also ask about a secret manager with rotation and about defence in depth down to the database. Neither is built here.',
      },
    ],
    before: [
      'A list of attacks that were tried, but no map of the edges and nothing scanning for the next one.',
      'Soft-deleted users kept their email for ever, and the demo password was the default of a stack started with nothing configured.',
    ],
    after: [
      'A checked threat model, three scans in CI (all green on the first GitHub run) and a classification that a test keeps true.',
      'Personal data has a lifetime, and the demo password has to be written down on purpose.',
    ],
    pr: { number: 12, url: `${REPO}/pull/12` },
    record: 'docs/201/T-43-security-architecture.md',
  },
  {
    ticket: 'UNT-T56805',
    id: 'T-45',
    title:
      'Background and scheduled work: one runner per job, a worker service, a notification queue (201 2.8, 2.9)',
    modules: ['2.8', '2.9'],
    did: [
      'Moved the three housekeeping jobs out of the API process into a worker service built from the same image. A Postgres advisory lock held by a transaction lets one instance run a job at a time, however many replicas there are.',
      'A job_run table records each run. A 60 second tick asks whether a job is due, so a worker that was down runs an overdue job once, missed ticks become one run, and stop() waits for a run in progress.',
      'The API reports the last success of each job on /api/metrics; an alert fires when a job is more than two intervals late, and the rule is unit-tested with promtool.',
      'With REDIS_URL set, the review notification goes on a BullMQ queue after the review commits: five attempts with backoff, an idempotent consumer, a dead-letter queue with a gauge and an alert. If Redis is down the API inserts the row directly.',
    ],
    decisions: [
      {
        choice: 'A lock plus a job_run row, not the lock alone.',
        why: 'The lock only stops two runs at the same moment. "Once per tick" also needs a record of when the job last succeeded, checked again under the lock.',
      },
      {
        choice: 'Enqueue after the review commits, and accept the crash window.',
        why: 'A job added inside the transaction would survive a rollback. The cost is that a crash between commit and enqueue loses a notification; a transactional outbox would close that and is named as the alternative.',
      },
      {
        choice: 'Queue only when REDIS_URL is set.',
        why: 'Redis stays optional. Without it the notification is inserted in the review transaction exactly as before, so nothing changes for a deployment that has no Redis.',
      },
      {
        choice: 'The API reports job health, not the worker.',
        why: 'A worker that has died cannot say so. The API reads job_run at scrape time, and a job that never ran shows as 0 so it looks stale, not absent.',
      },
    ],
    before: [
      'The token purge ran in setInterval in every API process, so two replicas ran it twice, and nothing noticed if it stopped.',
      'The notification was written inside the review request, with no retry and nowhere for a failure to go.',
    ],
    after: [
      'One runner per job, a record and a metric of when it last succeeded, and a tested alert when it is late.',
      'An optional queue with retries and a dead-letter queue that raises an alert.',
    ],
    pr: { number: 13, url: `${REPO}/pull/13` },
    record: 'docs/201/T-45-background-and-scheduled-work.md',
  },
  {
    ticket: 'UNT-T56806',
    id: 'T-46',
    title:
      'Docker and CI/CD: publish what was scanned, migrate first, promote a tag, roll back (201 2.10, 2.11)',
    modules: ['2.10', '2.11'],
    did: [
      'Pinned every base image by multi-arch digest, gave the web image its own health check, and named and labelled every image with the commit it came from.',
      'On a push to main, the images the scan job scanned are saved, loaded and pushed to GHCR tagged with the commit. A script refuses to push unless each image is the scanned one.',
      'A deploy script runs the migrate image of the new tag first and stops the rollout if it fails, then rolls out with --wait so a service that exits fails the deploy.',
      'A deploy workflow promotes a published tag: staging behind a switch, production by hand under a required-reviewer environment. A rollback runbook says the database is not rolled back and when that is safe.',
    ],
    decisions: [
      {
        choice: 'Push the scanned bytes, not a second build of the same commit.',
        why: 'Two builds of one commit are not guaranteed to match, so "we shipped what we scanned" would be an assumption. The images travel as an artifact and an image-id check runs before the first push.',
      },
      {
        choice: 'Tag with the commit, never latest.',
        why: 'A commit names one build for ever. A moving tag cannot be audited or rolled back to.',
      },
      {
        choice: 'Roll back by deploying an earlier tag, and never roll the database back.',
        why: 'A down-migration can delete rows the new version wrote. A rollback is safe only while the old version works on the new schema, which is the expand-and-contract rule.',
      },
      {
        choice: 'Build the deploy to a seam, not to a platform.',
        why: 'The repository has no server. Compose over SSH is the smallest thing that matches how it already runs; a different target changes one script and one step.',
      },
    ],
    before: [
      'The three images existed only inside a CI run, so nothing could be deployed and nobody could say what was running.',
      'Migrations ran before the API on one machine, but no pipeline said that a failed migration must stop a rollout.',
      'The T-45 worker exited on its own in the default stack and nothing noticed.',
    ],
    after: [
      'A published, scanned, commit-tagged image; a migrate stage that can stop a deploy; a promotion path with an approval; a rollback that was drilled.',
      'Not run on GitHub: the publish and deploy workflows and the approval prompt. No real deployment target exists yet (T-47).',
    ],
    record: 'docs/201/T-46-docker-and-ci-cd.md',
    pr: { number: 14, url: `${REPO}/pull/14` },
  },
];
