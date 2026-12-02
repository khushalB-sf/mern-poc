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

function TaskCard({ t }: Readonly<{ t: Task201 }>) {
  const h = `task-${t.id}`;
  return (
    <article aria-labelledby={h} className="rounded-xl border border-line bg-surface p-5 shadow-sm">
      <p className="text-sm text-ink-soft">{t.ticket}</p>
      <h2 id={h} className="text-xl font-semibold">
        {t.id} · {t.title}
      </h2>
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
    </article>
  );
}

export function Tasks201Page() {
  useDocumentTitle('201 tasks');
  return (
    <Page>
      <PageHeader
        title="201 tasks"
        description="What each ticket for the 201 learning path covered: what we did, the decisions, how it was before and after, and the pull request."
      />
      <div className="space-y-6">
        {TASKS_201.map((t) => (
          <TaskCard key={t.id} t={t} />
        ))}
      </div>
    </Page>
  );
}
