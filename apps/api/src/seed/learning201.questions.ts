/**
 * Interview questions for the 201 curriculum: three per module (1.1 to 3.9), each tagged with its module.
 * Plain data on purpose: no random numbers, so adding them never changes the other seeded questions.
 * Each answer note says what a strong answer contains and ends with a follow-up, like the rest of the seed.
 */
type QuestionType = 'technical' | 'behavioural' | 'system-design' | 'coding' | 'screening';
type Level = 'junior' | 'mid' | 'senior' | 'lead';

export interface LearningQuestion {
  module: string;
  type: QuestionType;
  level: Level;
  text: string;
  notes: string;
}

const q = (
  module: string,
  type: QuestionType,
  level: Level,
  text: string,
  notes: string,
): LearningQuestion => ({ module, type, level, text, notes });

export const LEARNING_QUESTIONS: readonly LearningQuestion[] = [
  // ---- Stage 1 ----
  q(
    '1.1',
    'technical',
    'mid',
    'Why can one slow request hurt every user of a Node.js server, when in React it would only hurt one browser tab?',
    'A strong answer: the server is one long-lived process sharing one event loop; a blocking CPU task or synchronous call delays every request. Follow-up: how would you detect event-loop lag?',
  ),
  q(
    '1.1',
    'technical',
    'senior',
    'What is backpressure in a stream, and what goes wrong if you ignore it while sending a large file to a slow client?',
    'A strong answer: the producer outruns the consumer, buffers grow in memory; use pipeline and respect pause/drain. Follow-up: when would you reach for worker threads instead?',
  ),
  q(
    '1.1',
    'technical',
    'mid',
    'A module-level variable holds a cache of user data. Why is that dangerous on a server?',
    'A strong answer: it is shared by every request and user, can leak between tenants, grows without bound and differs per instance. Follow-up: where should that state live instead?',
  ),

  q(
    '1.2',
    'technical',
    'junior',
    'Why should a missing environment variable crash the server at startup instead of at the first request that needs it?',
    'A strong answer: fail fast, so a bad deploy is visible at once; config is validated once by a typed schema. Follow-up: what must the error message never contain?',
  ),
  q(
    '1.2',
    'technical',
    'mid',
    'What is the difference between build-time and runtime configuration, and why does it matter for a server in a container?',
    'A strong answer: server config arrives at runtime so one image runs in every environment; build-time values are baked in. Follow-up: how is a React build different?',
  ),
  q(
    '1.2',
    'system-design',
    'senior',
    'How would you stop a feature-based modular monolith from turning into a ball of mud?',
    'A strong answer: a small public surface per module, dependency rules enforced by tooling or tests, no reaching into another module’s tables. Follow-up: how do you enforce it in CI?',
  ),

  q(
    '1.3',
    'technical',
    'junior',
    'Which HTTP methods are safe, which are idempotent, and why does a retrying client care?',
    'A strong answer: safe means no state change (GET); idempotent means repeating gives the same result (PUT, DELETE); clients may retry only those blindly. Follow-up: how do you make POST safe to retry?',
  ),
  q(
    '1.3',
    'technical',
    'mid',
    'Explain how an ETag lets a client avoid downloading a response it already has.',
    'A strong answer: the server sends a validator; the client sends If-None-Match; the server answers 304 with no body. Follow-up: what must hold before you cache a private, per-user response?',
  ),
  q(
    '1.3',
    'system-design',
    'senior',
    'Your API has clients you do not control. How do you change a response shape without breaking them?',
    'A strong answer: additive changes, a deprecation window, versioning for breaking changes, OpenAPI as the contract, generated clients. Follow-up: how do you know who still uses the old field?',
  ),

  q(
    '1.4',
    'screening',
    'junior',
    'Why do cross-cutting concerns such as authentication and logging belong in middleware and not in every handler?',
    'A strong answer: one place to get right and test, handlers stay about business logic, and the order is explicit. Follow-up: why does the order of middleware matter?',
  ),
  q(
    '1.4',
    'technical',
    'mid',
    'Where in the request pipeline should rate limiting go, and what should it be keyed on?',
    'A strong answer: early and cheap, per user after authentication or per IP before it; behind a proxy trust only the hops you control or clients can spoof the key. Follow-up: one instance versus many?',
  ),
  q(
    '1.4',
    'technical',
    'mid',
    'What is a correlation ID, and how does it help during an incident?',
    'A strong answer: an id created at the edge and carried through every service and log line, so one user action can be traced across systems. Follow-up: should a client be allowed to supply it?',
  ),

  q(
    '1.5',
    'technical',
    'mid',
    'Where should business rules live: in the route handler, the service or the database? Defend your choice.',
    'A strong answer: services own the rules, handlers translate HTTP, and the database enforces what it can with constraints as a last line. Follow-up: which rules need both?',
  ),
  q(
    '1.5',
    'technical',
    'mid',
    'How does dependency injection make server code easier to test, without a framework?',
    'A strong answer: pass the database, clock and logger in as parameters so a test can substitute them; no hidden globals. Follow-up: when is a real database better than a fake?',
  ),
  q(
    '1.5',
    'system-design',
    'senior',
    'What is an invariant, and where do you enforce “an order cannot be shipped twice”?',
    'A strong answer: a rule that must always hold; enforce it in the service inside a transaction and with a database constraint so a race cannot break it. Follow-up: what if two requests arrive together?',
  ),

  q(
    '1.6',
    'technical',
    'mid',
    'Why write the SQL by hand before reaching for an ORM method you do not understand?',
    'A strong answer: to know what actually runs, spot N+1 queries and missing indexes, and choose joins and filters on purpose. Follow-up: when is the ORM the right tool?',
  ),
  q(
    '1.6',
    'technical',
    'mid',
    'You add an index on (a, b). Which of these can use it: WHERE a = 1, WHERE b = 2, WHERE a = 1 AND b = 2?',
    'A strong answer: leftmost prefix, so the first and third can and the second generally cannot; column order and selectivity decide. Follow-up: how do you check?',
  ),
  q(
    '1.6',
    'technical',
    'junior',
    'A page runs one query for 20 orders and then 20 more, one per customer. What is that called and how do you fix it?',
    'A strong answer: N+1. Join or batch the related rows in one query and verify with the query count or EXPLAIN. Follow-up: what does the join cost?',
  ),

  q(
    '1.7',
    'technical',
    'senior',
    'Why is a database migration riskier than deploying code, and what makes it safe to run during traffic?',
    'A strong answer: it runs once against real data, is hard to undo and may lock tables; keep it small and backwards compatible and test on production-like data. Follow-up: how long can a lock last?',
  ),
  q(
    '1.7',
    'technical',
    'senior',
    'Explain expand-and-contract using the example of renaming a column.',
    'A strong answer: add the new column, write to both, backfill, switch reads, then drop the old one in a later release; every step deploys on its own. Follow-up: what if you must roll back?',
  ),
  q(
    '1.7',
    'technical',
    'mid',
    'What belongs in a schema migration and what in a data migration, and should they share a file?',
    'A strong answer: schema changes are fast and structural; data backfills can be slow, need batching and must be idempotent; separate them so a failure stays isolated. Follow-up: what if it fails halfway?',
  ),

  q(
    '1.8',
    'technical',
    'senior',
    'Two browser tabs submit the same action at the same time. Describe a bug this can cause and how you would prevent it.',
    'A strong answer: a check-then-act race (double booking, lost update); prevent it with a transaction plus a lock, a unique constraint or optimistic concurrency. Follow-up: how would you test it?',
  ),
  q(
    '1.8',
    'technical',
    'mid',
    'What is a lost update, and how do optimistic and pessimistic locking each prevent it?',
    'A strong answer: two writers overwrite each other; optimistic checks a version at write time and retries, pessimistic locks the row first. Follow-up: when would you choose each?',
  ),
  q(
    '1.8',
    'technical',
    'senior',
    'What does the READ COMMITTED isolation level not protect you from?',
    'A strong answer: non-repeatable reads, phantoms and write skew; a later statement may see newer committed data, so stronger levels or explicit locks are needed. Follow-up: what does SERIALIZABLE cost?',
  ),

  q(
    '1.9',
    'screening',
    'junior',
    'What is the difference between authentication and authorization?',
    'A strong answer: authentication proves who you are, authorization decides what you may do. Follow-up: give an example where passing one still fails the other.',
  ),
  q(
    '1.9',
    'technical',
    'senior',
    'Walk me through the authorization code flow with PKCE and why it is used for single-page apps.',
    'A strong answer: redirect with a code challenge, receive a code, exchange it with the verifier; no secret in the browser and an intercepted code is useless. Follow-up: where do you keep the tokens?',
  ),
  q(
    '1.9',
    'technical',
    'mid',
    'What must a server check on a JWT before trusting it?',
    'A strong answer: signature, issuer, audience and expiry, with the algorithm pinned, and whether the session has been revoked. Follow-up: why is “signed” not the same as “valid”?',
  ),

  q(
    '1.10',
    'technical',
    'junior',
    'Why must authorization be enforced on the server and in the data layer, not only in the UI?',
    'A strong answer: the UI is advisory and anyone can call the API directly; enforce it in the query or service so no code path skips it. Follow-up: how do you test the denied cases?',
  ),
  q(
    '1.10',
    'system-design',
    'senior',
    'Compare RBAC, ABAC and policy-based access control using a tenant-isolation example.',
    'A strong answer: roles are simple, attributes (tenant, owner) add context, policies centralise rules; the tenant comes from the token and never from the request body. Follow-up: which fits a multi-tenant SaaS?',
  ),
  q(
    '1.10',
    'technical',
    'mid',
    'A user changes an id in the URL and sees another customer’s record. What is this called and how do you fix it at the root?',
    'A strong answer: broken object-level authorization (IDOR); check ownership or tenancy in the data access and return 404 for hidden rows. Follow-up: why 404 and not 403?',
  ),

  q(
    '1.11',
    'technical',
    'mid',
    'Why does OFFSET paging get slower the deeper you go, and what is the alternative?',
    'A strong answer: the database must read and skip every earlier row; keyset (cursor) paging continues from the last sort key through an index. Follow-up: what does a cursor cost you?',
  ),
  q(
    '1.11',
    'technical',
    'mid',
    'Why does a list sorted by created_at need a tiebreaker column?',
    'A strong answer: rows can share a timestamp, and without a unique final key pages can repeat or skip rows. Follow-up: what goes in the cursor?',
  ),
  q(
    '1.11',
    'system-design',
    'senior',
    'When is Postgres full-text search enough, and when would you add a search service?',
    'A strong answer: enough for moderate data and simple ranking; add a service for faceting, typo tolerance, scale or relevance tuning beyond SQL. Follow-up: how do you keep it in sync?',
  ),

  q(
    '1.12',
    'screening',
    'junior',
    'Why store timestamps in UTC and convert only for display?',
    'A strong answer: unambiguous ordering and no daylight-saving surprises; the display zone belongs to the viewer. Follow-up: what is the difference between a timestamp and a date-only value?',
  ),
  q(
    '1.12',
    'screening',
    'junior',
    'Why must money never be stored as a floating-point number?',
    'A strong answer: binary floats cannot represent decimal fractions exactly; use integer minor units or DECIMAL with a currency code. Follow-up: how do you round correctly?',
  ),
  q(
    '1.12',
    'technical',
    'senior',
    'A recurring 9am meeting is created in London. What breaks around a daylight-saving change, and how do you model it?',
    'A strong answer: store the local time and a timezone, not a fixed offset, and compute each occurrence’s instant. Follow-up: what about a time that does not exist or happens twice?',
  ),

  q(
    '1.13',
    'technical',
    'mid',
    'How is an audit trail different from application logs?',
    'A strong answer: audit is a business record (who, what, when, before and after) that users and auditors can query; logs are diagnostics that rotate. Follow-up: who may read each?',
  ),
  q(
    '1.13',
    'technical',
    'senior',
    'How would you make an audit table tamper-resistant?',
    'A strong answer: append-only, with no UPDATE or DELETE for the application role or a trigger that refuses them, plus copies elsewhere. Follow-up: how does an admin legitimately correct a mistake?',
  ),
  q(
    '1.13',
    'technical',
    'mid',
    'What should an audit record capture for an edit, and what should it never contain?',
    'A strong answer: actor, action, entity, before and after (or a diff) and a timestamp; never secrets or unnecessary personal data. Follow-up: how long do you keep it?',
  ),

  q(
    '1.14',
    'technical',
    'mid',
    'Why test against a real database instead of mocking it?',
    'A strong answer: mocks repeat your assumptions; real SQL, constraints, transactions and indexes are where server bugs live. Follow-up: how do you keep such tests fast and isolated?',
  ),
  q(
    '1.14',
    'technical',
    'senior',
    'How do you test the failure paths: a denial, a constraint violation, a partial failure?',
    'A strong answer: assert the denied or invalid case writes nothing, and force a failure inside a transaction to prove it rolls back. Follow-up: how do you know a test can fail?',
  ),
  q(
    '1.14',
    'technical',
    'senior',
    'A test passes on the naive implementation. Why is that a problem, and what do you do about it?',
    'A strong answer: it proves nothing; make it fail first, or deliberately break the code (mutation testing) to confirm the test notices. Follow-up: what is mutation testing?',
  ),

  q(
    '1.15',
    'technical',
    'mid',
    'When do you embed a sub-document and when do you reference another collection in MongoDB?',
    'A strong answer: embed what is read together and bounded in size; reference what grows without limit or is shared. Follow-up: what is the 16 MB document limit?',
  ),
  q(
    '1.15',
    'technical',
    'mid',
    'How does the field order of a compound index affect a MongoDB query?',
    'A strong answer: the same leftmost-prefix idea; order equality fields, then sort, then range, or the index cannot serve the query. Follow-up: how do you read explain()?',
  ),
  q(
    '1.15',
    'technical',
    'senior',
    'What are the limits of multi-document transactions in MongoDB, and when would you design to avoid needing them?',
    'A strong answer: they exist but cost performance and have limits; model the data so one document holds what must change together. Follow-up: what does that do to your schema?',
  ),

  q(
    '1.16',
    'technical',
    'mid',
    'What makes something safe to cache, and what makes it dangerous?',
    'A strong answer: safe is read-mostly, the same for everyone and tolerant of staleness; dangerous is per-user or permission-dependent data. Follow-up: how could a cache key leak data?',
  ),
  q(
    '1.16',
    'technical',
    'mid',
    'Describe cache-aside with a TTL and the hardest problem it leaves you with.',
    'A strong answer: read through on a miss and expire by time; invalidating stale data after a write is the hard part. Follow-up: what is a cache stampede?',
  ),
  q(
    '1.16',
    'technical',
    'senior',
    'A popular cached item expires and a thousand requests hit the database at once. What is this and how do you prevent it?',
    'A strong answer: a cache stampede; coalesce requests, take a lock, jitter the TTLs or serve stale while refreshing. Follow-up: how would you test it?',
  ),

  // ---- Stage 2 ----
  q(
    '2.1',
    'screening',
    'junior',
    'Why is console.log not an observability strategy for a production server?',
    'A strong answer: no structure, levels, correlation or central search; it does not scale past one person watching one terminal. Follow-up: what should a log line contain?',
  ),
  q(
    '2.1',
    'technical',
    'mid',
    'How do you keep secrets and personal data out of logs?',
    'A strong answer: redact known paths at the logger, never log request bodies or tokens by default, and test for it. Follow-up: what about error objects?',
  ),
  q(
    '2.1',
    'technical',
    'senior',
    'Logging every request at high volume is expensive. How do you cut the noise without losing the ability to debug?',
    'A strong answer: drop or sample health checks, use levels, keep structure for filtering and keep errors and slow requests at full detail. Follow-up: how does cost scale with volume?',
  ),

  q(
    '2.2',
    'technical',
    'mid',
    'Metrics, logs and traces: what question does each answer best?',
    'A strong answer: metrics tell you something is wrong and how bad, logs say what happened, traces show where the time went across services. Follow-up: which do you open first in an incident?',
  ),
  q(
    '2.2',
    'technical',
    'senior',
    'What is a span, and how does context pass from one service to the next?',
    'A strong answer: a timed unit of work with a parent; a trace id travels in headers (traceparent) so the next service continues the same trace. Follow-up: what breaks propagation?',
  ),
  q(
    '2.2',
    'technical',
    'senior',
    'A request is slow in production but fast locally. How do you find out why from telemetry alone?',
    'A strong answer: open the trace of a slow request, find the longest span (database, dependency, queue), and compare percentiles and recent changes. Follow-up: what if there is no trace?',
  ),

  q(
    '2.3',
    'technical',
    'mid',
    'What is the difference between a liveness and a readiness probe?',
    'A strong answer: liveness asks to restart a stuck process, readiness asks whether to send traffic now; a database outage should usually fail readiness, not liveness. Follow-up: why not restart on a database failure?',
  ),
  q(
    '2.3',
    'technical',
    'senior',
    'What is an SLO, and why alert on symptoms instead of causes?',
    'A strong answer: a target for user-visible reliability; symptom alerts (errors, latency) page for what users feel while cause alerts create noise. Follow-up: what is an error budget?',
  ),
  q(
    '2.3',
    'behavioural',
    'mid',
    'An alert fires every night and nobody acts on it. What do you do?',
    'A strong answer: fix or delete it, because an ignored alert trains people to ignore alerts; tune the threshold, add a runbook or make it a ticket. Follow-up: how do you choose a threshold?',
  ),

  q(
    '2.4',
    'technical',
    'mid',
    'Why do retries need exponential backoff and jitter?',
    'A strong answer: without them clients retry in lockstep and turn an outage into a retry storm; jitter spreads the load. Follow-up: which failures are safe to retry?',
  ),
  q(
    '2.4',
    'technical',
    'senior',
    'Explain a circuit breaker and when it helps.',
    'A strong answer: stop calling a failing dependency for a while to protect it and fail fast, then probe to recover. Follow-up: what do you return in the meantime?',
  ),
  q(
    '2.4',
    'technical',
    'mid',
    'What should a server do when it receives SIGTERM during a deploy?',
    'A strong answer: stop accepting new connections, finish in-flight requests, close resources and exit before the kill timeout. Follow-up: what about long-running jobs?',
  ),

  q(
    '2.5',
    'technical',
    'senior',
    'A client retries a payment request after a timeout. How do you avoid charging twice?',
    'A strong answer: an idempotency key stored with the first result, so a repeat returns it instead of running again. Follow-up: how long do you keep keys?',
  ),
  q(
    '2.5',
    'screening',
    'junior',
    'Why does a disabled submit button not prevent a duplicate request?',
    'A strong answer: a flaky-network retry, a second tab or a script can still send it, so the guarantee has to be on the server. Follow-up: where would you put it?',
  ),
  q(
    '2.5',
    'technical',
    'senior',
    'What does the outbox pattern solve?',
    'A strong answer: writing to the database and publishing a message atomically; write the event in the same transaction and publish it afterwards so neither is lost. Follow-up: what delivery guarantee results?',
  ),

  q(
    '2.6',
    'screening',
    'junior',
    'How do you prevent SQL injection, and why is escaping by hand not the answer?',
    'A strong answer: parameterised queries, so data can never become code; hand escaping is easy to get wrong. Follow-up: what about dynamic column names?',
  ),
  q(
    '2.6',
    'technical',
    'mid',
    'What is CSRF, and how do SameSite cookies and an Origin check help?',
    'A strong answer: a malicious site makes the browser send your cookies; SameSite and verifying Origin on state-changing requests stop most of it. Follow-up: does CORS prevent it?',
  ),
  q(
    '2.6',
    'technical',
    'mid',
    'Where should secrets live, and what is wrong with a secret in a pipeline variable or the repository?',
    'A strong answer: a secret manager with a managed identity; variables leak into logs and repositories keep history forever. Follow-up: how do you rotate one?',
  ),

  q(
    '2.7',
    'technical',
    'mid',
    'Why do percentiles matter more than the average for latency?',
    'A strong answer: averages hide the slow tail that users actually feel; p95 and p99 show the worst-case experience. Follow-up: why can p50 look healthy during an incident?',
  ),
  q(
    '2.7',
    'technical',
    'mid',
    'A page is slow. How do you decide whether it is the query, the render or the network?',
    'A strong answer: measure each (query plan and timing, server time, then the browser profiler), change one thing and measure again. Follow-up: which tools?',
  ),
  q(
    '2.7',
    'technical',
    'senior',
    'How would you size a database connection pool?',
    'A strong answer: bounded by what the database can run at once, not by request count; too many connections hurts; measure under load. Follow-up: what happens when the pool is exhausted?',
  ),

  q(
    '2.8',
    'technical',
    'mid',
    'What work should not happen inside an HTTP request?',
    'A strong answer: anything slow, retryable or best-effort, such as email, reports and third-party calls; queue it and respond quickly. Follow-up: what does the user see meanwhile?',
  ),
  q(
    '2.8',
    'technical',
    'senior',
    'What is a dead-letter queue, and what is a poison message?',
    'A strong answer: a message that keeps failing moves to a DLQ after N attempts so it stops blocking the others and can be inspected. Follow-up: how do you replay it?',
  ),
  q(
    '2.8',
    'system-design',
    'senior',
    'What ordering guarantees does a queue give, and do you actually need them?',
    'A strong answer: often none across consumers; ordering costs throughput, so make handlers tolerate reordering or partition by key. Follow-up: what is a competing consumer?',
  ),

  q(
    '2.9',
    'technical',
    'mid',
    'Your nightly job runs in two instances of the app. What goes wrong and how do you fix it?',
    'A strong answer: it runs twice; use a distributed lock or a single scheduler and make the job idempotent. Follow-up: what if the lock holder dies?',
  ),
  q(
    '2.9',
    'technical',
    'mid',
    'How do you notice that a scheduled job has silently stopped running?',
    'A strong answer: record the last success and alert when it is stale; “no errors” proves nothing. Follow-up: how do you handle a missed run?',
  ),
  q(
    '2.9',
    'technical',
    'senior',
    'A job is scheduled for 02:30 local time. What can go wrong twice a year?',
    'A strong answer: that time may not exist or may happen twice at daylight-saving changes; schedule in UTC or handle the gap and overlap explicitly. Follow-up: what does your cron library do?',
  ),

  q(
    '2.10',
    'screening',
    'junior',
    'Why does the order of instructions in a Dockerfile matter?',
    'A strong answer: layer caching, so put rarely changing steps (dependency install) before frequently changing ones (source copy). Follow-up: how does a multi-stage build help?',
  ),
  q(
    '2.10',
    'technical',
    'mid',
    'Why run a container as a non-root user on a minimal base image?',
    'A strong answer: it limits the damage of a compromise and shrinks the attack surface; fewer packages, fewer vulnerabilities. Follow-up: what breaks when you do?',
  ),
  q(
    '2.10',
    'technical',
    'mid',
    'What is the difference between build-time and runtime configuration for an image?',
    'A strong answer: build-time values are baked into the image and visible in its layers; runtime config comes from the environment so one image runs everywhere. Follow-up: where do secrets go?',
  ),

  q(
    '2.11',
    'screening',
    'junior',
    'If a check is not in the pipeline, why does it effectively not exist?',
    'A strong answer: manual checks are skipped under pressure; the pipeline makes them automatic and visible on every change. Follow-up: what should run on commit versus on merge?',
  ),
  q(
    '2.11',
    'technical',
    'senior',
    'How should database migrations be handled in a deployment pipeline?',
    'A strong answer: a separate, ordered stage that runs once before the new code, with backwards-compatible changes so old and new code both work. Follow-up: what does a rollback do to the database?',
  ),
  q(
    '2.11',
    'system-design',
    'senior',
    'Compare rolling, blue-green and canary deployments.',
    'A strong answer: rolling replaces gradually, blue-green switches traffic between two full environments, canary exposes a small share first; the trade-offs are cost, rollback speed and risk. Follow-up: which needs the most database care?',
  ),

  q(
    '2.12',
    'technical',
    'senior',
    'How do you process a 2 GB CSV upload without running out of memory?',
    'A strong answer: stream and parse row by row with backpressure, validate incrementally and write in batches. Follow-up: where is the file stored?',
  ),
  q(
    '2.12',
    'system-design',
    'mid',
    'A report takes a minute to generate. How should the API behave?',
    'A strong answer: start an asynchronous job, return an id, let the client poll or be notified, then offer a download link. Follow-up: how long do you keep the file?',
  ),
  q(
    '2.12',
    'technical',
    'mid',
    'What are the risks of letting users upload files, and how do you reduce them?',
    'A strong answer: size and type limits, content sniffing, virus scanning, and storing files outside the web root under generated names. Follow-up: what about CSV formula injection?',
  ),

  q(
    '2.13',
    'technical',
    'mid',
    'What do SPF, DKIM and DMARC do for email you send?',
    'A strong answer: they prove the sender is authorised and let receivers reject spoofed mail; without them mail lands in spam. Follow-up: how do you handle bounces?',
  ),
  q(
    '2.13',
    'technical',
    'mid',
    'How do you retry a failed notification without spamming the user?',
    'A strong answer: idempotent sends with a dedupe key, bounded retries with backoff, and respect for preferences and unsubscribe. Follow-up: how do you batch into a digest?',
  ),
  q(
    '2.13',
    'system-design',
    'mid',
    'How would you store in-app notifications and their read state?',
    'A strong answer: a row per recipient holding a type and ids (not copies of content) and a read timestamp, indexed for “unread for user”; show content only while the user can still see the source. Follow-up: what about retention?',
  ),

  q(
    '2.14',
    'technical',
    'mid',
    'Polling, server-sent events or WebSockets: how do you choose?',
    'A strong answer: polling is simplest, SSE suits one-way server push over HTTP, WebSockets suit two-way; consider proxies, scaling and reconnection. Follow-up: which fits a notification badge?',
  ),
  q(
    '2.14',
    'system-design',
    'senior',
    'Your WebSocket server runs on three instances. Why does a message sometimes not reach the user?',
    'A strong answer: the user is connected to a different instance; use a shared backplane (pub/sub) so any instance can deliver. Follow-up: how do you authenticate the socket?',
  ),
  q(
    '2.14',
    'technical',
    'senior',
    'A client loses its connection for a minute. How does it catch up on missed messages?',
    'A strong answer: reconnect with a last-seen id and replay from storage, or refetch the state. Follow-up: how do you avoid duplicates?',
  ),

  q(
    '2.15',
    'technical',
    'mid',
    'How do you verify that an incoming webhook really came from the provider?',
    'A strong answer: verify the signature over the raw body with a shared secret and check a timestamp to stop replays. Follow-up: why respond quickly and process asynchronously?',
  ),
  q(
    '2.15',
    'system-design',
    'senior',
    'A partner API goes down for an hour. What should your system do?',
    'A strong answer: timeouts, retries with backoff, a circuit breaker, queue the work, degrade gracefully and alert. Follow-up: how do you test this without calling the partner?',
  ),
  q(
    '2.15',
    'technical',
    'mid',
    'How do you test an integration without hitting the real partner?',
    'A strong answer: contract tests and a fake or recorded partner server, a sandbox for end-to-end checks, and never real credentials in tests. Follow-up: how do you detect the partner changing?',
  ),

  q(
    '2.16',
    'technical',
    'mid',
    'What is a managed identity, and why is it better than a client secret?',
    'A strong answer: the platform gives your app an identity, so there is no secret to store, leak or rotate. Follow-up: what is the difference between system-assigned and user-assigned?',
  ),
  q(
    '2.16',
    'technical',
    'mid',
    'How do Key Vault references let an app use a secret without holding it in its configuration?',
    'A strong answer: app settings point at the vault and the platform resolves the value at runtime using the app’s identity and role assignment. Follow-up: how does rotation reach the app?',
  ),
  q(
    '2.16',
    'technical',
    'senior',
    'Explain the on-behalf-of flow.',
    'A strong answer: a middle-tier API exchanges the caller’s token for a new token to call a downstream API as that user, preserving identity and permissions. Follow-up: how does consent work?',
  ),

  q(
    '2.17',
    'system-design',
    'senior',
    'How do you choose between App Service, Container Apps and Functions?',
    'A strong answer: by control, scaling model, cold start and operations; App Service is simple web hosting, Container Apps suits containers and scale-to-zero, Functions suit event-driven code. Follow-up: what would you pick for this API and why?',
  ),
  q(
    '2.17',
    'system-design',
    'senior',
    'What does high availability mean for a managed PostgreSQL server, and what does it not give you?',
    'A strong answer: a standby in another zone for failover, not protection from bad data or deletion; backups and point-in-time restore still matter. Follow-up: how do you test a restore?',
  ),
  q(
    '2.17',
    'technical',
    'senior',
    'What is a partition key in Cosmos DB, and what happens if you choose a bad one?',
    'A strong answer: it decides data distribution and query cost; a hot or low-cardinality key causes throttling and cross-partition queries. Follow-up: what are request units?',
  ),

  q(
    '2.18',
    'technical',
    'mid',
    'Why should large uploads go straight to blob storage instead of through your API?',
    'A strong answer: it avoids tying up API memory and bandwidth; the API issues a short-lived SAS token and storage does the transfer. Follow-up: how do you limit what the token allows?',
  ),
  q(
    '2.18',
    'technical',
    'mid',
    'What does a CDN cache, and what must you be careful not to cache?',
    'A strong answer: static, public content; never per-user or authenticated responses unless they are keyed correctly. Follow-up: how do you invalidate?',
  ),
  q(
    '2.18',
    'system-design',
    'senior',
    'What do private endpoints change about how your app reaches a database or storage account?',
    'A strong answer: traffic stays on the private network with no public exposure, which needs DNS and virtual-network integration. Follow-up: how do you reach it from your laptop?',
  ),

  // ---- Stage 3 ----
  q(
    '3.1',
    'system-design',
    'senior',
    'What does the CAP theorem actually say, and why is PACELC more useful in practice?',
    'A strong answer: during a partition you choose consistency or availability; PACELC adds the latency-versus-consistency trade-off when there is no partition. Follow-up: where does your database sit?',
  ),
  q(
    '3.1',
    'system-design',
    'senior',
    'Why can you not rely on timestamps from two servers to order events?',
    'A strong answer: clocks drift and skew; use logical clocks, a single sequencer or the database to order. Follow-up: what does “happened-before” mean?',
  ),
  q(
    '3.1',
    'system-design',
    'lead',
    'When is distribution a cost you should refuse?',
    'A strong answer: when one well-run node meets the need; distribution adds failure modes, latency and operational burden, so accept it only for a clear benefit. Follow-up: what benefit are you buying?',
  ),

  q(
    '3.2',
    'system-design',
    'senior',
    'Explain the difference between a command, an event and a query.',
    'A strong answer: a command asks for something to happen and can be refused, an event states something that happened, a query reads. Follow-up: who owns each?',
  ),
  q(
    '3.2',
    'system-design',
    'lead',
    'What does event sourcing cost, and when is it worth it?',
    'A strong answer: storage, projections, schema evolution and complexity; worth it when the history itself is the business value. Follow-up: how do you change an old event?',
  ),
  q(
    '3.2',
    'system-design',
    'lead',
    'How do you run a multi-step business process across services without a distributed transaction?',
    'A strong answer: a saga of local transactions with compensating actions, or a process manager; accept eventual consistency. Follow-up: what if a compensation fails?',
  ),

  q(
    '3.3',
    'system-design',
    'lead',
    'Why is a shared database between services usually an anti-pattern, and when might it be right anyway?',
    'A strong answer: it couples services through the schema and hides ownership; acceptable early, within one team, or inside a modular monolith. Follow-up: how do you evolve it later?',
  ),
  q(
    '3.3',
    'system-design',
    'senior',
    'How would you separate analytics from the transactional database?',
    'A strong answer: replicate or stream into a warehouse or read model so heavy queries never hurt production. Follow-up: how fresh must the data be?',
  ),
  q(
    '3.3',
    'system-design',
    'lead',
    'How do you isolate tenants at the data tier, and what does each option cost?',
    'A strong answer: row-level (tenant id plus policy), schema per tenant or database per tenant; more isolation costs more operations and migrations. Follow-up: how do you prove isolation?',
  ),

  q(
    '3.4',
    'system-design',
    'mid',
    'Why does statelessness enable horizontal scaling?',
    'A strong answer: any instance can serve any request, so you add instances freely and state moves to a shared store. Follow-up: what state hides in memory?',
  ),
  q(
    '3.4',
    'system-design',
    'senior',
    'Your API is slow under load. How do you find the real bottleneck before adding servers?',
    'A strong answer: measure CPU, memory, event loop, database and downstream calls; scaling the wrong tier changes nothing. Follow-up: how does Amdahl’s law apply?',
  ),
  q(
    '3.4',
    'system-design',
    'senior',
    'What is queue-based load levelling?',
    'A strong answer: put a queue between a bursty producer and a slower consumer so the consumer works at a steady rate. Follow-up: what happens when the queue grows without bound?',
  ),

  q(
    '3.5',
    'system-design',
    'senior',
    'If two components that are both required each have 99.9% availability, what is the combined availability?',
    'A strong answer: about 99.8%, because you multiply; every required dependency lowers the total. Follow-up: how do you raise it?',
  ),
  q(
    '3.5',
    'system-design',
    'lead',
    'Explain RTO and RPO, and who decides them.',
    'A strong answer: how long you can be down and how much data you can lose; they are business inputs that drive cost and design, not engineering preferences. Follow-up: how do you check them?',
  ),
  q(
    '3.5',
    'system-design',
    'lead',
    'Why is “we have backups” not an answer to disaster recovery?',
    'A strong answer: a backup that was never restored is a hope; rehearse restores, time them and write the steps down. Follow-up: which features degrade first in a partial outage?',
  ),

  q(
    '3.6',
    'system-design',
    'senior',
    'Walk through STRIDE on one feature of a system you know.',
    'A strong answer: spoofing, tampering, repudiation, information disclosure, denial of service and elevation of privilege, each tied to a trust boundary and a mitigation. Follow-up: what did you rank highest?',
  ),
  q(
    '3.6',
    'system-design',
    'senior',
    'What is defence in depth, with an example for data access?',
    'A strong answer: several independent layers so one failure is not fatal, such as authorisation in the service, in the query and in the database. Follow-up: what does each layer cost?',
  ),
  q(
    '3.6',
    'system-design',
    'lead',
    'How do audit trails support non-repudiation?',
    'A strong answer: tamper-resistant records of who did what let you prove an action happened and by whom; they need identity, integrity and retention. Follow-up: what weakens them?',
  ),

  q(
    '3.7',
    'system-design',
    'lead',
    'When is a modular monolith a better choice than microservices?',
    'A strong answer: small teams, unclear boundaries and a need for simple operations and transactions; split later when team or scaling pressure is real. Follow-up: how does team structure affect this?',
  ),
  q(
    '3.7',
    'system-design',
    'lead',
    'What is a distributed monolith, and how do teams end up with one?',
    'A strong answer: services that must deploy and change together, sharing a database or making chatty calls; usually split by technical layer instead of business capability. Follow-up: how do you recover?',
  ),
  q(
    '3.7',
    'system-design',
    'senior',
    'How do you stop an API change from breaking many consumers?',
    'A strong answer: contract tests (for example Pact), versioning and deprecation, and consumer-driven contracts. Follow-up: who owns the contract?',
  ),

  q(
    '3.8',
    'system-design',
    'senior',
    'Explain the strangler fig pattern with an example.',
    'A strong answer: route a slice of traffic to a new implementation behind a facade, grow it and retire the old part, while the old system keeps working throughout. Follow-up: how do you choose the first slice?',
  ),
  q(
    '3.8',
    'system-design',
    'lead',
    'How do you move data from a legacy system with no downtime?',
    'A strong answer: backfill, dual-write or change-data-capture, verify, then cut over, keeping a rollback. Follow-up: what if the two systems disagree?',
  ),
  q(
    '3.8',
    'behavioural',
    'lead',
    'When should you decide not to migrate?',
    'A strong answer: when cost and risk exceed the value, the system is stable and rarely changes, or a smaller targeted fix meets the goal. Follow-up: how do you present that to a client?',
  ),

  q(
    '3.9',
    'behavioural',
    'lead',
    'How do you structure a decision so others can act on it and challenge it?',
    'A strong answer: state the options, criteria and constraints and the choice, and record what was rejected and why in a short decision record. Follow-up: when do you revisit it?',
  ),
  q(
    '3.9',
    'behavioural',
    'lead',
    'A colleague challenges your design in a review. How do you respond?',
    'A strong answer: listen for the underlying concern, test the claim against the criteria, concede what holds and defend what is evidenced. Follow-up: tell me about a time you changed your mind.',
  ),
  q(
    '3.9',
    'behavioural',
    'lead',
    'How would you mentor someone through their first backend feature without taking it over?',
    'A strong answer: agree the outcome, let them plan, review the plan, ask questions instead of giving answers and check understanding with no assistant open. Follow-up: how would you estimate it?',
  ),
];
