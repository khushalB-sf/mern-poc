/**
 * The correlation id, in a real browser (T-39). The unit tests prove the client makes a valid `traceparent` and the server
 * labels its logs with it; this proves the two meet THROUGH the real stack: what the browser sent is what the API answered with.
 * (The log lines themselves are proved in apps/api/test/trace.test.ts; a browser cannot read the server's log.)
 */
import { expect, test } from '@playwright/test';

const PASSWORD = 'Passw0rd!demo';
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

test('every API call of the browser carries a traceparent, and the API answers with the same trace id', async ({
  page,
}) => {
  const pairs: { sent: string; got: string | undefined; url: string }[] = [];
  page.on('response', (res) => {
    const req = res.request();
    if (!new URL(req.url()).pathname.startsWith('/api/')) return; // not Vite serving src/shared/api/*.ts
    pairs.push({
      url: new URL(req.url()).pathname,
      sent: req.headers().traceparent ?? '',
      got: res.headers()['x-trace-id'],
    });
  });

  await page.goto('/login');
  await page.getByLabel('Email').fill('isabella.nguyen@mailinator.com');
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  // A reload makes the page ask the API again (a cached list would make no call), however the earlier steps were timed.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await expect.poll(() => pairs.length).toBeGreaterThan(3);

  expect(pairs.length).toBeGreaterThan(3);
  for (const p of pairs) {
    const m = TRACEPARENT.exec(p.sent);
    expect(m, `${p.url} sent a valid traceparent`).not.toBeNull();
    expect(p.got, `${p.url} answered with the same trace id`).toBe(m![1]);
  }
  // Different calls are different traces.
  expect(new Set(pairs.map((p) => p.got)).size).toBeGreaterThan(2);
});
