import { loadConfig } from '../config/env.js';
import { createDb } from '../db/prisma.js';
import { addLearningQuestions } from './learning.js';

// Usage: npm run seed:learning -w @qb/api
// Adds the React to Full Stack 201 interview questions to a database that is already seeded (the normal seed refuses a
// non-empty database on purpose). Safe to run again: a question that is already there is skipped.
const db = createDb(loadConfig().DATABASE_URL);
try {
  const r = await addLearningQuestions(db);
  console.log(`learning questions: ${r.created} added, ${r.skipped} already there`);
} finally {
  await db.$disconnect();
}
