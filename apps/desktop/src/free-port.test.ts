import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHECKED_ADDRESSES, bindOnce, isPortFree } from './free-port.ts';

/** Servers a test holds open, closed after it. */
const held: net.Server[] = [];
afterEach(async () => {
  await Promise.all(held.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** Listens on `host` and an ephemeral port (0) or the given one; resolves with the port. */
function hold(host: string, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    held.push(server);
    server.once('error', reject);
    server.listen({ port, host }, () => resolve((server.address() as net.AddressInfo).port));
  });
}

/** A port nobody holds right now: one that was just held and let go. */
async function unusedPort(): Promise<number> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve) => server.listen({ port: 0, host: '127.0.0.1' }, () => resolve((server.address() as net.AddressInfo).port)));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('isPortFree with the fake bind (the rule, on every machine)', () => {
  it('asks the loopback address and then the wildcard address, one after the other, and is true only when both are free', async () => {
    const calls: string[] = [];
    const bind = vi.fn(async (_port: number, host: string) => {
      calls.push(host);
      return true;
    });
    await expect(isPortFree(8000, bind)).resolves.toBe(true);
    expect(calls).toEqual(['127.0.0.1', '0.0.0.0']);
    expect([...CHECKED_ADDRESSES]).toEqual(['127.0.0.1', '0.0.0.0']);
  });

  it('is false when only the wildcard address is taken (on Windows a bind on loopback can succeed while another program holds it)', async () => {
    await expect(isPortFree(8000, async (_port, host) => host !== '0.0.0.0')).resolves.toBe(false);
  });

  it('is false when only the loopback address is taken, and does not ask the wildcard then', async () => {
    const bind = vi.fn(async (_port: number, host: string) => host !== '127.0.0.1');
    await expect(isPortFree(8000, bind)).resolves.toBe(false);
    expect(bind).toHaveBeenCalledTimes(1);
  });
});

describe('isPortFree with real sockets', () => {
  it('is true for a port nobody holds', async () => {
    await expect(isPortFree(await unusedPort())).resolves.toBe(true);
  }, 5000);

  it('is false while a program listens on the loopback address', async () => {
    const port = await hold('127.0.0.1');
    await expect(isPortFree(port)).resolves.toBe(false);
  }, 5000);

  it('is false while a program listens on the wildcard address', async () => {
    const port = await hold('0.0.0.0');
    await expect(isPortFree(port)).resolves.toBe(false);
  }, 5000);

  it('is true again once the holder lets go (the check itself holds nothing)', async () => {
    const port = await unusedPort();
    await expect(isPortFree(port)).resolves.toBe(true);
    await expect(isPortFree(port)).resolves.toBe(true);
    const again = await hold('127.0.0.1', port);
    expect(again).toBe(port);
  }, 5000);

  it('bindOnce says false for a port that is taken on that address and true for one that is not', async () => {
    const port = await hold('127.0.0.1');
    await expect(bindOnce(port, '127.0.0.1')).resolves.toBe(false);
    await expect(bindOnce(await unusedPort(), '127.0.0.1')).resolves.toBe(true);
  }, 5000);

  it('bindOnce says false for an address this machine does not have', async () => {
    await expect(bindOnce(await unusedPort(), '203.0.113.77')).resolves.toBe(false);
  }, 5000);
});
