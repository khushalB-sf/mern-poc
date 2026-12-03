/**
 * T-42 QA (docs/qa/t-42-idempotency), F2: every reply of a successful save is lost, the person leaves the form and comes back, and
 * submits the same text. The new form open has a new key, so the server refuses it as a duplicate of the question that was just saved.
 * It asserts the secure behaviour (no duplicate warning for your own retry). It was `test.fail` while the key lived in component state;
 * the key now lives in sessionStorage, so this passes (fixed). QA_SHOT=<path> saves a screenshot at the end.
 */
import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'Passw0rd!demo';
const AUTHOR = 'isabella.nguyen@mailinator.com';

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

test('F2 all replies lost, form closed and reopened: the same text is NOT refused as a duplicate of itself', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const text = `How do you decide between a queue and a cron job for retries ${Date.now()}?`;
  await signIn(page, AUTHOR);

  const keys: string[] = [];
  let lose = true;
  await page.route('**/api/questions', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    if (lose) {
      await route.fetch(); // the server receives it (the first time it saves; the retries replay) ...
      return route.abort('failed'); // ... and the browser never hears back
    }
    return route.continue();
  });

  await page.goto('/questions/new');
  await page.getByLabel('Question', { exact: true }).fill(text);
  await page.getByLabel('Answer notes').fill('Notes.');
  await page.getByRole('button', { name: /submit for review|add question/i }).click();
  await expect(page.getByRole('alert')).toBeVisible({ timeout: 30_000 }); // three attempts, all lost
  expect(new Set(keys).size).toBe(1);

  lose = false;
  await page.goto('/'); // leave ...
  await page.goto('/questions/new'); // ... and come back
  await page.getByLabel('Question', { exact: true }).fill(text);
  await page.getByLabel('Answer notes').fill('Notes.');
  await page.getByRole('button', { name: /submit for review|add question/i }).click();
  const dup = page.getByText('This looks like a question we already have');
  await dup.waitFor({ timeout: 10_000 }).catch(() => undefined);
  if (process.env.QA_SHOT) await page.screenshot({ path: process.env.QA_SHOT });
  expect(keys.at(-1)).toBe(keys[0]); // same request, same key
  await expect(dup).toHaveCount(0);
});
