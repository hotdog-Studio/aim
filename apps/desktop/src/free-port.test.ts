import { EventEmitter } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOOPBACK,
  REACH_WAIT_MS,
  bindOnce,
  isPortFree,
  reachOnce,
  type Bind,
  type Reach,
} from './free-port.ts';

/** Servers a test holds open, closed after it. */
const held: net.Server[] = [];
afterEach(async () => {
  await Promise.all(
    held.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

/** Resolves with the port a server listens on once it does, and holds the server open (closed after the test). */
function listening(server: net.Server, listen: (ready: () => void) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    held.push(server);
    server.once('error', reject);
    listen(() => resolve((server.address() as net.AddressInfo).port));
  });
}

/** Listens on a loopback address (the IPv4 or the IPv6 one) and an ephemeral port (0) or the given one; resolves with the port. The address is written out in each listen: nothing here may listen beyond loopback. */
function holdLoopback(address: '127.0.0.1' | '::1', port = 0): Promise<number> {
  const server = net.createServer();
  return listening(server, (ready) =>
    address === '::1'
      ? server.listen({ port, host: '::1' }, ready)
      : server.listen({ port, host: '127.0.0.1' }, ready),
  );
}

/**
 * Whether this machine may be asked Windows' firewall question (docs/testing.md): AIM_TEST_WILDCARD_LISTEN=1. A program with no firewall rule that listens on the wildcard address
 * (or on Node's default, which is every address) makes Windows show "Windows Security" on the desktop, and on the Jenkins Windows agent that desktop is shared by every project.
 * The development PC's node.exe has a rule, so a developer may set the variable by hand; neither the local gate nor the Jenkins lane ever does.
 */
const WILDCARD_LISTEN = process.env.AIM_TEST_WILDCARD_LISTEN === '1';
const NEEDS_WILDCARD = '(needs AIM_TEST_WILDCARD_LISTEN=1: a listen beyond loopback raises the firewall question)';

/** Listens on a WILDCARD address (`host` none: Node's own default, IPv4 and IPv6 together) and an ephemeral port; refuses to listen at all unless the machine may be asked. */
function holdWildcard(host: string | undefined): Promise<number> {
  if (!WILDCARD_LISTEN) throw new Error('holdWildcard listens beyond loopback: it runs only with AIM_TEST_WILDCARD_LISTEN=1 (WILDCARD_LISTEN)');
  const server = net.createServer();
  return listening(server, (ready) => server.listen({ port: 0, host }, ready));
}

/** Whether this host can listen on the IPv6 loopback address (a container or a CI host may have none: the bind then says EADDRNOTAVAIL). */
const HAS_IPV6_LOOPBACK = await new Promise<boolean>((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen({ port: 0, host: '::1' }, () => probe.close(() => resolve(true)));
});

/** A port nobody holds right now: one that was just held and let go. */
async function unusedPort(): Promise<number> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve) =>
    server.listen({ port: 0, host: '127.0.0.1' }, () =>
      resolve((server.address() as net.AddressInfo).port),
    ),
  );
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A socket that does nothing until the test makes it: what `reachOnce` is given in place of `net.connect`. */
function fakeSocket() {
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() });
  return { socket, dial: vi.fn(() => socket as unknown as net.Socket) };
}

describe('isPortFree with the fakes (the rule, on every machine)', () => {
  it('listens on the loopback address only, then asks that address for a connection, and is true when the listen worked and nothing answered', async () => {
    const bind = vi.fn<Bind>(async () => true);
    const reach = vi.fn<Reach>(async () => false);
    await expect(isPortFree(8000, bind, reach)).resolves.toBe(true);
    expect(bind).toHaveBeenCalledWith(8000);
    expect(reach).toHaveBeenCalledWith(8000, '127.0.0.1');
    expect(LOOPBACK).toBe('127.0.0.1');
  });

  it('is false when a connection is accepted although the listen worked (a program holds the wildcard address: on Windows a bind on loopback can succeed beside it)', async () => {
    await expect(
      isPortFree(
        8000,
        async () => true,
        async () => true,
      ),
    ).resolves.toBe(false);
  });

  it('is false when the listen on the loopback address fails, and asks for no connection then', async () => {
    const reach = vi.fn(async () => false);
    await expect(isPortFree(8000, async () => false, reach)).resolves.toBe(false);
    expect(reach).not.toHaveBeenCalled();
  });

  it("asks for the connection only after the listen has been closed (the check's own socket would answer it otherwise)", async () => {
    const order: string[] = [];
    await isPortFree(
      8000,
      async () => {
        order.push('listen, then close');
        return true;
      },
      async () => {
        order.push('connect');
        return false;
      },
    );
    expect(order).toEqual(['listen, then close', 'connect']);
  });
});

describe('reachOnce with a fake socket', () => {
  it('is true when the connection is accepted, and drops the socket at once', async () => {
    const { socket, dial } = fakeSocket();
    const result = reachOnce(8000, '127.0.0.1', dial);
    socket.emit('connect');
    await expect(result).resolves.toBe(true);
    expect(dial).toHaveBeenCalledWith({ port: 8000, host: '127.0.0.1' });
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  it('is false only when the connection is refused (nothing listens), and drops the socket', async () => {
    const { socket, dial } = fakeSocket();
    const result = reachOnce(8000, '127.0.0.1', dial);
    socket.emit(
      'error',
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    );
    await expect(result).resolves.toBe(false);
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  it('is true for any other error (something is there that the check could not read): the port is called taken, not free', async () => {
    const { socket, dial } = fakeSocket();
    const result = reachOnce(8000, '127.0.0.1', dial);
    socket.emit('error', Object.assign(new Error('connect EACCES'), { code: 'EACCES' }));
    await expect(result).resolves.toBe(true);
  });

  it('is true when the connection is neither accepted nor refused within the wait', async () => {
    const { socket, dial } = fakeSocket();
    const result = reachOnce(8000, '127.0.0.1', dial);
    expect(socket.setTimeout).toHaveBeenCalledWith(REACH_WAIT_MS);
    socket.emit('timeout');
    await expect(result).resolves.toBe(true);
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('isPortFree with real sockets', () => {
  it('is true for a port nobody holds', async () => {
    await expect(isPortFree(await unusedPort())).resolves.toBe(true);
  }, 5000);

  it('is false while a program listens on the loopback address', async () => {
    const port = await holdLoopback('127.0.0.1');
    await expect(isPortFree(port)).resolves.toBe(false);
  }, 5000);

  it.skipIf(!WILDCARD_LISTEN)(`is false while a program listens on the wildcard address (the check itself never listens there) ${NEEDS_WILDCARD}`, async () => {
    const port = await holdWildcard('0.0.0.0');
    await expect(isPortFree(port)).resolves.toBe(false);
  }, 5000);

  it.skipIf(!WILDCARD_LISTEN)(`is false while a program listens on IPv4 and IPv6 together (Node's default listen, no host) ${NEEDS_WILDCARD}`, async () => {
    const port = await holdWildcard(undefined);
    await expect(isPortFree(port)).resolves.toBe(false);
  }, 5000);

  it.skipIf(!HAS_IPV6_LOOPBACK)(
    "is true while a program listens only on ::1 (skipped on a host with no IPv6 loopback): AIM's web binds 127.0.0.1 and starts beside it",
    async () => {
      const port = await holdLoopback('::1');
      await expect(isPortFree(port)).resolves.toBe(true);
    },
    5000,
  );

  it('is true again once the holder lets go (the check itself holds nothing)', async () => {
    const port = await unusedPort();
    await expect(isPortFree(port)).resolves.toBe(true);
    await expect(isPortFree(port)).resolves.toBe(true);
    const again = await holdLoopback('127.0.0.1', port);
    expect(again).toBe(port);
  }, 5000);

  it('bindOnce says false for a port that is taken on the loopback address and true for one that is not', async () => {
    const port = await holdLoopback('127.0.0.1');
    await expect(bindOnce(port)).resolves.toBe(false);
    await expect(bindOnce(await unusedPort())).resolves.toBe(true);
  }, 5000);

  it('reachOnce says true for a port something accepts on, sends it nothing, and false for one nobody listens on', async () => {
    const received: Buffer[] = [];
    const server = net.createServer((socket) => socket.on('data', (chunk) => received.push(chunk)));
    held.push(server);
    const port = await new Promise<number>((resolve) =>
      server.listen({ port: 0, host: '127.0.0.1' }, () =>
        resolve((server.address() as net.AddressInfo).port),
      ),
    );
    await expect(reachOnce(port, '127.0.0.1')).resolves.toBe(true);
    await expect(reachOnce(await unusedPort(), '127.0.0.1')).resolves.toBe(false);
    expect(Buffer.concat(received)).toHaveLength(0);
  }, 5000);
});
