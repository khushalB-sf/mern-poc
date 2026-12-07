/**
 * The Idempotency-Key for the write a form is making (T-42, docs/201/T-42-idempotency-keys.md, Decision 5).
 *
 * The same request (a double click, a retry after a lost reply) gets the same key, so the server does it once. A request that is
 * not the same (the person fixed the text after an error) gets a new key: reusing the old one would be answered with a 422. `reset`
 * after a success, so the next action (an admin overturns a review, then approves again) is a new one.
 *
 * The key is kept in sessionStorage, per `scope` (`create`, or `review:<question id>`), not in component state (QA F2, F3):
 *  - leaving the form and coming back, or reloading, after a lost reply must still find the key, or the retry is a NEW action and
 *    is refused as a duplicate of the question the first attempt saved;
 *  - the scope names the action, so a decision on one question can never reuse the key of another;
 *  - sessionStorage belongs to one tab, so a second tab is a second action with its own key (the duplicate detector then applies).
 * What is stored is a hash of the request, not the draft text, so a half-written question is not left in the browser.
 */
const NS = 'qb-idem:';
interface Entry {
  fp: string;
  key: string;
}

// Only used when sessionStorage throws (blocked, or some private modes): then the key lives as long as the page.
const memory = new Map<string, Entry>();

// getRandomValues, not randomUUID: randomUUID exists only on https or localhost, and this app can be opened over plain http on a network address.
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

/** cyrb53: a quick, well-spread, NON-secret string hash. A collision only reuses a key for another request, which the server answers with a 422. */
function fingerprint(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

function load(scope: string): Entry | null {
  try {
    const raw = sessionStorage.getItem(NS + scope);
    const e = raw ? (JSON.parse(raw) as Partial<Entry>) : null;
    return e && typeof e.fp === 'string' && typeof e.key === 'string' ? (e as Entry) : null;
  } catch {
    return memory.get(scope) ?? null;
  }
}

function save(scope: string, entry: Entry) {
  try {
    sessionStorage.setItem(NS + scope, JSON.stringify(entry));
  } catch {
    memory.set(scope, entry);
  }
}

function clear(scope: string) {
  memory.delete(scope);
  try {
    sessionStorage.removeItem(NS + scope);
  } catch {
    /* nothing stored */
  }
}

export function useIdempotencyKey(scope: string) {
  return {
    keyFor(request: unknown): string {
      // `?? ''`: JSON.stringify(undefined) is undefined (QA F9).
      const fp = fingerprint(JSON.stringify(request) ?? '');
      const known = load(scope);
      if (known?.fp === fp) return known.key;
      const fresh = { fp, key: newKey() };
      save(scope, fresh);
      return fresh.key;
    },
    reset: () => clear(scope),
  };
}
