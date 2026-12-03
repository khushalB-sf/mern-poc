/**
 * T-39 subtask 4: custom spans for the search and the duplicate check. An in-memory tracer stands in for the SDK here (this file
 * is its own process, so registering it globally does not leak into other tests); the parent/child link to the database statements
 * is proved in telemetry.exporter.test.ts, where the real instrumentation runs.
 */
import { context, trace, SpanStatusCode } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findSimilarQuestions, searchQuestions } from '../src/modules/questions/question.repo.js';
import { withSpan } from '../src/spans.js';
import { addQuestion, buildWorld, makeDb, resetDb, type World } from './helpers.js';

const exporter = new InMemorySpanExporter();
const db = makeDb();
let world: World;
beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  );
});
beforeEach(async () => {
  exporter.reset();
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

const finished = () => exporter.getFinishedSpans();
/** Everything a span could leak, as text (a span itself has circular references, so it cannot be stringified whole). */
const dump = (spans: ReturnType<typeof finished>) =>
  JSON.stringify(
    spans.map((s) => ({
      name: s.name,
      attributes: s.attributes,
      events: s.events,
      status: s.status,
      links: s.links,
    })),
  );
const named = (n: string) => finished().filter((s) => s.name === n);
const SECRET = 'CANARY-QUESTION-TEXT-7c1d';

describe('withSpan', () => {
  it('ends the span, returns the value and records what was added', async () => {
    const out = await withSpan('t.ok', { a: 1 }, async (add) => {
      add({ b: true });
      return 42;
    });
    expect(out).toBe(42);
    const [span] = named('t.ok');
    expect(span!.attributes).toEqual({ a: 1, b: true });
    expect(span!.ended).toBe(true);
  });

  it('a throw ends the span as an ERROR, rethrows, and records no exception text', async () => {
    await expect(
      withSpan('t.fail', {}, async () => {
        throw new Error(`could not run: SELECT * FROM question WHERE text = '${SECRET}'`);
      }),
    ).rejects.toThrow('could not run');
    const [span] = named('t.fail');
    expect(span!.ended).toBe(true);
    expect(span!.status.code).toBe(SpanStatusCode.ERROR);
    expect(span!.events).toEqual([]); // no recordException: its message can quote a query
    expect(dump([span!])).not.toContain(SECRET);
  });

  it("a nested span is its parent's child", async () => {
    await withSpan('t.outer', {}, () => withSpan('t.inner', {}, async () => 1));
    const [outer] = named('t.outer');
    const [inner] = named('t.inner');
    expect(inner!.parentSpanContext?.spanId).toBe(outer!.spanContext().spanId);
    expect(inner!.spanContext().traceId).toBe(outer!.spanContext().traceId);
  });

  it('only numbers and booleans can be attributes: text is a type error', () => {
    // @ts-expect-error a string attribute is rejected at compile time
    void (() => withSpan('t.text', { query: 'a search term' }, async () => 1));
    expect(true).toBe(true);
  });
});

describe('questions.search', () => {
  const find = (over: Record<string, unknown> = {}) =>
    searchQuestions(
      db,
      { id: world.users.admin.id, role: 'ADMIN' },
      { limit: 20, offset: 0, tagGroups: [], ...over },
    );

  it('is one span with counts, flags and lengths, and what came back', async () => {
    for (let i = 0; i < 3; i++)
      await addQuestion(db, world, {
        text: `Explain closure number ${i} in detail?`,
        authorId: world.users.authorA.id,
      });
    const r = await find({
      q: 'closure',
      tagGroups: [[world.tags.get('technology:react')!]],
      limit: 2,
    });
    const [span] = named('questions.search');
    expect(span!.attributes).toMatchObject({
      'qb.search.has_keyword': true,
      'qb.search.keyword_length': 7,
      'qb.search.tag_groups': 1,
      'qb.search.page_size': 2,
      'qb.search.uses_cursor': false,
      'qb.search.results': r.items.length,
      'qb.search.total': r.total,
    });
    expect(span!.ended).toBe(true);
  });

  it('never carries the search text, whatever the filters', async () => {
    await addQuestion(db, world, {
      text: `A question about ${SECRET} wording?`,
      authorId: world.users.authorA.id,
    });
    await find({ q: SECRET });
    expect(finished()).toHaveLength(1);
    expect(JSON.stringify(finished().map((s) => s.attributes))).not.toContain(SECRET);
    expect(dump(finished())).not.toContain(SECRET);
  });

  it('a failing search (a bad cursor) still ends its span as an error', async () => {
    await expect(
      find({ q: 'closure', cursor: { at: '2026-01-01T00:00:00Z', id: world.users.admin.id } }),
    ).rejects.toThrow();
    const [span] = named('questions.search');
    expect(span!.ended).toBe(true);
    expect(span!.status.code).toBe(SpanStatusCode.ERROR);
  });
});

describe('questions.duplicate_check', () => {
  it('records the lengths and the number of matches, never the text', async () => {
    const text = `How does the event loop schedule ${SECRET} microtasks in Node?`;
    await addQuestion(db, world, { text, authorId: world.users.authorA.id });
    const matches = await findSimilarQuestions(
      db,
      { id: world.users.admin.id, role: 'ADMIN' },
      text,
      0.6,
    );
    expect(matches).toHaveLength(1);
    const [span] = named('questions.duplicate_check');
    expect(span!.attributes).toMatchObject({
      'qb.duplicate_check.text_length': text.length,
      'qb.duplicate_check.threshold': 0.6,
      'qb.duplicate_check.limit': 5,
      'qb.duplicate_check.excludes_self': false,
      'qb.duplicate_check.matches': 1,
    });
    expect(dump(finished())).not.toContain(SECRET);
  });

  it('an edit that excludes itself says so', async () => {
    const q = await addQuestion(db, world, {
      text: 'What is hoisting in JavaScript, exactly?',
      authorId: world.users.authorA.id,
    });
    await findSimilarQuestions(
      db,
      { id: world.users.admin.id, role: 'ADMIN' },
      'What is hoisting in JavaScript, exactly?',
      0.6,
      5,
      q.id,
    );
    expect(
      named('questions.duplicate_check')[0]!.attributes['qb.duplicate_check.excludes_self'],
    ).toBe(true);
    expect(named('questions.duplicate_check')[0]!.attributes['qb.duplicate_check.matches']).toBe(0);
  });
});
