/**
 * T-39 QA: the person-facing half. When the API answers 500, the screen must show a reference, and it must be the trace id the
 * browser sent on THAT request (so it finds the log line), not a stale one. A 500 is faked at the network edge; everything else
 * is the real stack.
 */
import { expect, test } from '@playwright/test';

const PASSWORD = 'Passw0rd!demo';
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

test('a failing request shows (reference <id>) and the id is the one the browser sent on the last attempt', async ({
  page,
}) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill('isabella.nguyen@mailinator.com');
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();

  const sent: string[] = [];
  await page.route('**/api/notifications*', (route) => {
    sent.push(route.request().headers().traceparent ?? '');
    return route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'INTERNAL', message: 'Internal server error' } }),
    });
  });
  await page.goto('/notifications');
  // The query client retries a 5xx twice (about 1 s and 2 s later), so the message appears after the last attempt.
  const alert = page.getByText(/Internal server error \(reference [0-9a-f]{32}\)/);
  await expect(alert).toBeVisible({ timeout: 20_000 });
  const shown = /reference ([0-9a-f]{32})/.exec((await alert.textContent()) ?? '')![1];
  expect(sent.length).toBeGreaterThanOrEqual(2);
  for (const h of sent) expect(TRACEPARENT.test(h), h).toBe(true);
  const ids = sent.map((h) => TRACEPARENT.exec(h)![1]);
  expect(new Set(ids).size).toBe(ids.length); // each attempt is its own trace
  expect(shown).toBe(ids[ids.length - 1]); // the screen quotes the last attempt
  await page.screenshot({ path: process.env.QA_SHOT ?? 'test-results/trace-error.png' });
});
