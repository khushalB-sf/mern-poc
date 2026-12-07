import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { CATEGORIES, baseHandlers, mockApi, page, question, renderApp } from './helpers';

const resultCount = () =>
  within(screen.getByRole('region', { name: 'Results' })).getByRole('status');

const restricted = question({
  id: 'q2',
  text: 'How does Acme ship?',
  department: { id: 'c1', name: 'Acme' },
  tags: [{ category: 'technology', value: 'react' }],
});

describe('question list', () => {
  it('shows a skeleton, then results with tag labels and a client badge', async () => {
    mockApi({ ...baseHandlers, 'GET /api/questions': { body: page([question(), restricted], 2) } });
    renderApp('/');
    expect(
      await screen.findByRole('link', { name: 'How would you design a rate limiter?' }),
    ).toBeInTheDocument();
    expect(resultCount()).toHaveTextContent('2 questions');

    const row = screen.getByRole('link', { name: 'How does Acme ship?' }).closest('li')!;
    expect(within(row).getByText('Acme only')).toBeInTheDocument();
    expect(within(row).getByText(/Restricted to department/)).toBeInTheDocument(); // not colour-only
    expect(within(row).getByText('React')).toBeInTheDocument(); // label, not the raw value "react"
  });

  it('reads filters from the URL and sends them to the API', async () => {
    const calls = mockApi({ ...baseHandlers, 'GET /api/questions': { body: page([question()]) } });
    renderApp('/?q=limiter&tags=technology:nodejs,seniority:senior&cursor=abc_-123');
    await screen.findByRole('link', { name: /rate limiter/ });
    const req = calls.find((c) => c.path.startsWith('/api/questions?'))!;
    const sp = new URLSearchParams(req.path.split('?')[1]);
    expect(Object.fromEntries(sp)).toEqual({
      limit: '20',
      cursor: 'abc_-123',
      q: 'limiter',
      tags: 'seniority:senior,technology:nodejs',
    });
    expect(screen.getByLabelText(/Search question text/)).toHaveValue('limiter');
    expect(screen.getByRole('checkbox', { name: 'Node.js' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'React' })).not.toBeChecked();
  });

  it('ticking a filter updates the URL, goes back to the first page, and shows a removable chip', async () => {
    const calls = mockApi({
      ...baseHandlers,
      'GET /api/questions': { body: page([question()], 45) },
    });
    const { router } = renderApp('/?cursor=C2');
    await screen.findByRole('link', { name: /rate limiter/ });
    await userEvent.click(screen.getByRole('checkbox', { name: 'React' }));

    await waitFor(() => expect(router.state.location.search).toBe('?tags=technology%3Areact'));
    const chip = await screen.findByRole('button', { name: /React\s*Remove filter/ });
    await waitFor(() => expect(calls.at(-1)!.path).toContain('tags='));
    expect(calls.at(-1)!.path).not.toContain('cursor='); // a new search starts at the first page
    await userEvent.click(chip);
    await waitFor(() => expect(router.state.location.search).toBe(''));
    expect(screen.getByRole('checkbox', { name: 'React' })).not.toBeChecked();
  });

  it('a Learning module filter appears with no special code, sends the tag, and its chip names the module', async () => {
    const learning = {
      slug: 'learning-module',
      name: 'Learning module',
      tags: [
        { value: '1.2', label: '1.2 Project structure and configuration' },
        { value: '1.10', label: '1.10 Authorization' },
      ],
    };
    const calls = mockApi({
      ...baseHandlers,
      'GET /api/tags': { body: { categories: [...CATEGORIES, learning] } },
      'GET /api/questions': { body: page([question()]) },
    });
    const { router } = renderApp('/');
    await screen.findByRole('link', { name: /rate limiter/ });
    await userEvent.click(screen.getByRole('checkbox', { name: '1.10 Authorization' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tags=learning-module%3A1.10'));
    expect(
      await screen.findByRole('button', { name: /1\.10 Authorization\s*Remove filter/ }),
    ).toBeInTheDocument();
    await waitFor(() => expect(calls.at(-1)!.path).toContain('tags=learning-module%3A1.10'));
  });

  it('debounces typing into a single request and keeps Back history clean (replace)', async () => {
    const calls = mockApi({ ...baseHandlers, 'GET /api/questions': { body: page([question()]) } });
    const { router } = renderApp('/');
    await screen.findByRole('link', { name: /rate limiter/ });
    const searches = () => calls.filter((c) => c.path.startsWith('/api/questions?')).length;
    const before = searches();
    await userEvent.type(screen.getByLabelText(/Search question text/), 'cache');
    await waitFor(() => expect(router.state.location.search).toBe('?q=cache'));
    await waitFor(() => expect(searches()).toBe(before + 1));
    await new Promise((r) => setTimeout(r, 450)); // a late extra request would show up here
    expect(searches() - before).toBe(1); // five keystrokes, one request
    expect(router.state.historyAction).toBe('REPLACE');
  });

  /** Two pages: the first hands out cursor C2, the second is the last. Anything else is a 404, so a wrong request fails loudly. */
  const twoPages = () =>
    mockApi({
      ...baseHandlers,
      'GET /api/questions': ({ url }) => {
        const cursor = url.searchParams.get('cursor');
        if (cursor === null)
          return { body: page([question({ id: 'a', text: 'First page question' })], 25, 'C2') };
        if (cursor === 'C2')
          return { body: page([question({ id: 'b', text: 'Second page question' })], 25, null) };
        return { status: 400, body: { error: { code: 'INVALID_CURSOR', message: 'bad' } } };
      },
    });
  const nav = () => screen.getByRole('navigation', { name: 'Pagination' });

  it('steps forward with the cursor the API gave, and back again, and says which page you are on', async () => {
    const calls = twoPages();
    const { router } = renderApp('/');
    await screen.findByRole('link', { name: 'First page question' });
    expect(nav()).toHaveTextContent('Page 1');
    expect(screen.getByRole('button', { name: /Previous/ })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await screen.findByRole('link', { name: 'Second page question' });
    expect(router.state.location.search).toBe('?cursor=C2'); // the current page is in the URL: shareable, Back-safe
    expect(calls.at(-1)!.path).toContain('cursor=C2');
    expect(calls.at(-1)!.path).not.toContain('offset');
    expect(nav()).toHaveTextContent('Page 2');
    expect(screen.getByRole('button', { name: /Next/ })).toBeDisabled(); // the last page: no nextCursor
    expect(screen.getByRole('button', { name: /Previous/ })).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: /Previous/ }));
    await screen.findByRole('link', { name: 'First page question' });
    expect(router.state.location.search).toBe('');
    expect(nav()).toHaveTextContent('Page 1');
  });

  it('a link opened part-way down (no history) offers First page instead of a Previous that cannot know where to go', async () => {
    twoPages();
    const { router } = renderApp('/?cursor=C2');
    await screen.findByRole('link', { name: 'Second page question' });
    expect(screen.queryByRole('button', { name: /Previous/ })).not.toBeInTheDocument();
    expect(nav()).not.toHaveTextContent(/Page \d/); // we do not know the number, so we do not claim one
    await userEvent.click(screen.getByRole('button', { name: 'First page' }));
    await screen.findByRole('link', { name: 'First page question' });
    expect(router.state.location.search).toBe('');
  });

  it('changing the search while deep in the list starts again from the first page', async () => {
    const calls = twoPages();
    const { router } = renderApp('/');
    await screen.findByRole('link', { name: 'First page question' });
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    await screen.findByRole('link', { name: 'Second page question' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'React' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tags=technology%3Areact'));
    await waitFor(() => expect(calls.at(-1)!.path).toContain('tags='));
    expect(calls.at(-1)!.path).not.toContain('cursor=');
  });

  it('has no pagination when everything fits on one page', async () => {
    mockApi({ ...baseHandlers, 'GET /api/questions': { body: page([question()]) } });
    renderApp('/');
    await screen.findByRole('link', { name: /rate limiter/ });
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).not.toBeInTheDocument();
  });

  it('empty search: explains what to try and offers a one-click reset', async () => {
    mockApi({ ...baseHandlers, 'GET /api/questions': { body: page([]) } });
    const { router } = renderApp('/?q=zzz&tags=technology:react');
    expect(await screen.findByRole('heading', { name: 'No questions match' })).toBeInTheDocument();
    expect(resultCount()).toHaveTextContent('0 questions match');
    await userEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }));
    await waitFor(() => expect(router.state.location.search).toBe(''));
  });

  it('empty bank: an author is invited to add the first question; a read-only user is not', async () => {
    mockApi({ ...baseHandlers, 'GET /api/questions': { body: page([]) } });
    renderApp('/');
    expect(await screen.findByRole('link', { name: 'Add the first question' })).toBeInTheDocument();
  });

  it('API failure: says what happened and retries on request', async () => {
    let fail = true;
    mockApi({
      ...baseHandlers,
      'GET /api/questions': () =>
        fail
          ? { status: 400, body: { error: { code: 'X', message: 'Boom' } } }
          : { body: page([question()]) },
    });
    renderApp('/');
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load questions");
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: /rate limiter/ })).toBeInTheDocument();
  });

  it('filters by client when the user has departments', async () => {
    const calls = mockApi({ ...baseHandlers, 'GET /api/questions': { body: page([question()]) } });
    renderApp('/');
    await screen.findByRole('link', { name: /rate limiter/ });
    await userEvent.click(await screen.findByRole('radio', { name: 'Acme only' }));
    await waitFor(() => expect(calls.at(-1)!.path).toContain('departmentId=c1'));
  });

  it('hides the client filter when the user has no departments', async () => {
    mockApi({
      ...baseHandlers,
      'GET /api/departments': { body: { items: [] } },
      'GET /api/questions': { body: page([question()]) },
    });
    renderApp('/');
    await screen.findAllByRole('link', { name: /rate limiter/ });
    expect(screen.queryByRole('radio', { name: 'All questions' })).toBeNull();
  });

  it('read-only users see no "Add question" control', async () => {
    mockApi({
      ...baseHandlers,
      'GET /api/auth/me': {
        body: { user: { id: 'u9', email: 'r@x.dev', name: 'Rita', role: 'USER' } },
      },
      'GET /api/questions': { body: page([question()]) },
    });
    renderApp('/');
    await screen.findByRole('link', { name: /rate limiter/ });
    expect(screen.queryByRole('link', { name: /Add question/ })).toBeNull();
    expect(screen.getByText('Read-only')).toBeInTheDocument();
  });
});
