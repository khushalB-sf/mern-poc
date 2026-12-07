-- The "Learning module" tag category (React to Full Stack 201, modules 1.1 to 3.9). Data only: no schema change.
-- Idempotent on purpose: a FRESH database runs this migration and THEN the seed (which also makes sure the category
-- exists), and an EXISTING database only ever runs this. Either order must work, so every INSERT ignores a row that is
-- already there. Generated from apps/api/src/seed/learning201.ts; a test fails if the two ever disagree.
INSERT INTO "tag_category" ("id", "slug", "name")
VALUES (gen_random_uuid(), 'learning-module', 'Learning module')
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "tag" ("id", "category_id", "value", "label")
SELECT gen_random_uuid(), c."id", m."value", m."label"
FROM "tag_category" c
CROSS JOIN (VALUES
  ('1.1', '1.1 The server as a runtime'),
  ('1.2', '1.2 Project structure and configuration'),
  ('1.3', '1.3 HTTP as an author'),
  ('1.4', '1.4 Routing and middleware'),
  ('1.5', '1.5 Application architecture'),
  ('1.6', '1.6 Relational data and SQL'),
  ('1.7', '1.7 Migrations'),
  ('1.8', '1.8 Transactions and concurrency'),
  ('1.9', '1.9 Authentication'),
  ('1.10', '1.10 Authorization'),
  ('1.11', '1.11 Querying at scale'),
  ('1.12', '1.12 Time, money and locale'),
  ('1.13', '1.13 Audit trails'),
  ('1.14', '1.14 Testing on the server'),
  ('1.15', '1.15 Document databases'),
  ('1.16', '1.16 Caching fundamentals'),
  ('2.1', '2.1 Logging'),
  ('2.2', '2.2 Telemetry and tracing'),
  ('2.3', '2.3 Health checks and alerting'),
  ('2.4', '2.4 Resilience'),
  ('2.5', '2.5 Idempotency'),
  ('2.6', '2.6 Security'),
  ('2.7', '2.7 Performance'),
  ('2.8', '2.8 Background processing and messaging'),
  ('2.9', '2.9 Scheduled and recurring work'),
  ('2.10', '2.10 Docker'),
  ('2.11', '2.11 CI/CD'),
  ('2.12', '2.12 File processing and reporting'),
  ('2.13', '2.13 Notifications and email'),
  ('2.14', '2.14 Real-time'),
  ('2.15', '2.15 Webhooks and third-party integration'),
  ('2.16', '2.16 Azure identity and secrets'),
  ('2.17', '2.17 Azure compute and data'),
  ('2.18', '2.18 Azure storage and edge'),
  ('3.1', '3.1 Distributed systems'),
  ('3.2', '3.2 Event-driven architecture'),
  ('3.3', '3.3 Data architecture'),
  ('3.4', '3.4 Scalability'),
  ('3.5', '3.5 Availability and disaster recovery'),
  ('3.6', '3.6 Security architecture'),
  ('3.7', '3.7 Decomposition and integration'),
  ('3.8', '3.8 Migration and modernization'),
  ('3.9', '3.9 Trade-offs and leadership')
) AS m ("value", "label")
WHERE c."slug" = 'learning-module'
ON CONFLICT ("category_id", "value") DO NOTHING;
