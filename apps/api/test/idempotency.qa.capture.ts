/**
 * QA evidence capture for T-42 (docs/qa/t-42-idempotency). Not a test file.
 * It is a no-op unless QA_CAPTURE=1, so a normal `npm test` never writes into docs/. When on, it renders REAL supertest
 * request/response objects as .http text, redacting cookies, bearer tokens, JWTs, password hashes and e-mail addresses.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ON = process.env.QA_CAPTURE === '1';
const DIR = fileURLToPath(new URL('../../../docs/qa/t-42-idempotency/evidence/', import.meta.url));

export const redact = (s: string) =>
  s
    .replace(/eyJ[A-Za-z0-9_.-]+/g, '<redacted>')
    .replace(/qbk_[A-Za-z0-9_-]{20,}/g, '<redacted>')
    .replace(/argon2[^\s"']*/gi, '<redacted>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<redacted-email>');

interface Res {
  status: number;
  headers: Record<string, unknown>;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  req?: any;
}

/** Renders one exchange. `body` is what the test sent (supertest does not keep it on the response). */
export function render(res: Res, body?: unknown, label?: string): string {
  const req = res.req;
  const reqHeaders: Record<string, unknown> = req?.getHeaders?.() ?? {};
  const out: string[] = [];
  if (label) out.push(`### ${label}`);
  out.push(`${req?.method ?? '?'} ${req?.path ?? '?'} HTTP/1.1`);
  for (const [k, v] of Object.entries(reqHeaders)) {
    const secret = /^(cookie|authorization)$/i.test(k);
    out.push(`${k}: ${secret ? '<redacted>' : String(v)}`);
  }
  if (body !== undefined) out.push('', typeof body === 'string' ? body : JSON.stringify(body));
  out.push('', `HTTP/1.1 ${res.status}`);
  for (const [k, v] of Object.entries(res.headers)) {
    out.push(`${k}: ${/^set-cookie$/i.test(k) ? '<redacted>' : String(v)}`);
  }
  out.push('', res.text.length > 4000 ? `${res.text.slice(0, 4000)}...[truncated]` : res.text, '');
  return redact(out.join('\n'));
}

export type Exchange = { res: Res; body?: unknown; label?: string };

/** Writes `<name>.http` (one or more exchanges, in order). */
export function evidence(name: string, ...ex: Exchange[]) {
  if (!ON) return;
  mkdirSync(DIR, { recursive: true });
  writeFileSync(
    `${DIR}${name}.http`,
    ex.map((e) => render(e.res, e.body, e.label)).join('\n----\n'),
  );
}

/** Writes arbitrary captured text (a table computed by the test from real responses). */
export function evidenceText(name: string, text: string) {
  if (!ON) return;
  mkdirSync(DIR, { recursive: true });
  writeFileSync(`${DIR}${name}`, redact(text));
}

/** Appends a titled block to verified-secure.txt (attacks that did NOT break the feature). */
export function verified(title: string, ...ex: Exchange[]) {
  if (!ON) return;
  mkdirSync(DIR, { recursive: true });
  appendFileSync(
    `${DIR}verified-secure.txt`,
    `\n========== ${title} ==========\n${ex.map((e) => render(e.res, e.body, e.label)).join('\n----\n')}\n`,
  );
}

export const verifiedNote = (title: string, text: string) => {
  if (!ON) return;
  mkdirSync(DIR, { recursive: true });
  appendFileSync(
    `${DIR}verified-secure.txt`,
    `\n========== ${title} ==========\n${redact(text)}\n`,
  );
};
