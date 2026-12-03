/**
 * A stand-in for Redis that speaks just enough of its protocol (RESP2) for ioredis and rate-limit-redis: INFO, SCRIPT LOAD, EVALSHA
 * (the "increment" and "get" scripts, evaluated here in JavaScript), DECR, DEL. It can be stopped and started again on the same
 * port, and a restart forgets its scripts and counters, as a real Redis without persistence does (so the client's NOSCRIPT
 * reload path is exercised).
 *
 * WHY A FAKE: there is no Redis server on this machine and Docker did not answer (docs/201/T-41-resilience.md, Decision 4). What this
 * proves is our breaker and our wiring against a server that goes away and comes back. It does NOT prove Redis's own behaviour.
 */
import { createHash } from 'node:crypto';
import net, { type AddressInfo } from 'node:net';

type Reply = string | number | null | Reply[] | { error: string };

function encode(r: Reply): string {
  if (r === null) return '$-1\r\n';
  if (typeof r === 'number') return `:${r}\r\n`;
  if (typeof r === 'string') return `$${Buffer.byteLength(r)}\r\n${r}\r\n`;
  if (Array.isArray(r)) return `*${r.length}\r\n${r.map(encode).join('')}`;
  return `-${r.error}\r\n`;
}

/** Splits as many complete commands (arrays of bulk strings) as `buf` holds. Returns them and the unparsed rest. */
function parse(buf: Buffer): { commands: string[][]; rest: Buffer } {
  const commands: string[][] = [];
  let pos = 0;
  for (;;) {
    if (buf[pos] !== 0x2a) break; // '*'
    const lineEnd = buf.indexOf('\r\n', pos);
    if (lineEnd < 0) break;
    const n = Number(buf.subarray(pos + 1, lineEnd).toString());
    let p = lineEnd + 2;
    const args: string[] = [];
    let complete = true;
    for (let i = 0; i < n; i++) {
      const e = buf.indexOf('\r\n', p);
      if (e < 0 || buf[p] !== 0x24) {
        complete = false;
        break;
      }
      const len = Number(buf.subarray(p + 1, e).toString());
      if (buf.length < e + 2 + len + 2) {
        complete = false;
        break;
      }
      args.push(buf.subarray(e + 2, e + 2 + len).toString());
      p = e + 2 + len + 2;
    }
    if (!complete) break;
    commands.push(args);
    pos = p;
  }
  return { commands, rest: buf.subarray(pos) };
}

export class FakeRedis {
  /** How many times each command was received since the object was made (survives restarts). */
  readonly seen: Record<string, number> = {};
  private server?: net.Server;
  private sockets = new Set<net.Socket>();
  private scripts = new Map<string, string>();
  private counters = new Map<string, { hits: number; expiresAt: number }>();
  port = 0;

  async start(port = this.port) {
    const server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => {});
      let pending: Buffer = Buffer.alloc(0);
      socket.on('data', (d) => {
        const { commands, rest } = parse(Buffer.concat([pending, d]));
        pending = rest;
        for (const c of commands) socket.write(encode(this.handle(c)));
      });
    });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.port;
  }

  /** Goes away: refuses new connections, drops the open ones, forgets everything (a restart without persistence). */
  async stop() {
    this.scripts = new Map();
    this.counters = new Map();
    for (const s of this.sockets) s.destroy();
    this.sockets = new Set();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise((r) => server.close(r));
  }

  get url() {
    return `redis://127.0.0.1:${this.port}`;
  }

  private handle(args: string[]): Reply {
    const name = args[0]!.toUpperCase();
    this.seen[name] = (this.seen[name] ?? 0) + 1;
    switch (name) {
      case 'INFO':
        return '# Server\r\nredis_version:7.2.0\r\nloading:0\r\n';
      case 'SCRIPT': {
        const script = args[2] ?? '';
        const sha = createHash('sha1').update(script).digest('hex');
        this.scripts.set(sha, script);
        return sha;
      }
      case 'EVALSHA': {
        const script = this.scripts.get(args[1] ?? '');
        if (script === undefined) return { error: 'NOSCRIPT No matching script. Please use EVAL.' };
        const key = args[3]!;
        const now = Date.now();
        let c = this.counters.get(key);
        if (script.includes('INCR')) {
          const windowMs = Number(args[4]);
          if (!c || c.expiresAt <= now) {
            c = { hits: 1, expiresAt: now + windowMs };
            this.counters.set(key, c);
            return [1, windowMs];
          }
          c.hits += 1;
          return [c.hits, c.expiresAt - now];
        }
        return c && c.expiresAt > now ? [c.hits, c.expiresAt - now] : [0, -2];
      }
      case 'DECR': {
        const c = this.counters.get(args[1]!);
        if (c) c.hits -= 1;
        return c?.hits ?? -1;
      }
      case 'DEL':
        return this.counters.delete(args[1]!) ? 1 : 0;
      default:
        return { error: `ERR unknown command '${name}'` };
    }
  }
}
