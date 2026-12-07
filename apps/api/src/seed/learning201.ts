/**
 * The "React to Full Stack 201" curriculum, as data. ONE list: the migration's tags, the seeded questions' tags and
 * the web page's status table are all checked against it by tests, so a typo fails a test instead of reaching a user.
 *
 * Module ids are the ones people already use ("1.8"). A module's tag is `learning-module:1.8`; the tag syntax
 * (`category:value`) already allows a hyphen in the category and dots in the value, so no parser change is needed.
 */
export const LEARNING_CATEGORY = { slug: 'learning-module', name: 'Learning module' } as const;

export interface LearningModule {
  /** "1.8": stage 1, module 8. Also the tag value. */
  id: string;
  stage: 1 | 2 | 3;
  title: string;
}

const stage = (n: 1 | 2 | 3, titles: string[]): LearningModule[] =>
  titles.map((title, i) => ({ id: `${n}.${i + 1}`, stage: n, title }));

export const LEARNING_MODULES: readonly LearningModule[] = [
  ...stage(1, [
    'The server as a runtime',
    'Project structure and configuration',
    'HTTP as an author',
    'Routing and middleware',
    'Application architecture',
    'Relational data and SQL',
    'Migrations',
    'Transactions and concurrency',
    'Authentication',
    'Authorization',
    'Querying at scale',
    'Time, money and locale',
    'Audit trails',
    'Testing on the server',
    'Document databases',
    'Caching fundamentals',
  ]),
  ...stage(2, [
    'Logging',
    'Telemetry and tracing',
    'Health checks and alerting',
    'Resilience',
    'Idempotency',
    'Security',
    'Performance',
    'Background processing and messaging',
    'Scheduled and recurring work',
    'Docker',
    'CI/CD',
    'File processing and reporting',
    'Notifications and email',
    'Real-time',
    'Webhooks and third-party integration',
    'Azure identity and secrets',
    'Azure compute and data',
    'Azure storage and edge',
  ]),
  ...stage(3, [
    'Distributed systems',
    'Event-driven architecture',
    'Data architecture',
    'Scalability',
    'Availability and disaster recovery',
    'Security architecture',
    'Decomposition and integration',
    'Migration and modernization',
    'Trade-offs and leadership',
  ]),
];

/** What the filter bar and chips show: the id is in the label so a chip is readable on its own. */
export const moduleLabel = (m: LearningModule) => `${m.id} ${m.title}`;
