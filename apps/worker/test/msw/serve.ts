import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getResponse } from 'msw';
import type { RequestHandler } from 'msw';

/** Where to listen: the loopback and any free port by default; the demo's services container (Task 179) asks for `0.0.0.0` and a fixed port. */
export interface ServeOptions {
  host?: string;
  port?: number;
}

export interface ServedHandlers {
  /** `http://127.0.0.1:<port>`: the origin the handlers answer at. */
  url: string;
  /** `METHOD /path` of every request no handler answered (answered 404), in arrival order. */
  unhandled: string[];
  close(): Promise<void>;
}

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * Serves MSW handlers (the `test/msw/*` models of Immich, a media server, a notifier) from a real listener on a loopback port, so a
 * child process (the real `immich` CLI, which the lane test runs) can talk to the same fake the in-process tests use. A request
 * no handler answers gets a 404 and is listed in `unhandled`; the lane test asserts that list is empty.
 */
export async function serveHandlers(handlers: RequestHandler[], listen: ServeOptions = {}): Promise<ServedHandlers> {
  const unhandled: string[] = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      const origin = `http://${req.headers.host ?? '127.0.0.1'}`;
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const request = new Request(new URL(req.url ?? '/', origin), {
        method: req.method,
        headers: Object.entries(req.headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(', ') : v] as [string, string]])),
        body: hasBody ? new Uint8Array(await bodyOf(req)) : undefined,
      });
      const response = await getResponse(handlers, request);
      if (response === undefined) {
        unhandled.push(`${request.method} ${new URL(request.url).pathname}`);
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'no handler', statusCode: 404 }));
        return;
      }
      const headers = Object.fromEntries(response.headers);
      delete headers['content-length']; // the body is re-read below
      res.writeHead(response.status, headers).end(Buffer.from(await response.arrayBuffer()));
    })().catch((e: unknown) => {
      res.writeHead(500).end(e instanceof Error ? e.message : String(e));
    });
  });
  await new Promise<void>((resolve) => server.listen(listen.port ?? 0, listen.host ?? '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    unhandled,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
