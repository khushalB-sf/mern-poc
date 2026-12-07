import type { ReactNode } from 'react';
import { DECISION_AREAS } from './decisions';
import { APPROACHES, SECURITY_ROWS } from './engineering';
import { FEATURE_ROWS, PATH_STAGES, QUESTIONS } from './learningPath';
import { MODULES_201, STAGES_201, countByStatus, type Status201 } from './path201';

const th = 'px-3 py-2 font-medium';

function Detail({ children }: Readonly<{ children: ReactNode }>) {
  return <div className="mt-8 space-y-6">{children}</div>;
}

/** The ten main decisions, each as problem, decision, why and the honest cost. */
export function ApproachPanel() {
  return (
    <Detail>
      <ol aria-label="Implementation decisions" className="grid gap-4 lg:grid-cols-2">
        {APPROACHES.map((a, i) => (
          <li
            key={a.id}
            aria-labelledby={`approach-${a.id}`}
            className="rounded-md border border-line bg-surface p-4"
          >
            <p className="text-xs font-semibold uppercase tracking-wide text-accent">
              Decision {i + 1}
            </p>
            <h3 id={`approach-${a.id}`} className="mt-1 text-lg font-semibold leading-snug">
              {a.title}
            </h3>
            <dl className="mt-3 space-y-2 text-sm">
              <div>
                <dt className="font-medium">The problem</dt>
                <dd className="text-ink-soft">{a.problem}</dd>
              </div>
              <div>
                <dt className="font-medium">What we did</dt>
                <dd className="text-ink-soft">{a.decision}</dd>
              </div>
              <div>
                <dt className="font-medium">Why</dt>
                <dd className="text-ink-soft">{a.why}</dd>
              </div>
              <div>
                <dt className="font-medium">The cost</dt>
                <dd className="text-ink-soft">{a.tradeoff}</dd>
              </div>
            </dl>
          </li>
        ))}
      </ol>
    </Detail>
  );
}

/** Threat, defence and the test that proves it. */
export function SecurityPanel() {
  return (
    <Detail>
      <div
        role="region"
        tabIndex={0}
        aria-label="Threats, the defence, and the tests that prove it"
        className="overflow-x-auto rounded-md border border-line bg-surface"
      >
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Threats, the defence, and the tests that prove it</caption>
          <thead>
            <tr className="border-b border-line text-ink-soft">
              <th scope="col" className={th}>
                Threat
              </th>
              <th scope="col" className={th}>
                Defence
              </th>
              <th scope="col" className={th}>
                Proven by
              </th>
            </tr>
          </thead>
          <tbody>
            {SECURITY_ROWS.map((r) => (
              <tr key={r.threat} className="border-b border-line align-top last:border-b-0">
                <th scope="row" className="px-3 py-2 font-medium">
                  {r.threat}
                </th>
                <td className="px-3 py-2 text-ink-soft">{r.defence}</td>
                <td className="px-3 py-2 font-mono text-xs text-ink-soft">{r.proof}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Detail>
  );
}

/** The app through the "React to Full Stack 101" path: where each topic lives, every feature, and the questions to answer. */
export function PathPanel() {
  return (
    <Detail>
      <section aria-labelledby="path-topics">
        <h3 id="path-topics" className="text-lg font-semibold">
          Where each topic lives in this app
        </h3>
        <div className="mt-3 grid gap-4 lg:grid-cols-2">
          {PATH_STAGES.map((stage) => (
            <section
              key={stage.id}
              aria-labelledby={`path-${stage.id}`}
              className="rounded-md border border-line bg-surface p-4"
            >
              <h4 id={`path-${stage.id}`} className="font-semibold leading-snug">
                {stage.title}
              </h4>
              <p className="mt-1 text-sm text-ink-soft">{stage.goal}</p>
              <dl className="mt-3 space-y-3 text-sm">
                {stage.topics.map((t) => (
                  <div key={t.topic}>
                    <dt className="font-medium">{t.topic}</dt>
                    <dd className="text-ink-soft">{t.where}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </section>

      <section aria-labelledby="path-features">
        <h3 id="path-features" className="text-lg font-semibold">
          Every feature at a glance
        </h3>
        <p className="mt-1 text-sm text-ink-soft">
          For each feature: who can use it, the API route it calls, the rule the server enforces,
          the database tables it changes and the tests that prove it.
        </p>
        <div
          role="region"
          tabIndex={0}
          aria-label="Each feature with its API, rules, tables and tests"
          className="mt-3 overflow-x-auto rounded-md border border-line bg-surface"
        >
          <table className="w-full text-left text-sm">
            <caption className="sr-only">
              Each feature with its API, rules, tables and tests
            </caption>
            <thead>
              <tr className="border-b border-line text-ink-soft">
                {['Feature', 'Who', 'API', 'Rules enforced', 'Tables', 'Proven by'].map((h) => (
                  <th key={h} scope="col" className={th}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {FEATURE_ROWS.map((r) => (
                <tr key={r.feature} className="border-b border-line align-top last:border-b-0">
                  <th scope="row" className="px-3 py-2 font-medium">
                    {r.feature}
                  </th>
                  <td className="px-3 py-2 text-ink-soft">{r.who}</td>
                  <td className="px-3 py-2 font-mono text-xs text-ink-soft">{r.api}</td>
                  <td className="px-3 py-2 text-ink-soft">{r.rules}</td>
                  <td className="px-3 py-2 font-mono text-xs text-ink-soft">{r.tables}</td>
                  <td className="px-3 py-2 font-mono text-xs text-ink-soft">{r.proof}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="path-questions">
        <h3 id="path-questions" className="text-lg font-semibold">
          Questions you should be able to answer
        </h3>
        <ul aria-label="Walkthrough questions" className="mt-3 space-y-2">
          {QUESTIONS.map((x) => (
            <li key={x.q}>
              <details className="rounded-md border border-line bg-surface px-4 py-3 text-sm">
                <summary className="cursor-pointer font-medium">{x.q}</summary>
                <p className="mt-2 text-ink-soft">{x.a}</p>
              </details>
            </li>
          ))}
        </ul>
      </section>
    </Detail>
  );
}

/** A word, not a colour, carries the status; the symbol is only a scanning aid. */
const STATUS_MARK: Record<Status201, string> = {
  Built: '●',
  Partly: '◐',
  Planned: '○',
  'Not applicable': '–',
};

/** The app through the "React to Full Stack 201" path: each of the 43 modules, how much of it is built, and what is missing. */
export function Path201Panel() {
  const count = countByStatus();
  return (
    <Detail>
      <section aria-labelledby="p201-how">
        <h3 id="p201-how" className="text-lg font-semibold">
          How to read this page
        </h3>
        <p className="mt-2 max-w-3xl text-sm text-ink-soft">
          Each row is one 201 module. It is <b>Built</b> only when every topic of that module is
          covered or does not apply. <b>Partly</b> means some topics are covered and some are
          missing, and the note says which. <b>Planned</b> means nothing is built yet. Every path
          listed is a real file in this repository, and a test fails if one is renamed or removed,
          so this table cannot quietly go stale. Each gap names the task that closes it.
        </p>
        <ul aria-label="Status summary" className="mt-3 flex flex-wrap gap-2 text-sm">
          {(Object.keys(count) as Status201[]).map((st) => (
            <li key={st} className="rounded-full border border-line px-3 py-1">
              <span aria-hidden="true">{STATUS_MARK[st]} </span>
              {st}: <b>{count[st]}</b>
            </li>
          ))}
        </ul>
      </section>
      {STAGES_201.map(({ stage, title }) => (
        <section key={stage} aria-labelledby={`p201-stage-${stage}`}>
          <h3 id={`p201-stage-${stage}`} className="text-lg font-semibold">
            Stage {stage} · {title}
          </h3>
          <div
            role="region"
            tabIndex={0}
            aria-label={`Stage ${stage} modules with their status`}
            className="mt-3 overflow-x-auto rounded-md border border-line bg-surface"
          >
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Stage {stage} modules with their status</caption>
              <thead>
                <tr className="border-b border-line text-ink-soft">
                  {[
                    'Module',
                    'Status',
                    'Where it lives in this app',
                    'What is covered, what is missing',
                  ].map((h) => (
                    <th key={h} scope="col" className={th}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {MODULES_201.filter((m) => m.stage === stage).map((m) => (
                  <tr key={m.id} className="border-b border-line align-top last:border-b-0">
                    <th scope="row" className="px-3 py-2 font-medium">
                      {m.id} {m.title}
                    </th>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span aria-hidden="true">{STATUS_MARK[m.status]} </span>
                      {m.status}
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-ink-soft">
                      {m.evidence.length === 0 ? (
                        <span className="font-sans">nothing yet</span>
                      ) : (
                        <ul className="space-y-1">
                          {m.evidence.map((e) => (
                            <li key={e} className="break-all">
                              {e}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className="px-3 py-2 text-ink-soft">
                      {m.note}
                      {m.tasks.length > 0 && (
                        <span className="mt-1 block text-xs">
                          Closed by <b>{m.tasks.join(', ')}</b>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </Detail>
  );
}

/** Every technical decision, by area: what was chosen, why, what was rejected and what it costs. */
export function DecisionsPanel() {
  const total = DECISION_AREAS.reduce((n, a) => n + a.decisions.length, 0);
  return (
    <Detail>
      <nav aria-label="Decision areas" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-ink-soft">{total} decisions. Jump to:</span>
        {DECISION_AREAS.map((a) => (
          <button
            key={a.id}
            type="button"
            onClick={() =>
              document
                .getElementById(`decisions-${a.id}`)
                ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }
            className="rounded-full border border-line px-3 py-1 text-ink-soft hover:border-control hover:text-ink"
          >
            {a.title} <span className="text-xs">({a.decisions.length})</span>
          </button>
        ))}
      </nav>

      {DECISION_AREAS.map((area) => (
        <section
          key={area.id}
          id={`decisions-${area.id}`}
          aria-labelledby={`decisions-${area.id}-h`}
          className="scroll-mt-6"
        >
          <h3 id={`decisions-${area.id}-h`} className="text-lg font-semibold">
            {area.title}
          </h3>
          <p className="mt-1 text-sm text-ink-soft">{area.intro}</p>
          <ol aria-label={`${area.title} decisions`} className="mt-3 space-y-3">
            {area.decisions.map((d) => (
              <li key={d.title} className="rounded-md border border-line bg-surface p-4">
                <h4 className="font-semibold leading-snug">{d.title}</h4>
                <p className="mt-1.5 text-sm">
                  <span className="font-medium">Chosen: </span>
                  {d.chosen}
                </p>
                <dl className="mt-3 grid gap-3 text-sm md:grid-cols-3">
                  <div>
                    <dt className="text-xs font-semibold uppercase tracking-wide text-accent">
                      Why
                    </dt>
                    <dd className="mt-0.5 text-ink-soft">{d.why}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold uppercase tracking-wide text-ink-soft">
                      Instead of
                    </dt>
                    <dd className="mt-0.5 text-ink-soft">{d.instead}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold uppercase tracking-wide text-danger">
                      The cost
                    </dt>
                    <dd className="mt-0.5 text-ink-soft">{d.cost}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </Detail>
  );
}
