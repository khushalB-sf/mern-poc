-- Rows for the migration check (apps/api/scripts/migration-check.ts). They are loaded into a database that has ONLY the
-- base branch's migrations applied, and then the branch's new migrations are applied on top. A migration that works on an
-- empty database but breaks on rows (NOT NULL without a default, a unique index over duplicate values, a type change that
-- cannot cast) fails here.
--
-- Plain SQL on purpose: the TypeScript seed is written for the NEWEST schema, but this has to fit the schema the base
-- branch has. The check reads this file from the base branch when it exists there. Keep it small, and touch only columns
-- that every schema version has; add rows for a table the first time a migration needs them.
INSERT INTO "department" ("id", "name", "description") VALUES
  ('10000000-0000-4000-8000-000000000001', 'Fixture Dept One', 'first'),
  ('10000000-0000-4000-8000-000000000002', 'Fixture Dept Two', NULL);

INSERT INTO "app_user" ("id", "email", "name", "password_hash", "role") VALUES
  ('20000000-0000-4000-8000-000000000001', 'fixture.admin@example.test', 'Fixture Admin', 'not-a-real-hash', 'ADMIN'),
  ('20000000-0000-4000-8000-000000000002', 'fixture.author@example.test', 'Fixture Author', 'not-a-real-hash', 'AUTHOR');

INSERT INTO "department_grant" ("user_id", "department_id") VALUES
  ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001');

INSERT INTO "tag_category" ("id", "slug", "name") VALUES
  ('30000000-0000-4000-8000-000000000001', 'fixture-category', 'Fixture category');

INSERT INTO "tag" ("id", "category_id", "value", "label") VALUES
  ('40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 'one', 'One');

INSERT INTO "question" ("id", "text", "answer_notes", "author_id", "department_id", "status") VALUES
  ('50000000-0000-4000-8000-000000000001', 'A global approved fixture question?', 'notes', '20000000-0000-4000-8000-000000000002', NULL, 'APPROVED'),
  ('50000000-0000-4000-8000-000000000002', 'A department-only pending fixture question?', '', '20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'PENDING');

INSERT INTO "question_tag" ("question_id", "tag_id") VALUES
  ('50000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001');
