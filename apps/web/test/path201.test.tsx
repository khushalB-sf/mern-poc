/**
 * The 201 tab says how much of the path this repository really does. These tests stop it lying:
 *   - it lists exactly the modules the API's catalogue (and so the tags and questions) lists, with the same titles;
 *   - every file it cites exists, so a rename or deletion fails here instead of leaving a stale claim;
 *   - a row is only "Built" with evidence, and everything else names the task that closes the gap.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  MODULES_201,
  STAGES_201,
  countByStatus,
  mindMap201,
  type Status201,
} from '../src/features/how-it-works/path201';
import { baseHandlers, mockApi, renderApp } from './helpers';

const REPO = resolve(__dirname, '../../..');

describe('the 201 data', () => {
  it('lists the same 43 modules, in the same order and with the same titles, as the API catalogue', async () => {
    // Loaded by PATH at run time, not imported: the web Docker image contains only apps/web, and its build type-checks
    // this folder, so a static import of an API file would break the image build (it did, until this was changed).
    const { LEARNING_MODULES } = (await import(
      /* @vite-ignore */ resolve(REPO, 'apps/api/src/seed/learning201.ts')
    )) as { LEARNING_MODULES: { id: string; title: string }[] };
    expect(MODULES_201.map((m) => [m.id, m.title])).toEqual(
      LEARNING_MODULES.map((m) => [m.id, m.title]),
    );
  });

  it('splits 16 + 18 + 9 across the three stages', () => {
    const count = (stage: number) => MODULES_201.filter((m) => m.stage === stage).length;
    expect([count(1), count(2), count(3)]).toEqual([16, 18, 9]);
    expect(STAGES_201.map((s) => s.ids)).toEqual([16, 18, 9]);
  });

  it('every file it cites exists in the repository', () => {
    const missing = MODULES_201.flatMap((m) =>
      m.evidence.filter((p) => !existsSync(resolve(REPO, p))).map((p) => `${m.id}: ${p}`),
    );
    expect(missing).toEqual([]);
  });

  it('every status is one of the four, and the evidence matches it', () => {
    const valid: Status201[] = ['Built', 'Partly', 'Planned', 'Not applicable'];
    for (const m of MODULES_201) {
      expect(valid, m.id).toContain(m.status);
      expect(m.note.trim().length, m.id).toBeGreaterThan(20);
      if (m.status === 'Built')
        expect(m.evidence.length, `${m.id} Built needs evidence`).toBeGreaterThanOrEqual(2);
      if (m.status === 'Partly')
        expect(m.evidence.length, `${m.id} Partly needs evidence`).toBeGreaterThanOrEqual(1);
    }
  });

  it('everything that is not Built names the task that closes it; Built and Not applicable name none', () => {
    for (const m of MODULES_201) {
      if (m.status === 'Partly' || m.status === 'Planned') {
        expect(m.tasks.length, `${m.id} needs a task`).toBeGreaterThan(0);
        for (const t of m.tasks) {
          const n = Number(/^T-(\d+)$/.exec(t)?.[1]);
          // T-28 to T-53 are the 201 track (docs/04-task-plan.md).
          expect(n >= 28 && n <= 53, `${m.id}: ${t} is not a 201 task id`).toBe(true);
        }
      } else {
        expect(m.tasks, m.id).toEqual([]);
      }
    }
  });

  it('counts add up to 43', () => {
    const c = countByStatus();
    expect(Object.values(c).reduce((a, b) => a + b, 0)).toBe(43);
  });
});

describe('the 201 tab', () => {
  it('opens from the address, shows every module under its stage, and says what is missing and which task fixes it', async () => {
    mockApi({ ...baseHandlers });
    renderApp('/how-it-works#path201');
    expect(await screen.findByRole('tab', { name: '201 path' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const panel = screen.getByRole('tabpanel');

    for (const { stage, title } of STAGES_201) {
      expect(
        within(panel).getByRole('heading', { name: `Stage ${stage} · ${title}` }),
      ).toBeInTheDocument();
    }
    // 43 module rows (the row header holds the module id and title)
    const rowHeaders = within(panel).getAllByRole('rowheader');
    expect(rowHeaders).toHaveLength(43);

    const row = within(panel)
      .getByRole('rowheader', { name: '1.8 Transactions and concurrency' })
      .closest('tr')!;
    expect(within(row).getByText(/Partly/)).toBeInTheDocument();
    expect(within(row).getByText('apps/api/test/concurrency.test.ts')).toBeInTheDocument();
    expect(within(row).getByText(/Missing: the isolation level/)).toBeInTheDocument();
    expect(within(row).getByText('T-33')).toBeInTheDocument();

    const built = within(panel)
      .getByRole('rowheader', { name: '1.14 Testing on the server' })
      .closest('tr')!;
    expect(within(built).getByText(/Built/)).toBeInTheDocument();
    expect(within(built).queryByText(/Closed by/)).not.toBeInTheDocument();
  });

  it('its status summary is computed from the same rows as the table', async () => {
    mockApi({ ...baseHandlers });
    renderApp('/how-it-works#path201');
    const panel = await screen.findByRole('tabpanel');
    const summary = within(panel).getByRole('list', { name: 'Status summary' });
    const c = countByStatus();
    for (const [status, n] of Object.entries(c)) {
      expect(
        within(summary)
          .getByText(new RegExp(`${status}:`))
          .closest('li'),
      ).toHaveTextContent(`${n}`);
    }
  });

  it('has a mind map built from the same rows', async () => {
    mockApi({ ...baseHandlers });
    renderApp('/how-it-works#path201');
    const map = await screen.findByRole('list', { name: '201 path: overview' });
    const stage1 = within(map)
      .getByText(/Stage 1 · Build the application half/)
      .closest('li')!;
    const rows = MODULES_201.filter((m) => m.stage === 1);
    expect(
      within(stage1).getByText(`Built ${rows.filter((m) => m.status === 'Built').length} of 16`),
    ).toBeInTheDocument();
    expect(mindMap201().branches).toHaveLength(3);
  });
});
