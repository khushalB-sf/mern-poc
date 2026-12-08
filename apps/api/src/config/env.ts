import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

// .env lives at the repo root for local dev; in Docker the variables come from the environment.
loadDotenv({ path: '../../.env', quiet: true });

/** The demo password printed in the README. It is not a default of anything: it is only ever used when someone writes it down (T-43). */
export const DEFAULT_SEED_PASSWORD = 'Passw0rd!demo';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
  JWT_REFRESH_SECRET: z.string().min(32, 'must be at least 32 characters'),
  // Origins allowed to make state-changing requests (CSRF Origin check, ADR-006).
  ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:3000')
    .transform((v) =>
      v
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  // false by default: Safari drops Secure cookies on http://localhost.
  COOKIE_SECURE: bool.default(false),
  RATE_LIMIT_LOGIN_PER_MIN: z.coerce.number().int().min(1).default(5),
  // Per client IP across ALL emails, so rotating the email cannot get around the per-email limit
  // (credential stuffing, and Argon2 is expensive to compute for every guess).
  RATE_LIMIT_LOGIN_IP_PER_MIN: z.coerce.number().int().min(1).default(30),
  // Number of reverse proxies in front of the API whose X-Forwarded-For is trusted (0 = none).
  // Anything above 0 is only safe if clients cannot reach the API port directly.
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  // Per authenticated user, across the questions API (search is debounced in the UI, so this is generous).
  RATE_LIMIT_API_PER_MIN: z.coerce.number().int().min(1).default(120),
  // Per authenticated user, shared by everything else behind sign-in: /tags, /clients and /admin/*.
  RATE_LIMIT_OTHER_PER_MIN: z.coerce.number().int().min(1).default(120),
  // Per client IP, for /auth/refresh and /auth/logout (no user is known yet when they are called).
  RATE_LIMIT_AUTH_PER_MIN: z.coerce.number().int().min(1).default(30),
  // Per client IP, for /health* and /metrics (nobody is signed in). A platform probe is a few calls a minute, so this is far above
  // real use; it only exists so an anonymous flood is refused, and a 429 is logged where a successful probe is not.
  RATE_LIMIT_PROBE_PER_MIN: z.coerce.number().int().min(1).default(600),
  // Serves Swagger UI at /api/docs and the spec at /api/openapi.json (public: it describes the contract only).
  // Default: on except in production, so a deployment does not publish its API contract by accident.
  DOCS_ENABLED: bool.optional(),
  // A query running longer than this is cancelled, so one pathological search cannot hold a connection (0 = off).
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(15_000),
  // How long a request waits to get a database connection (connecting, or queuing behind a full pool) before it fails with a 503
  // instead of waiting for ever. It must stay below DB_STATEMENT_TIMEOUT_MS (docs/201/T-41-resilience.md has the whole budget).
  DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(2_000),
  // Bearer token for GET /api/metrics (Prometheus). Unset = the endpoint does not exist.
  METRICS_TOKEN: z.string().min(16, 'must be at least 16 characters').optional(),
  // Tracing and telemetry (T-39). Off by default: with `off` the OpenTelemetry packages are never even loaded and nothing
  // leaves the process. `azure` sends traces to Application Insights and needs the connection string below.
  TELEMETRY: z.enum(['off', 'azure']).default('off'),
  // A SECRET (it holds the instrumentation key): never logged, never echoed in an error.
  APPLICATIONINSIGHTS_CONNECTION_STRING: z
    .string()
    .regex(/InstrumentationKey=[0-9a-fA-F-]{36}/, 'must contain InstrumentationKey=<guid>')
    .optional(),
  // Sampling is the volume control: at most this many traces a second are kept, whatever callers claim in their traceparent.
  TELEMETRY_TRACES_PER_SECOND: z.coerce.number().min(0.1).max(1000).default(5),
  // The first admin of a real deployment (created once, when there is no active admin).
  // Shared store for rate limits, so several API processes count together. Unset: in-memory, per process.
  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\//, 'must start with redis:// or rediss://')
    .optional(),
  ADMIN_EMAIL: z.email().max(254).optional(),
  ADMIN_PASSWORD: z.string().min(12, 'must be at least 12 characters').max(200).optional(),
  // Outgoing mail (T-54). Unset SMTP_HOST = no mail: self-registration is then off (its routes answer 404), because nobody could verify.
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  // true = TLS from the first byte (port 465). false = plain, upgraded with STARTTLS when the server offers it.
  SMTP_SECURE: bool.default(false),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  MAIL_FROM: z.string().min(3).max(254).optional(),
  // Where the web app lives, for the links in emails. From config, never from a request header (a Host header is the caller's to choose).
  APP_BASE_URL: z.url().optional(),
  // Per client IP and hour, for registering and for asking for another verification email.
  RATE_LIMIT_REGISTER_PER_HOUR: z.coerce.number().int().min(1).default(5),
  SEED_ON_START: bool.default(false),
  // No default (T-43): a default is what a deployment gets by doing nothing. Required, below, when SEED_ON_START is true.
  SEED_PASSWORD: z.string().min(8).optional(),
});

export type Config = Omit<z.infer<typeof schema>, 'DOCS_ENABLED'> & { DOCS_ENABLED: boolean };

export function loadConfig(raw: Record<string, string | undefined> = process.env): Config {
  // Compose passes `VAR: ${VAR:-}` as an empty string when an option is off; blank means unset.
  const source = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== ''));
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    // Names and reasons only: never echo values (they may be secrets).
    const details = parsed.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  if (parsed.data.JWT_ACCESS_SECRET === parsed.data.JWT_REFRESH_SECRET) {
    throw new Error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ');
  }
  // https deployment (Secure cookies) must not run on the committed placeholder secrets.
  const { COOKIE_SECURE, JWT_ACCESS_SECRET, JWT_REFRESH_SECRET } = parsed.data;
  if (
    COOKIE_SECURE &&
    [JWT_ACCESS_SECRET, JWT_REFRESH_SECRET].some((s) => s.startsWith('dev-only'))
  ) {
    throw new Error('Replace the dev-only JWT secrets before enabling COOKIE_SECURE');
  }
  if (parsed.data.TELEMETRY === 'azure' && !parsed.data.APPLICATIONINSIGHTS_CONNECTION_STRING) {
    throw new Error('TELEMETRY=azure needs APPLICATIONINSIGHTS_CONNECTION_STRING');
  }
  if (parsed.data.SMTP_HOST && !(parsed.data.MAIL_FROM && parsed.data.APP_BASE_URL)) {
    throw new Error(
      'SMTP_HOST needs MAIL_FROM and APP_BASE_URL (the sender, and where the links in emails point)',
    );
  }
  if (Boolean(parsed.data.SMTP_USER) !== Boolean(parsed.data.SMTP_PASS)) {
    throw new Error('SMTP_USER and SMTP_PASS must be set together');
  }
  if (Boolean(parsed.data.ADMIN_EMAIL) !== Boolean(parsed.data.ADMIN_PASSWORD)) {
    throw new Error(
      'ADMIN_EMAIL and ADMIN_PASSWORD must be set together (ADMIN_PASSWORD is missing or ADMIN_EMAIL is)',
    );
  }
  // Seeding needs a password that someone wrote down. There is nothing to fall back on, so a stale .env (SEED_ON_START=true
  // from an old copy) stops the migrate job with a message that says what to do, instead of creating accounts with a known password.
  if (parsed.data.SEED_ON_START && !parsed.data.SEED_PASSWORD) {
    throw new Error(
      'SEED_ON_START=true needs SEED_PASSWORD, the password every demo account will share (8+ characters). ' +
        'Set it in .env (.env.example has the demo value), or set SEED_ON_START=false and use ADMIN_EMAIL and ADMIN_PASSWORD for a real first admin',
    );
  }
  // https deployment must not seed demo accounts with the published password.
  if (
    COOKIE_SECURE &&
    parsed.data.SEED_ON_START &&
    parsed.data.SEED_PASSWORD === DEFAULT_SEED_PASSWORD
  ) {
    throw new Error('Set a custom SEED_PASSWORD before seeding demo accounts with COOKIE_SECURE');
  }
  return {
    ...parsed.data,
    DOCS_ENABLED: parsed.data.DOCS_ENABLED ?? parsed.data.NODE_ENV !== 'production',
  };
}
