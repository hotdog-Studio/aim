// Tests for scripts/test-loopback.mjs, the listener that scripts/tools-fetch.test.mjs and others start: `close()` is the end of every connection, not the start of it.
// A listener that said "closed" while a connection it had destroyed was still counted open made "no connection may stay open" fail on a slow machine whose client was
// still in the middle of a long body (the Jenkins controller, where a refused 60 MB body was still arriving).
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { describe, it } from 'node:test';
import { startLoopback } from './test-loopback.mjs';

/** A request whose response head and first bytes have arrived and whose body then goes on; resolves with the request, so that the test can end it. */
function openRequest(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ agent: false, hostname: '127.0.0.1', port, path: '/' }, (res) => {
      res.once('data', () => resolve(req));
      res.on('error', () => undefined);
    });
    req.on('error', reject);
  });
}

describe('startLoopback', () => {
  it('close() resolves only when a connection that was still open has closed: the listener is gone and no socket is counted', async () => {
    const server = await startLoopback((_req, res) => {
      res.writeHead(200, { 'content-length': '60000000' });
      res.write(Buffer.alloc(1000));
    });
    const req = await openRequest(server.port);
    assert.equal(server.openSockets(), 1, 'the connection is open before the close');
    await server.close();
    assert.equal(server.isListening(), false);
    assert.equal(server.openSockets(), 0, 'a connection the close destroyed is closed when it resolves');
    req.destroy();
  });

  it('settled() is true at once with no connection, true as soon as the last one closes by itself, and false when one is still open after its bound; close() then ends it', async () => {
    const server = await startLoopback((_req, res) => {
      res.writeHead(200, { 'content-length': '60000000' });
      res.write(Buffer.alloc(1000));
    });
    assert.equal(await server.settled(), true);
    const req = await openRequest(server.port);
    assert.equal(await server.settled(20), false, 'a connection nobody closed is still open after the bound');
    const closes = server.settled(20_000);
    req.destroy();
    assert.equal(await closes, true, 'the client closed it: the wait ends as soon as that is so');
    const held = await openRequest(server.port);
    assert.equal(await server.settled(20), false);
    await server.close();
    assert.equal(server.openSockets(), 0);
    held.destroy();
  });

  it('close() of a listener with no connection resolves at once and counts none', async () => {
    const server = await startLoopback((_req, res) => res.end('ok'));
    await server.close();
    assert.equal(server.isListening(), false);
    assert.equal(server.openSockets(), 0);
  });
});
