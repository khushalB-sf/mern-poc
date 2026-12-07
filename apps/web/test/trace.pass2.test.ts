/**
 * T-39 QA pass 2: attacks on the fix for F2 (an all-zero random draw is repaired by setting the last bit, no loop).
 * Covers what the pass-1 test did not: the 8-byte span id (a hard-coded index would miss it), exactly one draw, which buffers
 * are touched, the header the server will parse, and what a stuck random source now produces.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newTraceId, traceparent } from '../src/shared/api/trace';

afterEach(() => vi.restoreAllMocks());

// The W3C rule (version 00, lower-case hex, neither id all zero), same as the server's parseTraceparent.
const W3C = /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/;

const stub = (fill: (buf: Uint8Array) => void) => {
  const calls: number[] = [];
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(((buf: Uint8Array) => {
    calls.push(buf.length);
    fill(buf);
    return buf;
  }) as never);
  return calls;
};

describe('F2 (fixed): the all-zero repair', () => {
  it('the SPAN id (8 bytes) is repaired too, not only the 16-byte trace id', () => {
    stub((b) => b.fill(0));
    const h = traceparent(newTraceId());
    expect(h).toBe(`00-${'00'.repeat(15)}01-${'00'.repeat(7)}01-01`);
    expect(h).toMatch(W3C);
  });

  it('one draw per id, no second attempt: 16 bytes then 8 bytes, nothing else', () => {
    const calls = stub((b) => b.fill(0));
    traceparent(newTraceId());
    expect(calls).toEqual([16, 8]);
  });

  it.each([
    ['first byte set', (b: Uint8Array) => (b[0] = 1)],
    ['middle byte set', (b: Uint8Array) => (b[b.length >> 1] = 0x80)],
    ['only the last byte set (0x02)', (b: Uint8Array) => (b[b.length - 1] = 2)],
    ['only the last byte set to 0xff', (b: Uint8Array) => (b[b.length - 1] = 0xff)],
  ])('a non-zero draw is left exactly as drawn (%s)', (_name, fill) => {
    stub((b) => {
      b.fill(0);
      fill(b);
    });
    const id = newTraceId();
    expect(id).toHaveLength(32);
    expect(id).not.toBe(`${'00'.repeat(15)}01`); // not "repaired": repair would have turned a 0x02/0xff last byte into 0x01
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(parseInt(id, 16)).not.toBe(0);
  });

  it('the header built from the repaired ids is accepted by the W3C rule', () => {
    stub((b) => b.fill(0));
    for (let i = 0; i < 5; i++) expect(traceparent(newTraceId())).toMatch(W3C);
  });

  it('with the real random source: 20 000 ids and spans are valid, non-zero and unique', () => {
    const ids = new Set<string>();
    const spans = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const h = traceparent(newTraceId());
      expect(h).toMatch(W3C);
      ids.add(h.split('-')[1]!);
      spans.add(h.split('-')[2]!);
    }
    expect(ids.size).toBe(20_000);
    expect(spans.size).toBe(20_000);
  });

  // New behaviour of the fix, not covered before: with a source stuck at zero the loop is gone, but EVERY call now yields the same
  // trace id (0...01) and the same span id. Two unrelated requests, tabs or users then share one correlation id in the logs.
  it.fails(
    'a stuck random source gives distinct ids (it now gives one constant id for every request)',
    () => {
      stub((b) => b.fill(0));
      const ids = new Set(Array.from({ length: 100 }, () => newTraceId()));
      expect(ids.size).toBe(100);
    },
  );
});
