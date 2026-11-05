import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A stub route's answer: a JSON body (none: an empty body), or SSE `data:` frames on a stream held open. */
export interface StubReply {
  status: number;
  body?: unknown;
  sse?: string[];
}

/**
 * What the stub keeps of a body sent with a content type other than JSON (an upload chunk): its
 * length and when its first and last bytes arrived (`performance.now()`), never the bytes themselves.
 */
export interface StubRawBody {
  bytes: number;
  /** Both undefined for an empty body. */
  firstChunkAt?: number;
  lastChunkAt?: number;
  /** Set when the sender went away before the end of the body. */
  aborted?: true;
}

/**
 * `req` carries the query and headers; `body` is the parsed JSON body (the raw text when not JSON),
 * a StubRawBody for a non-JSON content type, else undefined.
 */
export type StubHandler = (req: IncomingMessage, body: unknown) => StubReply | Promise<StubReply>;

/** Keyed `'<METHOD> <pathname>'`, matched exactly; the query is not part of the key. */
export type StubRoutes = Record<string, StubHandler>;

export interface StubCall {
  method: string;
  /** The request path with its query. */
  path: string;
  /** As the handler gets it: JSON, text, a StubRawBody or undefined. */
  body: unknown;
}

export interface StubWorker {
  url: string;
  token: string;
  /** Holds `worker.token`; removed by close(). */
  configDir: string;
  /** Every request in arrival order, including the ones answered 401 for a bad token. */
  calls: StubCall[];
  /** How many SSE streams have closed (the client went away, or close() ran). */
  readonly sseClosed: number;
  /** Destroys open connections and removes `configDir`; safe to call twice. */
  close(): Promise<void>;
}

/** A non-JSON body's length and arrival times as it streams in, so a test can tell it was not buffered upstream. */
async function readRaw(req: IncomingMessage): Promise<StubRawBody> {
  const raw: StubRawBody = { bytes: 0 };
  try {
    for await (const chunk of req) {
      const now = performance.now();
      raw.firstChunkAt ??= now;
      raw.lastChunkAt = now;
      raw.bytes += (chunk as Buffer).byteLength;
    }
  } catch {
    // The sender went away mid-body; `complete` below records it.
  }
  if (!req.complete) raw.aborted = true;
  return raw;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const type = req.headers['content-type'];
  if (type !== undefined && !type.includes('json')) return readRaw(req);
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (body === undefined) res.writeHead(status).end();
  else res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/**
 * A stand-in for the worker's loopback API on 127.0.0.1 (random port) with the same bearer check,
 * so web tests run the real worker client against it.
 */
export async function startStubWorker(routes: StubRoutes): Promise<StubWorker> {
  const configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-stub-'));
  const token = randomBytes(32).toString('hex');
  await writeFile(path.join(configDir, 'worker.token'), token);
  const calls: StubCall[] = [];
  let sseClosed = 0;

  async function respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const target = req.url ?? '/';
    const body = await readBody(req);
    calls.push({ method, path: target, body });
    if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
    const handler = routes[`${method} ${new URL(target, 'http://stub').pathname}`];
    if (handler === undefined) return send(res, 404, { error: `Route ${method} ${target} not found` });
    const reply = await handler(req, body);
    if (res.destroyed) return; // the client went away while the handler ran
    if (reply.sse === undefined) return send(res, reply.status, reply.body);
    res.on('close', () => sseClosed++);
    res.writeHead(reply.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const frame of reply.sse) res.write(`data: ${frame}\n\n`);
  }

  const server = createServer((req, res) => {
    respond(req, res).catch((e: unknown) => {
      if (res.headersSent) res.destroy();
      else send(res, 500, { error: e instanceof Error ? e.message : String(e) });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await rm(configDir, { recursive: true, force: true });
    })());

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    configDir,
    calls,
    get sseClosed() {
      return sseClosed;
    },
    close,
  };
}
