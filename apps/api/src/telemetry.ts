import type { Logger } from 'pino';
import type { Config } from './config/env.js';

/**
 * Tracing (T-39). OFF unless TELEMETRY=azure. When it is off this file loads nothing: the OpenTelemetry packages are imported
 * by a dynamic `import()` inside the branch that needs them, so "off" means no code, no timers and no outbound connection.
 *
 * It has to run BEFORE the application code is loaded, because the instrumentation works by patching `http` and `pg` as they
 * are first imported. `server.ts` therefore starts it and only then imports `main.ts`, where Express, Prisma and `pg` are loaded.
 * (A side-effect import at the top of `server.ts` looks equivalent and is not: ES modules may evaluate siblings before a
 * module that awaits.)
 *
 * What it must never do: take the service down. A background export that fails is harmless (checked: the process keeps
 * running with the endpoint unreachable). The one place it was not harmless is the flush at shutdown: awaiting it threw an
 * unhandled error that crashed the process. So `shutdown` catches everything and gives up after a timeout.
 */
export interface Telemetry {
  shutdown(timeoutMs?: number): Promise<void>;
}
type Sdk = typeof import('@azure/monitor-opentelemetry');
export type SdkLoader = () => Promise<Sdk>;

const NOOP: Telemetry = { shutdown: async () => {} };

/**
 * Attributes that can carry the query string of the request URL, where a search term (`?q=…`) or an email would be. The HTTP
 * instrumentation's server spans write the raw query into `url.query` (advisory GHSA-3v2p-hm54-8qcq) and its own
 * `redactedQueryParams` option does not apply to incoming requests. Whatever exporter is attached, none of them gets the query.
 */
export function scrubQuery(attributes: Record<string, unknown>): void {
  if ('url.query' in attributes) attributes['url.query'] = '[redacted]';
  for (const key of ['url.full', 'http.url', 'http.target', 'url.original']) {
    const v = attributes[key];
    if (typeof v === 'string' && v.includes('?')) attributes[key] = `${v.split('?')[0]}?[redacted]`;
  }
}

/** A span processor that scrubs when a span starts (the attributes the instrumentation sets up front) and when it ends. */
export const scrubProcessor = {
  onStart(span: { attributes?: Record<string, unknown> }) {
    if (span.attributes) scrubQuery(span.attributes);
  },
  onEnd(span: { attributes?: Record<string, unknown> }) {
    if (span.attributes) scrubQuery(span.attributes);
  },
  forceFlush: async () => {},
  shutdown: async () => {},
};

const within = <T>(work: Promise<T>, ms: number) =>
  Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), ms).unref()),
  ]);

export async function startTelemetry(
  config: Config,
  log?: Pick<Logger, 'info' | 'warn'>,
  load: SdkLoader = () => import('@azure/monitor-opentelemetry'),
): Promise<Telemetry> {
  if (config.TELEMETRY === 'off') return NOOP;

  process.env.OTEL_SERVICE_NAME ??= 'interview-qb-api';
  const sdk = await load();
  const { routeLabel } = await import('./http/metrics.js');
  sdk.useAzureMonitor({
    azureMonitorExporterOptions: { connectionString: config.APPLICATIONINSIGHTS_CONNECTION_STRING },
    // The distro's extras are off: we have our own Prometheus metrics, and each extra is background traffic.
    enableLiveMetrics: false,
    enableStandardMetrics: false,
    enablePerformanceCounters: false,
    // Sampling is the volume control. A rate limit (not a ratio) means a caller who claims "sampled" in a traceparent cannot
    // decide how much we keep, and a quiet hour still keeps every trace.
    tracesPerSecond: config.TELEMETRY_TRACES_PER_SECOND,
    instrumentationOptions: {
      http: {
        enabled: true,
        // The server span is named "GET" and has no route (there is no Express instrumentation: its peer range conflicts with the
        // distro's). The route pattern ("GET /api/questions/:id", never the URL) is the same label the metrics use. This hook runs
        // when the response is done and just before the span ends.
        applyCustomAttributesOnSpan: (
          span: { setAttribute(k: string, v: string): unknown; updateName(n: string): unknown },
          req: { method?: string },
          res: unknown,
        ) => {
          const route = routeLabel(req as never, res as never);
          if (route === 'unmatched') return;
          span.setAttribute('http.route', route);
          span.updateName(`${req.method ?? 'GET'} ${route}`);
        },
      } as never,
      postgreSql: { enabled: true },
      mongoDb: { enabled: false },
      mySql: { enabled: false },
      redis: { enabled: false },
      redis4: { enabled: false },
      azureSdk: { enabled: false },
    },
    spanProcessors: [scrubProcessor as never],
  });
  // Never the connection string, and never a url that holds it.
  log?.info(
    { telemetry: 'azure', tracesPerSecond: config.TELEMETRY_TRACES_PER_SECOND },
    'telemetry started',
  );

  return {
    async shutdown(timeoutMs = 3000) {
      try {
        await within(sdk.shutdownAzureMonitor(), timeoutMs);
      } catch (err) {
        // The error text can quote the endpoint it failed to reach: log its kind only.
        log?.warn(
          { errorName: err instanceof Error ? err.name : 'unknown' },
          'telemetry flush failed or timed out',
        );
      }
    },
  };
}
