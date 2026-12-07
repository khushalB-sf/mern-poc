/**
 * Two browser tabs, one real API and database (T-33). The server tests prove the DATA is safe when requests overlap; these
 * prove what a PERSON sees in the second tab. Each scenario is written in docs/two-tabs-spec.md; keep the two in step.
 *
 * Two tabs of one browser share one sign-in (the same cookies), exactly like a person with two tabs open.
 */
import { expect, test, type Page, type APIRequestContext } from '@playwright/test';

const PASSWORD = 'Passw0rd!demo';
const AUTHOR = 'isabella.nguyen@mailinator.com';
const REVIEWER = 'hannah.schmidt@mailinator.com';
const ADMIN = 'priya.sharma@mailinator.com';

async function signIn(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

/** Creates a question as `email` through the API (the cookie jar of `request` is that user's). Returns its id. */
async function createQuestion(request: APIRequestContext, email: string, text: string) {
  const login = await request.post('/api/auth/login', { data: { email, password: PASSWORD } });
  expect(login.ok()).toBe(true);
  const res = await request.post('/api/questions', {
    data: { text, answerNotes: 'Seed notes.', tags: [] },
  });
  expect(res.status()).toBe(201);
  return (await res.json()).question.id as string;
}

/** A second tab in the same browser context: same cookies, its own page state. */
const newTab = (page: Page) => page.context().newPage();
const unique = (s: string) => `${s} ${Date.now()}${Math.floor(Math.random() * 1000)}?`;

test.describe('two tabs, one person', () => {
  test('S1 edit conflict: the second tab to save is told, and "Load their version" shows the first tab\'s text', async ({
    page,
    request,
  }) => {
    const text = unique(
      'Which isolation level does Postgres use by default, and why does it matter',
    );
    const id = await createQuestion(request, AUTHOR, text);
    await signIn(page, AUTHOR);
    const tabB = await newTab(page);
    for (const p of [page, tabB]) await p.goto(`/questions/${id}/edit`);
    const box = (p: Page) => p.getByLabel('Question', { exact: true });
    await expect(box(page)).toHaveValue(text);
    await expect(box(tabB)).toHaveValue(text);

    // Tab A saves first.
    const textA = `${text.slice(0, -1)} (answered in tab A)?`;
    await box(page).fill(textA);
    await page.getByRole('button', { name: /save/i }).click();
    await expect(page).toHaveURL(new RegExp(`/questions/${id}$`));

    // Tab B still shows the old version and saves a different change.
    await box(tabB).fill(`${text.slice(0, -1)} (answered in tab B)?`);
    await tabB.getByRole('button', { name: /save/i }).click();
    await expect(tabB.getByRole('alert')).toContainText(/someone else changed this question/i);
    await expect(tabB.getByRole('button', { name: 'Load their version' })).toBeVisible();
    // Nothing of tab B was saved.
    await tabB.getByRole('button', { name: 'Load their version' }).click();
    await expect(box(tabB)).toHaveValue(textA);
  });

  test('S2 two reviewer tabs: the second Approve is told someone already decided, and a reload shows the decision', async ({
    page,
    request,
  }) => {
    const text = unique('What does idempotent mean for an HTTP method, with an example');
    const id = await createQuestion(request, AUTHOR, text);
    await signIn(page, REVIEWER);
    const tabB = await newTab(page);
    for (const p of [page, tabB]) {
      await p.goto(`/questions/${id}`);
      await expect(p.getByRole('button', { name: 'Approve' })).toBeVisible();
    }
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText(/approved/i).first()).toBeVisible();

    await tabB.getByRole('button', { name: 'Approve' }).click(); // tab B still shows the buttons
    await expect(tabB.getByRole('alert')).toContainText(/already reviewed this question/i);
    await tabB.reload();
    await expect(tabB.getByText(/approved/i).first()).toBeVisible();
    await expect(tabB.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  });

  test('S3 an admin deletes a question in one tab; saving an edit of it in the other tab says it no longer exists', async ({
    page,
    request,
  }) => {
    const text = unique('Explain what a deadlock is and how a database resolves one');
    const id = await createQuestion(request, ADMIN, text);
    await signIn(page, ADMIN);
    const tabB = await newTab(page);
    await tabB.goto(`/questions/${id}/edit`);
    await expect(tabB.getByLabel('Question', { exact: true })).toHaveValue(text);

    await page.goto(`/questions/${id}`);
    await page.getByRole('button', { name: 'Delete question' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete question' }).click();
    await expect(page).toHaveURL(/\/$/);

    await tabB
      .getByLabel('Question', { exact: true })
      .fill(`${text.slice(0, -1)} (edited after it was deleted)?`);
    await tabB.getByRole('button', { name: /save/i }).click();
    await expect(tabB.getByRole('alert')).toContainText(/no longer exists|not found|was deleted/i);
  });
});

test.describe('two tabs, two people', () => {
  test('S4 a department is deleted while an author is adding a question to it: the form says the department is gone', async ({
    page,
    browser,
    request,
  }) => {
    await signIn(page, ADMIN);
    const created = await page.request.post('/api/admin/departments', {
      data: { name: `Two tabs ${Date.now()}` },
    });
    expect(created.status()).toBe(201);
    const dept = (await created.json()).department as { id: string; name: string };
    await page.request.put(`/api/admin/users/${await authorId(page)}/departments`, {
      data: { departmentIds: [dept.id] },
    });

    const authorTab = await (await browser.newContext()).newPage();
    await signIn(authorTab, AUTHOR);
    await authorTab.goto('/questions/new');
    await authorTab
      .getByLabel('Question', { exact: true })
      .fill(unique('How do you roll back a bad deploy of a database migration'));
    await authorTab.getByLabel('Answer notes').fill('Notes.');
    await authorTab.getByLabel(/Who can see/).selectOption({ label: `${dept.name} only` });

    // meanwhile the admin deletes the department
    expect((await page.request.delete(`/api/admin/departments/${dept.id}`)).status()).toBe(204);
    await authorTab.getByRole('button', { name: /submit for review|add question/i }).click();
    await expect(authorTab.getByText(/isn.t available to you/i)).toBeVisible();
    void request;
  });

  test('S5 signed out in one tab: the other tab is sent to sign in at its next action', async ({
    page,
  }) => {
    await signIn(page, AUTHOR);
    const tabB = await newTab(page);
    await tabB.goto('/');
    await expect(tabB.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await tabB.goto('/questions/new');
    await expect(tabB).toHaveURL(/\/login/);
  });
});

/** The id of the demo author, read through the admin API. */
async function authorId(adminPage: Page) {
  const res = await adminPage.request.get(`/api/admin/users?q=${encodeURIComponent(AUTHOR)}`);
  return (await res.json()).items[0].id as string;
}
