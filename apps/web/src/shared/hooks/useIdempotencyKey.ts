import { useRef } from 'react';

// getRandomValues, not randomUUID: randomUUID exists only on https or localhost, and this app can be opened over plain http on a network address.
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

/**
 * The Idempotency-Key for the write a form is making (T-42, docs/201/T-42-idempotency-keys.md, Decision 5).
 *
 * The same request (a double click, a retry after a lost reply) gets the same key, so the server does it once. A request that is
 * not the same (the person fixed the text after an error) gets a new key: reusing the old one would be answered with a 422, or, if
 * the first attempt had in fact gone through, with the first question's answer. `reset` after a success, so the next action
 * (an admin overturns a review, then approves again) is a new one. A second tab has its own hook, so its own key.
 */
export function useIdempotencyKey() {
  const last = useRef<{ request: string; key: string } | null>(null);
  return {
    keyFor(request: unknown): string {
      const text = JSON.stringify(request);
      if (last.current?.request !== text) last.current = { request: text, key: newKey() };
      return last.current.key;
    },
    reset() {
      last.current = null;
    },
  };
}
