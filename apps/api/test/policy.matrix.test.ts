import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ACTORS, runLists, runMatrix, type Matrix } from './policy.matrix.js';
import { LISTS, MATRIX } from './policy.matrix.expected.js';
import { buildWorld, makeApp, makeDb, resetDb, type World } from './helpers.js';

const db = makeDb();
const { app } = makeApp(db, { RATE_LIMIT_API_PER_MIN: '100000' });
let world: World;
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

const FILE = fileURLToPath(new URL('./policy.matrix.expected.ts', import.meta.url));
const render = (name: string, m: Matrix) =>
  `export const ${name}: Record<string, string> = {\n${Object.entries(m)
    .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`)
    .join('\n')}\n};\n`;

/** The keys that are in `a` and not in `b`, then the entries that differ: the whole message a reviewer needs. */
const diff = (actual: Matrix, expected: Matrix) => ({
  noExpectation: Object.keys(actual).filter((k) => !(k in expected)),
  noLongerProduced: Object.keys(expected).filter((k) => !(k in actual)),
  changed: Object.keys(actual)
    .filter((k) => k in expected && actual[k] !== expected[k])
    .map((k) => ({ case: k, was: expected[k], now: actual[k] })),
});

describe('T-34 permission matrix: what the API does, per actor, per question state', () => {
  it(`actor order in every row: ${ACTORS.join(' ')}`, async () => {
    const matrix = await runMatrix(app, db, world);
    // The lists are counted from a clean database: the rows the writes above made would change every count.
    await resetDb(db);
    world = await buildWorld(db);
    const lists = await runLists(app, db, world);
    // UPDATE_MATRIX=1 rewrites the table. The diff in the pull request is then the thing a reviewer reads.
    if (process.env.UPDATE_MATRIX === '1') {
      writeFileSync(
        FILE,
        `// Written by test/policy.matrix.test.ts (UPDATE_MATRIX=1). Read the diff of this file in review: every changed cell is a\n// change of who may do what. Actor order in every row of MATRIX: ${ACTORS.join(' ')}\n${render('MATRIX', matrix)}\n${render('LISTS', lists)}`,
      );
      return;
    }
    expect(diff(matrix, MATRIX)).toEqual({ noExpectation: [], noLongerProduced: [], changed: [] });
    expect(diff(lists, LISTS)).toEqual({ noExpectation: [], noLongerProduced: [], changed: [] });
  }, 120_000);
});
