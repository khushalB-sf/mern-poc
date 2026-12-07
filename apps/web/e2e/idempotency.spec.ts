/**
 * Idempotency keys in a real browser, against the real API and database (T-42). The API tests prove the server answers a retry once;
 * the unit tests prove the client keeps one key per request. These prove the two together, on the failure that motivated them:
 * the server did the work and the reply never arrived.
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

const unique = (s: string) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}?`;
const fillAndSubmit = async (page: Page, text: string) => {
  await page.goto('/questions/new');
  await page.getByLabel('Question', { exact: true }).fill(text);
  await page.getByLabel('Answer notes').fill('Notes.');
  await page.getByRole('button', { name: /submit for review|add question/i }).click();
};
/** How many of the signed-in author's questions have exactly this text, asked of the API (not of the screen). */
async function countOf(page: Page, text: string) {
  const res = await page.request.get('/api/questions?mine=true&limit=50');
  return ((await res.json()).items as { text: string }[]).filter((q) => q.text === text).length;
}

test.describe('retrying a create', () => {
  test('I1 the reply is lost after the server saved the question: the retry succeeds, with one question and no duplicate warning', async ({
    page,
  }) => {
    const text = unique('How does a write-ahead log make a database crash safe');
    await signIn(page, AUTHOR);

    const keys: string[] = [];
    await page.route('**/api/questions', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      keys.push(route.request().headers()['idempotency-key'] ?? '');
      if (keys.length === 1) {
        await route.fetch(); // the server receives it and saves the question...
        return route.abort('failed'); // ...and the browser never hears back
      }
      return route.continue();
    });

    await fillAndSubmit(page, text);
    await expect(page.getByText(text)).toBeVisible(); // landed on the new question's page
    await expect(page.getByText('This looks like a question we already have')).toHaveCount(0);
    expect(keys).toHaveLength(2); // sent, lost, sent again
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(keys[1]).toBe(keys[0]); // the same action carries the same key
    expect(await countOf(page, text)).toBe(1);
  });

  test('I2 two tabs are two actions: the second tab is still stopped as a duplicate of the first', async ({
    page,
  }) => {
    const text = unique('When would you pick optimistic over pessimistic locking');
    await signIn(page, AUTHOR);
    const tabB = await page.context().newPage();

    await fillAndSubmit(page, text);
    await expect(page.getByText(text)).toBeVisible();

    await fillAndSubmit(tabB, text);
    await expect(tabB.getByText('This looks like a question we already have')).toBeVisible();
    expect(await countOf(page, text)).toBe(1);
  });
});
