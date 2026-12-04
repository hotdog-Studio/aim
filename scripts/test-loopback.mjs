// Test seam for scripts/tools-fetch.test.mjs and its child process (Task W3-fetch): the fetch command only asks for https URLs, so the tests
// serve stand-in archives from a plain-http listener on 127.0.0.1 and hand the command this `request`, which takes an `https://127.0.0.1:<port>/...`
// URL and connects to that port over http. The code under test sees https; the wire is loopback and nothing leaves the machine.
import http from 'node:http';
import { clearTimeout, setImmediate, setTimeout } from 'node:timers';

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
 * requests (the paths asked, in order), openSockets(), settled(ms), close() }`.
 * `settled(ms)` resolves true when no connection is open, as soon as that is so, and false when one is still open after `ms` (default 5000): ask it BEFORE close() to learn whether the code
 * under test left a connection open, because `close()` destroys what is open, waits for each connection to close (at most `ms`, default 10000, else it rejects naming the open count)
 * and resolves when the listener is gone: after it nothing is open, whatever was.
 */
export async function startLoopback(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    handler(req, res);
  });
  const waiting = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      if (sockets.size === 0) for (const done of waiting) done();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    requests,
    url: (p) => `https://127.0.0.1:${port}${p}`,
    isListening: () => server.listening,
    openSockets: () => sockets.size,
    settled: (ms = 5000) =>
      new Promise((resolve) => {
        if (sockets.size === 0) return resolve(true);
        const done = () => {
          clearTimeout(timer);
          waiting.delete(done);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiting.delete(done);
          resolve(false);
        }, ms);
        waiting.add(done);
      }),
    close: async (ms = 10_000) => {
      // A destroyed socket is closed when its own 'close' event has been emitted (a loop turn later, and the listener's close callback comes before it): wait for each one, so that a
      // connection still open when this is called is not counted open after it resolves.
      const open = sockets.size;
      const closing = [...sockets].map((socket) => new Promise((resolve) => socket.once('close', resolve)));
      for (const socket of sockets) socket.destroy();
      let timer;
      const bound = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`the loopback listener's close(): ${open} connection(s) destroyed, ${sockets.size} still not closed after ${ms} ms`)), ms);
      });
      try {
        await Promise.race([Promise.all(closing), bound]);
      } catch (error) {
        server.close(); // not awaited (it would wait for the very connections that did not close): the listener takes no new connection, and the rejection still goes to the caller
        throw error;
      } finally {
        clearTimeout(timer);
      }
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}
