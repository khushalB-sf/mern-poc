import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { baseHandlers, mockApi, renderApp } from './helpers';

const signedOut = {
  'GET /api/auth/me': { status: 401, body: { error: { code: 'UNAUTHENTICATED', message: 'x' } } },
};
const adminUser = { id: 'a1', email: 'ada@x.dev', name: 'Ada Admin', role: 'ADMIN' } as const;
const person = (over: Record<string, unknown>) => ({
  id: 'p1',
  email: 'new@x.dev',
  name: 'Nina New',
  role: 'USER',
  active: false,
  status: 'PENDING_APPROVAL',
  departments: [],
  ...over,
});

describe('register page', () => {
  it('validates before calling the server, including the two passwords matching', async () => {
    const calls = mockApi(signedOut);
    renderApp('/register');
    await userEvent.type(await screen.findByLabelText('Name'), 'Nina');
    await userEvent.type(screen.getByLabelText('Email'), 'nina@x.dev');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-1');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'different-1');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('The passwords do not match')).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/auth/register')).toBe(false);
  });

  it('sends name, email and password (never a role) and tells the person to check their email', async () => {
    const calls = mockApi({
      ...signedOut,
      'POST /api/auth/register': { status: 202, body: { message: 'ok' } },
    });
    renderApp('/register');
    await userEvent.type(await screen.findByLabelText('Name'), 'Nina');
    await userEvent.type(screen.getByLabelText('Email'), 'nina@x.dev');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-1');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'long-enough-1');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Check your email.')).toBeInTheDocument();
    const sent = calls.find((c) => c.path === '/api/auth/register')!;
    expect(sent.body).toEqual({ name: 'Nina', email: 'nina@x.dev', password: 'long-enough-1' });
  });

  it('says so when the server has registration switched off', async () => {
    mockApi({
      ...signedOut,
      'POST /api/auth/register': {
        status: 404,
        body: { error: { code: 'NOT_FOUND', message: 'Not found' } },
      },
    });
    renderApp('/register');
    await userEvent.type(await screen.findByLabelText('Name'), 'Nina');
    await userEvent.type(screen.getByLabelText('Email'), 'nina@x.dev');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-1');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'long-enough-1');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Registration is not available');
  });

  it('is reachable from the sign-in page', async () => {
    mockApi(signedOut);
    renderApp('/login');
    await userEvent.click(await screen.findByRole('link', { name: 'Create one' }));
    expect(await screen.findByRole('heading', { name: 'Create an account' })).toBeInTheDocument();
  });
});

describe('sign-in explains why an account cannot sign in', () => {
  it.each([
    ['EMAIL_NOT_VERIFIED', 'Confirm your email address first'],
    ['PENDING_APPROVAL', 'waiting for an administrator'],
    ['REGISTRATION_REJECTED', 'was not approved'],
    ['ACCOUNT_DISABLED', 'account is disabled'],
  ])('%s', async (code, words) => {
    mockApi({
      ...signedOut,
      'POST /api/auth/login': { status: 403, body: { error: { code, message: 'server words' } } },
    });
    renderApp('/login');
    await userEvent.type(await screen.findByLabelText('Email'), 'a@x.dev');
    await userEvent.type(screen.getByLabelText('Password'), 'right-password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
  });
});

describe('verify email page', () => {
  it('opening the link spends nothing; pressing the button sends one POST and shows the result', async () => {
    const calls = mockApi({
      ...signedOut,
      'POST /api/auth/verify-email': { body: { message: 'ok' } },
    });
    renderApp('/verify-email?token=abc123abc123abc123abc123');
    const button = await screen.findByRole('button', { name: 'Confirm my email' });
    expect(calls.some((c) => c.path === '/api/auth/verify-email')).toBe(false);
    await userEvent.click(button);
    expect(await screen.findByText('Your email address is confirmed.')).toBeInTheDocument();
    const spent = calls.filter((c) => c.path === '/api/auth/verify-email');
    expect(spent).toHaveLength(1);
    expect(spent[0]!.method).toBe('POST');
    expect(spent[0]!.body).toEqual({ token: 'abc123abc123abc123abc123' });
  });

  it('a double-click sends the token once, so a success is never overwritten by "already used"', async () => {
    const calls = mockApi({
      ...signedOut,
      'POST /api/auth/verify-email': { body: { message: 'ok' } },
    });
    renderApp('/verify-email?token=abc123abc123abc123abc123');
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Confirm my email' }));
    expect(await screen.findByText('Your email address is confirmed.')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/api/auth/verify-email')).toHaveLength(1);
  });

  it('a used or expired link offers to send a new one', async () => {
    mockApi({
      ...signedOut,
      'POST /api/auth/verify-email': {
        status: 400,
        body: { error: { code: 'INVALID_TOKEN', message: 'x' } },
      },
    });
    renderApp('/verify-email?token=abc123abc123abc123abc123');
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm my email' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already used, or has expired');
    expect(screen.getByRole('link', { name: 'send the link again' })).toHaveAttribute(
      'href',
      '/resend-verification',
    );
  });

  it('a link with no token calls nothing', async () => {
    const calls = mockApi(signedOut);
    renderApp('/verify-email');
    expect(await screen.findByRole('alert')).toHaveTextContent('incomplete');
    expect(calls.some((c) => c.path === '/api/auth/verify-email')).toBe(false);
  });
});

describe('resend page', () => {
  it('gives the same answer whatever the address', async () => {
    const calls = mockApi({
      ...signedOut,
      'POST /api/auth/resend-verification': { status: 202, body: { message: 'ok' } },
    });
    renderApp('/resend-verification');
    await userEvent.type(await screen.findByLabelText('Email'), 'nina@x.dev');
    await userEvent.click(screen.getByRole('button', { name: 'Send the link' }));
    expect(await screen.findByText(/If that address is waiting/)).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/api/auth/resend-verification')!.body).toEqual({
      email: 'nina@x.dev',
    });
  });
});

describe('admin: registrations', () => {
  const pending = person({});
  const handlers = (extra = {}) => ({
    ...baseHandlers,
    'GET /api/auth/me': { body: { user: adminUser } },
    'GET /api/admin/users': { body: { items: [pending], nextCursor: null } },
    'GET /api/admin/departments': { body: { items: [] } },
    'GET /api/questions': { body: { items: [], page: { limit: 20, offset: 0, total: 0 } } },
    ...extra,
  });

  it('shows the count of waiting registrations on the Users link', async () => {
    mockApi(handlers());
    renderApp('/');
    expect(
      await screen.findByRole('link', { name: /Users 1 registrations waiting for approval/ }),
    ).toBeInTheDocument();
  });

  it('lists them first, and Approve sends the decision', async () => {
    const calls = mockApi(
      handlers({
        'POST /api/admin/users/p1/approve': {
          body: { user: { ...pending, active: true, status: 'ACTIVE' } },
        },
      }),
    );
    renderApp('/admin/users');
    expect(
      await screen.findByText('Waiting for approval', { selector: 'span' }),
    ).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve Nina New' }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.method === 'POST' && c.path === '/api/admin/users/p1/approve'),
      ).toBe(true),
    );
    expect(await screen.findByText(/Approved Nina New/)).toBeInTheDocument();
  });

  it('Reject asks for an optional reason and sends it', async () => {
    const calls = mockApi(
      handlers({
        'POST /api/admin/users/p1/reject': {
          body: { user: { ...pending, status: 'REJECTED' } },
        },
      }),
    );
    renderApp('/admin/users');
    await userEvent.click(await screen.findByRole('button', { name: 'Reject Nina New' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/Reason/), 'Not a colleague');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject registration' }));
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/api/admin/users/p1/reject')?.body).toEqual({
        reason: 'Not a colleague',
      }),
    );
  });

  it('shows Disable for an active user (not for yourself) and Enable for a disabled one', async () => {
    const active = person({ id: 'p2', name: 'Al Active', active: true, status: 'ACTIVE' });
    const disabled = person({ id: 'p3', name: 'Di Disabled', status: 'DISABLED' });
    const calls = mockApi(
      handlers({
        'GET /api/admin/users': {
          body: {
            items: [
              { ...adminUser, active: true, status: 'ACTIVE', departments: [] },
              active,
              disabled,
            ],
            nextCursor: null,
          },
        },
        'PATCH /api/admin/users/p3': {
          body: { user: { ...disabled, active: true, status: 'ACTIVE' } },
        },
        'PATCH /api/admin/users/p2': {
          body: { user: { ...active, active: false, status: 'DISABLED' } },
        },
      }),
    );
    renderApp('/admin/users');
    expect(await screen.findByRole('button', { name: 'Disable Al Active' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Disable Ada Admin' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve Di Disabled' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Enable Di Disabled' }));
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === 'PATCH' && c.path === '/api/admin/users/p3')?.body,
      ).toEqual({
        active: true,
      }),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Disable Al Active' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Disable user' }));
    await waitFor(() =>
      expect(
        calls.find((c) => c.method === 'PATCH' && c.path === '/api/admin/users/p2')?.body,
      ).toEqual({
        active: false,
      }),
    );
  });

  it('a link with ?status= opens on that tab and asks the server for it', async () => {
    const calls = mockApi(handlers());
    renderApp('/admin/users?status=PENDING_APPROVAL');
    await screen.findByRole('table', { name: /Users, their role/ });
    expect(
      calls.some(
        (c) => c.path.startsWith('/api/admin/users?') && c.path.includes('status=PENDING_APPROVAL'),
      ),
    ).toBe(true);
    expect(screen.getByRole('button', { name: 'Waiting for approval' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('ignores a status it does not know', async () => {
    const calls = mockApi(handlers());
    renderApp('/admin/users?status=NONSENSE');
    await screen.findByRole('table', { name: /Users, their role/ });
    expect(calls.some((c) => c.path.includes('NONSENSE'))).toBe(false);
  });

  it('the badge link goes to the waiting registrations', async () => {
    mockApi(handlers());
    renderApp('/');
    expect(
      await screen.findByRole('link', { name: /Users 1 registrations waiting/ }),
    ).toHaveAttribute('href', '/admin/users?status=PENDING_APPROVAL');
  });

  it('the tabs filter the list by status', async () => {
    const calls = mockApi(handlers());
    renderApp('/admin/users');
    await screen.findByRole('table', { name: /Users, their role/ });
    await userEvent.click(screen.getByRole('button', { name: 'Rejected' }));
    await waitFor(() => expect(calls.at(-1)!.path).toContain('status=REJECTED'));
  });
});
