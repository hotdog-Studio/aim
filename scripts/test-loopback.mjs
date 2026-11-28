// Test seam for scripts/tools-fetch.test.mjs and its child process (Task W3-fetch): the fetch command only asks for https URLs, so the tests
// serve stand-in archives from a plain-http listener on 127.0.0.1 and hand the command this `request`, which takes an `https://127.0.0.1:<port>/...`
// URL and connects to that port over http. The code under test sees https; the wire is loopback and nothing leaves the machine.
import http from 'node:http';
import { setImmediate } from 'node:timers';

/** The `request(url, { signal, headers })` of `downloadFile`, over a loopback http listener. */
export function loopbackRequest(target, { signal, headers }) {
  return new Promise((resolve, reject) => {
    const req = http.get({ agent: false, hostname: '127.0.0.1', port: target.port, path: target.pathname + target.search, signal, headers }, (res) =>
      resolve({ statusCode: res.statusCode, headers: res.headers, body: res }),
    );
    req.on('error', reject);
  });
}

/**
 * A listener on 127.0.0.1 (port chosen by the system) that answers every request with `handler(req, res)`. Resolves with `{ port, url(path),
 * requests (the paths asked, in order), close() }`; `close()` destroys every open connection first and resolves when each of them has closed and the listener is gone.
 */
export async function startLoopback(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    handler(req, res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    requests,
    url: (p) => `https://127.0.0.1:${port}${p}`,
    isListening: () => server.listening,
    openSockets: () => sockets.size,
    close: async () => {
      // A destroyed socket is closed when its own 'close' event has been emitted (a loop turn later, and the listener's close callback comes before it): wait for each one, so that a
      // connection still open when this is called is not counted open after it resolves.
      const closing = [...sockets].map((socket) => new Promise((resolve) => socket.once('close', resolve)));
      for (const socket of sockets) socket.destroy();
      await Promise.all(closing);
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}
