/**
 * The 201 tasks page says what each ticket delivered. These tests stop it lying:
 *   - every module it names exists in the 201 table, and every ticket and plan id appears once;
 *   - every screenshot and every teaching record it cites is a real file;
 *   - every pull request link is a GitHub pull request URL of this repository.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { MODULES_201 } from '../src/features/how-it-works/path201';
import { TASKS_201 } from '../src/features/how-it-works/tasks201';
import { baseHandlers, mockApi, renderApp } from './helpers';

const REPO = resolve(__dirname, '../../..');

describe('the 201 tasks data', () => {
  it('names only modules that exist, and each ticket and plan id once', () => {
    const ids = new Set(MODULES_201.map((m) => m.id));
    for (const t of TASKS_201)
      for (const m of t.modules) expect(ids.has(m), `${t.id} ${m}`).toBe(true);
    expect(new Set(TASKS_201.map((t) => t.id)).size).toBe(TASKS_201.length);
    expect(new Set(TASKS_201.map((t) => t.ticket)).size).toBe(TASKS_201.length);
  });

  it('cites real screenshots and real teaching records', () => {
    for (const t of TASKS_201) {
      expect(existsSync(resolve(REPO, t.record)), t.record).toBe(true);
      for (const s of t.shots ?? [])
        expect(existsSync(resolve(REPO, 'apps/web/public', s.src.slice(1))), s.src).toBe(true);
    }
  });

  it('links each task to a pull request of this repository, and says what, why and before/after', () => {
    for (const t of TASKS_201) {
      expect(t.pr.url).toBe(`https://github.com/khushalB-sf/mern-poc/pull/${t.pr.number}`);
      for (const list of [t.did, t.decisions, t.before, t.after])
        expect(list.length, t.id).toBeGreaterThan(0);
    }
  });
});

describe('the 201 tasks page', () => {
  it('is public, reachable from the side bar, and starts with every ticket collapsed', async () => {
    mockApi({ ...baseHandlers });
    renderApp('/201-tasks');
    await screen.findByRole('heading', { level: 1, name: '201 tasks' });
    expect(screen.getByRole('link', { name: '201 tasks' })).toHaveAttribute('href', '/201-tasks');
    const nav = screen.getByRole('navigation', { name: 'Jump to a ticket' });
    for (const t of TASKS_201) {
      expect(within(nav).getByRole('link', { name: new RegExp(`^${t.id}`) })).toHaveAttribute(
        'href',
        `#${t.id}`,
      );
      expect(document.getElementById(t.id)).not.toHaveAttribute('open');
    }
  });

  it('shows what we did, the decisions, before and after, screenshots and the PR when a ticket is opened', async () => {
    mockApi({ ...baseHandlers });
    renderApp('/201-tasks');
    await screen.findByRole('heading', { level: 1, name: '201 tasks' });
    await userEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    for (const t of TASKS_201) {
      const card = document.getElementById(t.id) as HTMLElement;
      expect(card).toHaveAttribute('open');
      expect(within(card).getByText(t.ticket)).toBeInTheDocument();
      for (const h of ['What we did', 'Decisions taken', 'Before', 'After'])
        expect(within(card).getByRole('heading', { name: h })).toBeInTheDocument();
      expect(
        within(card).getByRole('link', { name: new RegExp(`#${t.pr.number}`) }),
      ).toHaveAttribute('href', t.pr.url);
      for (const s of t.shots ?? [])
        expect(within(card).getByAltText(s.alt)).toHaveAttribute('src', s.src);
    }
    await userEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    for (const t of TASKS_201) expect(document.getElementById(t.id)).not.toHaveAttribute('open');
  });

  it('opens the ticket named in the link, so a shared /201-tasks#T-30 lands on it', async () => {
    mockApi({ ...baseHandlers });
    window.history.replaceState(null, '', '/201-tasks#T-30');
    renderApp('/201-tasks#T-30');
    await screen.findByRole('heading', { level: 1, name: '201 tasks' });
    await waitFor(() => expect(document.getElementById('T-30')).toHaveAttribute('open'));
    expect(document.getElementById('T-28')).not.toHaveAttribute('open');
  });
});
