import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Pagination } from '../src/features/questions/components/Pagination';
import { baseHandlers, mockApi, page, renderApp } from './helpers';

const adminUser = { id: 'a1', email: 'ada@x.dev', name: 'Ada Admin', role: 'ADMIN' } as const;
const user = (i: number) => ({
  id: `u${i}`,
  email: `u${i}@x.dev`,
  name: `User ${i}`,
  role: 'USER',
  active: true,
  departments: [],
});
const base = {
  ...baseHandlers,
  'GET /api/auth/me': { body: { user: adminUser } },
  'GET /api/admin/departments': { body: { items: [] } },
  'GET /api/admin/users?deleted=true': { body: { items: [], nextCursor: null } },
  'GET /api/questions': { body: page([]) },
};

describe('admin users: search and load more', () => {
  it('loads the next page with the cursor', async () => {
    const calls = mockApi({
      ...base,
      'GET /api/admin/users': { body: { items: [user(1), user(2)], nextCursor: 'C1' } },
      'GET /api/admin/users?cursor=C1': { body: { items: [user(3)], nextCursor: null } },
    });
    renderApp('/admin/users');
    const table = await screen.findByRole('table', { name: /Users, their role/ });
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await within(table).findByText('User 3');
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(calls.some((c) => c.path === '/api/admin/users?cursor=C1')).toBe(true);
  });

  it('searches by name or email and starts again from the first page', async () => {
    const calls = mockApi({
      ...base,
      'GET /api/admin/users': { body: { items: [user(1), user(2)], nextCursor: null } },
      'GET /api/admin/users?q=ada': {
        body: { items: [{ ...adminUser, active: true, departments: [] }], nextCursor: null },
      },
    });
    renderApp('/admin/users');
    await screen.findByRole('table', { name: /Users, their role/ });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search users' }), 'ada{Enter}');
    await screen.findByText('ada@x.dev');
    expect(calls.some((c) => c.path === '/api/admin/users?q=ada')).toBe(true);
    expect(screen.queryByText('User 1')).toBeNull();
  });

  it('says so when nobody matches', async () => {
    mockApi({
      ...base,
      'GET /api/admin/users': { body: { items: [user(1)], nextCursor: null } },
      'GET /api/admin/users?q=zzz': { body: { items: [], nextCursor: null } },
    });
    renderApp('/admin/users');
    await screen.findByRole('table', { name: /Users, their role/ });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search users' }), 'zzz{Enter}');
    expect(await screen.findByText('No users match')).toBeInTheDocument();
  });
});

describe('deleted questions: load more', () => {
  const q = (i: number) => ({
    id: `q${i}`,
    text: `Question ${i}`,
    status: 'APPROVED',
    deletedAt: '2026-01-01T00:00:00Z',
    author: { id: 'u', name: 'A' },
    department: null,
    departmentDeleted: false,
  });
  it('pages with the cursor', async () => {
    const calls = mockApi({
      ...base,
      'GET /api/admin/deleted-questions': { body: { items: [q(1)], nextCursor: 'C1' } },
      'GET /api/admin/deleted-questions?cursor=C1': { body: { items: [q(2)], nextCursor: null } },
    });
    renderApp('/admin/deleted-questions');
    await screen.findByText('Question 1');
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByText('Question 2');
    expect(calls.some((c) => c.path === '/api/admin/deleted-questions?cursor=C1')).toBe(true);
  });
});

describe('question list Pagination (cursor paging: step, never jump)', () => {
  const props = {
    page: 1 as number | undefined,
    atFirst: true,
    canGoBack: false,
    hasNext: true,
    onPrevious: () => {},
    onFirst: () => {},
    onNext: () => {},
  };

  it('first page with more after it: Previous disabled, Next enabled, says Page 1', () => {
    render(<Pagination {...props} />);
    expect(screen.getByRole('button', { name: /Previous/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Next/ })).toBeEnabled();
    expect(screen.getByText('Page 1')).toBeInTheDocument();
  });

  it('renders nothing when everything fits on the first page', () => {
    const { container } = render(<Pagination {...props} hasNext={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('a middle page: both buttons work and report the click', async () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(
      <Pagination
        {...props}
        page={3}
        atFirst={false}
        canGoBack
        onPrevious={onPrevious}
        onNext={onNext}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Previous/ }));
    await userEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect([onPrevious.mock.calls.length, onNext.mock.calls.length]).toEqual([1, 1]);
    expect(screen.getByText('Page 3')).toBeInTheDocument();
  });

  it('the last page: Next is disabled', () => {
    render(<Pagination {...props} page={4} atFirst={false} canGoBack hasNext={false} />);
    expect(screen.getByRole('button', { name: /Next/ })).toBeDisabled();
  });

  it('opened cold (page unknown, nothing to go back to): First page, and no invented page number', async () => {
    const onFirst = vi.fn();
    render(
      <Pagination
        {...props}
        page={undefined}
        atFirst={false}
        canGoBack={false}
        onFirst={onFirst}
      />,
    );
    expect(screen.queryByRole('button', { name: /Previous/ })).toBeNull();
    expect(screen.queryByText(/Page \d/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'First page' }));
    expect(onFirst).toHaveBeenCalledOnce();
  });
});
