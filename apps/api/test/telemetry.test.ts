/**
 * T-39 subtask 3, in-process half: configuration, the off switch, shutdown that cannot hurt, the query-string scrub, and the
 * trace id read from the active span. The SDK is NEVER started in this process (it registers itself globally, once, and cannot
 * be undone): `telemetry.exporter.test.ts` runs the real thing in a child process.
 */
import { trace } from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { traceContext } from '../src/http/trace.js';
import { scrubProcessor, scrubQuery, startTelemetry, type SdkLoader } from '../src/telemetry.js';
import { testEnv } from './helpers.js';

const KEY = '11111111-2222-3333-4444-555555555555';
const CS = `InstrumentationKey=${KEY};IngestionEndpoint=https://example.test/`;
const cfg = (over: Record<string, string> = {}) => loadConfig({ ...testEnv, ...over });

afterEach(() => vi.restoreAllMocks());

describe('configuration', () => {
  it('is off by default and needs nothing else', () => {
    const c = cfg();
    expect(c.TELEMETRY).toBe('off');
    expect(c.APPLICATIONINSIGHTS_CONNECTION_STRING).toBeUndefined();
    expect(c.TELEMETRY_TRACES_PER_SECOND).toBe(5);
  });

  it('azure without a connection string is refused at startup, by name', () => {
    expect(() => cfg({ TELEMETRY: 'azure' })).toThrow('APPLICATIONINSIGHTS_CONNECTION_STRING');
  });

  it('a connection string without an instrumentation key is refused, and the error never quotes it', () => {
    const secret = 'IngestionEndpoint=https://secret-host.test/;Token=SUPER-SECRET-VALUE';
    let message = '';
    try {
      cfg({ TELEMETRY: 'azure', APPLICATIONINSIGHTS_CONNECTION_STRING: secret });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('APPLICATIONINSIGHTS_CONNECTION_STRING');
    expect(message).not.toContain('SUPER-SECRET-VALUE');
    expect(message).not.toContain('secret-host');
  });

  it('accepts a good one, and bounds the sampling rate', () => {
    expect(cfg({ TELEMETRY: 'azure', APPLICATIONINSIGHTS_CONNECTION_STRING: CS }).TELEMETRY).toBe(
      'azure',
    );
    for (const bad of ['0', '-1', '1001', 'many']) {
      expect(() => cfg({ TELEMETRY_TRACES_PER_SECOND: bad }), bad).toThrow(
        'TELEMETRY_TRACES_PER_SECOND',
      );
    }
  });

  it('an unknown mode is refused (no silently-on typo)', () => {
    expect(() => cfg({ TELEMETRY: 'on' })).toThrow('TELEMETRY');
  });
});

describe('startTelemetry', () => {
  const fakeSdk = (over: Record<string, unknown> = {}) => {
    const sdk = { useAzureMonitor: vi.fn(), shutdownAzureMonitor: vi.fn(async () => {}), ...over };
    const load = vi.fn(async () => sdk) as unknown as SdkLoader & ReturnType<typeof vi.fn>;
    return { sdk, load };
  };

  it('off: the SDK is not even loaded', async () => {
    const { load } = fakeSdk();
    const t = await startTelemetry(cfg(), undefined, load);
    expect(load).not.toHaveBeenCalled();
    await expect(t.shutdown()).resolves.toBeUndefined();
  });

  it('azure: starts the SDK once with the connection string, our extras switched off, our own sampling and the scrub', async () => {
    const { sdk, load } = fakeSdk();
    const log = { info: vi.fn(), warn: vi.fn() };
    await startTelemetry(
      cfg({
        TELEMETRY: 'azure',
        APPLICATIONINSIGHTS_CONNECTION_STRING: CS,
        TELEMETRY_TRACES_PER_SECOND: '2',
      }),
      log,
      load,
    );
    expect(load).toHaveBeenCalledTimes(1);
    expect(sdk.useAzureMonitor).toHaveBeenCalledTimes(1);
    const o = sdk.useAzureMonitor.mock.calls[0]![0];
    expect(o.azureMonitorExporterOptions.connectionString).toBe(CS);
    expect(o).toMatchObject({
      enableLiveMetrics: false,
      enableStandardMetrics: false,
      enablePerformanceCounters: false,
      tracesPerSecond: 2,
    });
    expect(o.instrumentationOptions.http.enabled).toBe(true);
    expect(o.instrumentationOptions.postgreSql.enabled).toBe(true);
    for (const off of ['mongoDb', 'mySql', 'redis', 'redis4', 'azureSdk'])
      expect(o.instrumentationOptions[off].enabled, off).toBe(false);
    expect(o.spanProcessors).toContain(scrubProcessor);
    // The startup line names the mode and the rate and nothing secret.
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(KEY);
  });

  it('the route hook names the span "METHOD /route/pattern" and leaves an unmatched request alone', async () => {
    const { sdk, load } = fakeSdk();
    await startTelemetry(
      cfg({ TELEMETRY: 'azure', APPLICATIONINSIGHTS_CONNECTION_STRING: CS }),
      undefined,
      load,
    );
    const hook =
      sdk.useAzureMonitor.mock.calls[0]![0].instrumentationOptions.http.applyCustomAttributesOnSpan;
    const span = { setAttribute: vi.fn(), updateName: vi.fn() };
    const res = { locals: { routeBase: '/api/questions' } };
    hook(span, { method: 'GET', route: { path: '/:id' } }, res);
    expect(span.setAttribute).toHaveBeenCalledWith('http.route', '/api/questions/:id');
    expect(span.updateName).toHaveBeenCalledWith('GET /api/questions/:id');
    const other = { setAttribute: vi.fn(), updateName: vi.fn() };
    hook(other, { method: 'GET' }, { locals: {} });
    expect(other.updateName).not.toHaveBeenCalled();
  });

  it('a flush that FAILS does not throw (the spike showed an unhandled flush error crashing the process)', async () => {
    const { load } = fakeSdk({
      shutdownAzureMonitor: vi.fn(async () => {
        throw Object.assign(new Error(`ECONNREFUSED https://host/?ikey=${KEY}`), {
          name: 'RestError',
        });
      }),
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const t = await startTelemetry(
      cfg({ TELEMETRY: 'azure', APPLICATIONINSIGHTS_CONNECTION_STRING: CS }),
      log,
      load,
    );
    await expect(t.shutdown()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith({ errorName: 'RestError' }, expect.any(String));
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(KEY); // the error text can quote the endpoint
  });

  it('a flush that HANGS gives up at the timeout', async () => {
    const { load } = fakeSdk({ shutdownAzureMonitor: vi.fn(() => new Promise<void>(() => {})) });
    const log = { info: vi.fn(), warn: vi.fn() };
    const t = await startTelemetry(
      cfg({ TELEMETRY: 'azure', APPLICATIONINSIGHTS_CONNECTION_STRING: CS }),
      log,
      load,
    );
    const started = Date.now();
    await t.shutdown(60);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe('the query-string scrub (GHSA-3v2p-hm54-8qcq: server spans carry the raw query)', () => {
  it('rewrites every attribute that can hold the query, and nothing else', () => {
    const attrs: Record<string, unknown> = {
      'url.query': 'q=SECRET-SEARCH&email=a@b.c',
      'url.full': 'http://h/api/questions?q=SECRET-SEARCH',
      'http.url': 'http://h/api/questions?q=SECRET-SEARCH',
      'http.target': '/api/questions?q=SECRET-SEARCH',
      'url.original': '/api/questions?q=SECRET-SEARCH',
      'url.path': '/api/questions',
      'http.request.method': 'GET',
      'http.response.status_code': 200,
    };
    scrubQuery(attrs);
    expect(JSON.stringify(attrs)).not.toContain('SECRET-SEARCH');
    expect(JSON.stringify(attrs)).not.toContain('a@b.c');
    expect(attrs['url.path']).toBe('/api/questions');
    expect(attrs['http.response.status_code']).toBe(200);
    expect(attrs['url.full']).toBe('http://h/api/questions?[redacted]');
    scrubQuery(attrs); // running twice changes nothing
    expect(attrs['url.full']).toBe('http://h/api/questions?[redacted]');
  });

  it('a URL without a query string is left exactly as it is', () => {
    const attrs: Record<string, unknown> = { 'url.full': 'http://h/api/health' };
    scrubQuery(attrs);
    expect(attrs['url.full']).toBe('http://h/api/health');
  });

  it('the processor scrubs both when a span starts and when it ends', () => {
    const span = { attributes: { 'url.query': 'q=SECRET' } as Record<string, unknown> };
    scrubProcessor.onStart(span);
    expect(span.attributes['url.query']).toBe('[redacted]');
    span.attributes['url.query'] = 'q=SET-LATER';
    scrubProcessor.onEnd(span);
    expect(span.attributes['url.query']).toBe('[redacted]');
  });
});

describe('the trace id comes from the active span when there is one', () => {
  const run = (
    active: { traceId: string; spanId: string; traceFlags: number } | undefined,
    header?: string,
  ) => {
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(
      active ? ({ spanContext: () => active } as never) : undefined,
    );
    const res = { locals: {} as Record<string, string>, setHeader: vi.fn() };
    const req = {
      headers: header ? { traceparent: header } : {},
      log: { child: vi.fn(() => 'child-logger') },
    };
    traceContext(req as never, res as never, () => {});
    return { res, req };
  };

  it('a valid active span wins over the header: the log and the backend share one id by construction', () => {
    const id = 'a'.repeat(32);
    const { res } = run(
      { traceId: id, spanId: 'b'.repeat(16), traceFlags: 1 },
      `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`,
    );
    expect(res.locals.traceId).toBe(id);
    expect(res.setHeader).toHaveBeenCalledWith('X-Trace-Id', id);
  });

  it('an invalid (all-zero) span context is ignored: the header, then a fresh id', () => {
    const zero = { traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 };
    expect(run(zero, `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`).res.locals.traceId).toBe(
      'c'.repeat(32),
    );
    expect(run(zero).res.locals.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('no span (telemetry off): the header is parsed here', () => {
    expect(run(undefined, `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`).res.locals.traceId).toBe(
      'c'.repeat(32),
    );
  });
});
