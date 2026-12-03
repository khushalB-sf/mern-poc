/**
 * Shared by the exporter test and the telemetry exercise script: the BUILT api run under plain `node`, and a fake Application
 * Insights ingestion endpoint on this machine. See telemetry.exporter.test.ts for why this is a child process.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const API = resolve(import.meta.dirname, '..');

export interface Harness {
  build: string;
  ca: string;
  certs: { key: Buffer; cert: Buffer };
  cleanup(): void;
}

/** Compiles the API to JS (as production runs it) and makes a throw-away TLS certificate for the fake endpoint. Needs `openssl`. */
export function prepareHarness(build = join(API, '.telebuild')): Harness {
  execFileSync(
    process.execPath,
    [
      resolve(API, '../../node_modules/typescript/bin/tsc'),
      '-p',
      'tsconfig.build.json',
      '--outDir',
      build,
    ],
    { cwd: API, stdio: 'pipe' },
  );
  const scratch = mkdtempSync(join(tmpdir(), 'qb-tele-'));
  const ca = join(scratch, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(scratch, 'key.pem'),
      '-out',
      ca,
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ],
    { stdio: 'pipe' },
  );
  return {
    build,
    ca,
    certs: { key: readFileSync(join(scratch, 'key.pem')), cert: readFileSync(ca) },
    cleanup() {
      rmSync(build, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

/** The part of an Application Insights envelope that we read. */
export interface Item {
  time?: string;
  tags: Record<string, string>;
  data?: {
    baseType?: string;
    baseData: {
      name: string;
      url?: string;
      type?: string;
      id?: string;
      data?: string;
      target?: string;
      duration?: string;
      success?: boolean;
      resultCode?: string;
      responseCode?: string;
      properties?: Record<string, string>;
    };
  };
}
export type Captured = { raw: string; items: Item[] };

/** A fake ingestion endpoint. `tls: false` is the wrong protocol on purpose (the exporter always speaks TLS). */
export async function ingest(h: Harness, tls: boolean) {
  const bodies: string[] = [];
  const handler: http.RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') body = gunzipSync(body);
      bodies.push(body.toString());
      // Answer as the real service does: how many items arrived and were accepted. (An earlier version said 0 and 0 to every
      // batch, which the exporter can read as a partial failure.)
      const n = body
        .toString()
        .trim()
        .split('\n')
        .reduce((sum, line) => {
          try {
            const parsed = JSON.parse(line) as unknown;
            return sum + (Array.isArray(parsed) ? parsed.length : 1);
          } catch {
            return sum;
          }
        }, 0);
      res
        .setHeader('content-type', 'application/json')
        .end(JSON.stringify({ itemsReceived: n, itemsAccepted: n, errors: [] }));
    });
  };
  const server = tls ? https.createServer(h.certs, handler) : http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    captured: (): Captured => ({
      raw: bodies.join('\n'),
      items: bodies.flatMap((b) =>
        b
          .trim()
          .split('\n')
          .flatMap((l) => {
            try {
              return JSON.parse(l) as Item[];
            } catch {
              return [];
            }
          }),
      ),
    }),
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

export interface Api {
  port: number;
  out: () => string;
  stop: () => Promise<number | null>;
  alive: () => boolean;
  /** Sends a signal and returns at once (`stop` sends SIGTERM and waits). T-41 uses it to signal while a request is in flight. */
  signal: (sig: NodeJS.Signals) => void;
  /** Resolves with the exit code once the process is gone, or `undefined` if it is still running after `ms`. */
  waitExit: (ms: number) => Promise<number | null | undefined>;
}

/** Runs the built server in a child process. `env` is the whole environment the server needs (DATABASE_URL, secrets, TELEMETRY…). */
export async function startApi(h: Harness, env: Record<string, string>): Promise<Api> {
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  let out = '';
  const child: ChildProcess = spawn(process.execPath, [join(h.build, 'server.js')], {
    cwd: API,
    env: { ...process.env, PORT: String(port), NODE_EXTRA_CA_CERTS: h.ca, ...env },
  });
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  let exited: number | null | undefined;
  child.on('exit', (code) => (exited = code));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    port,
    out: () => out,
    alive: () => exited === undefined,
    signal: (sig) => void child.kill(sig),
    waitExit: async (ms) => {
      for (let i = 0; i < ms / 50 && exited === undefined; i++)
        await new Promise((r) => setTimeout(r, 50));
      return exited;
    },
    stop: async () => {
      child.kill('SIGTERM');
      for (let i = 0; i < 200 && exited === undefined; i++)
        await new Promise((r) => setTimeout(r, 100));
      if (exited === undefined) child.kill('SIGKILL');
      return exited ?? null;
    },
  };
}

export const logLines = (out: string) =>
  out
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as { msg?: string; traceId?: string });
const hex = (n: number) =>
  Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
export const tid = () => hex(32).replace(/^0+$/, '1'.repeat(32));
export const sid = () => hex(16);
