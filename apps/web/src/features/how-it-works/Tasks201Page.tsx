import { useEffect, useState } from 'react';
import { useDocumentTitle } from '../../shared/hooks/useDocumentTitle';
import { Page, PageHeader } from '../../shared/ui/Page';
import { MODULES_201 } from './path201';
import { TASKS_201, type Task201 } from './tasks201';

const title = (id: string) => MODULES_201.find((m) => m.id === id)?.title ?? id;

function List({ label, items }: Readonly<{ label: string; items: string[] }>) {
  return (
    <div>
      <h4 className="font-semibold">{label}</h4>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-ink-soft">
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}

function TaskCard({
  t,
  open,
  onToggle,
}: Readonly<{ t: Task201; open: boolean; onToggle: (open: boolean) => void }>) {
  const h = `task-${t.id}`;
  return (
    <details
      id={t.id}
      open={open}
      onToggle={(e) => onToggle(e.currentTarget.open)}
      className="scroll-mt-20 rounded-xl border border-line bg-surface p-5 shadow-sm"
    >
      <summary className="cursor-pointer">
        <span className="text-sm text-ink-soft">{t.ticket}</span>
        <h2 id={h} className="text-xl font-semibold">
          {t.id} · {t.title}
        </h2>
      </summary>
      <p className="mt-2 text-sm text-ink-soft">
        201 modules:{' '}
        {t.modules.map((id, i) => (
          <span key={id}>
            {i > 0 && ', '}
            <b>{id}</b> {title(id)}
          </span>
        ))}
      </p>

      <div className="mt-4 space-y-4">
        <List label="What we did" items={t.did} />
        <div>
          <h3 className="font-semibold">Decisions taken</h3>
          <ul className="mt-1 space-y-2 text-sm">
            {t.decisions.map((d) => (
              <li key={d.choice}>
                <b>{d.choice}</b> <span className="text-ink-soft">{d.why}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <List label="Before" items={t.before} />
          <List label="After" items={t.after} />
        </div>
        {t.shots?.map((s) => (
          <figure key={s.src}>
            <img
              src={s.src}
              alt={s.alt}
              loading="lazy"
              className="w-full rounded-md border border-line"
            />
            <figcaption className="mt-1 text-sm text-ink-soft">{s.caption}</figcaption>
          </figure>
        ))}
        <p className="text-sm">
          <b>PR:</b>{' '}
          <a className="underline" href={t.pr.url} target="_blank" rel="noreferrer">
            #{t.pr.number}
            <span className="sr-only"> (opens GitHub in a new tab)</span>
          </a>
          {' · '}
          <span className="text-ink-soft">
            Long version for learners: <code>{t.record}</code>
          </span>
        </p>
      </div>
    </details>
  );
}

const ids = TASKS_201.map((t) => t.id);

export function Tasks201Page() {
  useDocumentTitle('201 tasks');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const set = (id: string, on: boolean) =>
    setOpen((s) => {
      if (s.has(id) === on) return s;
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });

  // A link such as /201-tasks#T-30 (from the navigator, or shared) opens that ticket and scrolls to it.
  useEffect(() => {
    let frame = 0;
    const go = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      if (!ids.includes(id)) return;
      set(id, true);
      // The optional call: jsdom (the unit tests) has no scrollIntoView, and a frame that fires after the page is gone
      // must not throw (it failed the CI web-test job once).
      frame = requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView?.());
    };
    go();
    window.addEventListener('hashchange', go);
    return () => {
      window.removeEventListener('hashchange', go);
      cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <Page>
      <PageHeader
        title="201 tasks"
        description="What each ticket for the 201 learning path covered: what we did, the decisions, how it was before and after, and the pull request."
      />
      <nav
        aria-label="Jump to a ticket"
        className="lg:sticky lg:top-0 z-10 -mx-1 mb-4 flex flex-wrap items-center gap-2 bg-paper/95 px-1 py-2 backdrop-blur"
      >
        {TASKS_201.map((t) => (
          <a
            key={t.id}
            href={`#${t.id}`}
            className="rounded-full border border-line px-3 py-1 text-sm hover:bg-line/40"
          >
            {t.id}
            <span className="sr-only"> {t.title}</span>
          </a>
        ))}
        <span className="mx-1 text-ink-soft" aria-hidden="true">
          |
        </span>
        <button type="button" className="text-sm underline" onClick={() => setOpen(new Set(ids))}>
          Expand all
        </button>
        <button type="button" className="text-sm underline" onClick={() => setOpen(new Set())}>
          Collapse all
        </button>
      </nav>
      <div className="space-y-4">
        {TASKS_201.map((t) => (
          <TaskCard key={t.id} t={t} open={open.has(t.id)} onToggle={(on) => set(t.id, on)} />
        ))}
      </div>
    </Page>
  );
}
