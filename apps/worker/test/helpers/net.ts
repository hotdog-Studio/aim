import net from 'node:net';
import type { AddressInfo } from 'node:net';

/** A loopback port nothing listens on right now, so parallel test files never share an rcd. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * A loopback `host:port` on a free port, for an option that takes an address function (`WorkerOptions.rcloneAddr`,
 * `RcdOptions.addr`): the rcd asks it at each start and once more when the port was taken in between (R735).
 */
export async function freeAddr(): Promise<string> {
  return `127.0.0.1:${await freePort()}`;
}

/** What a server says when its port is already bound, in each platform's words (rclone passes the OS's text on). The same list is `PORT_TAKEN` in `src/rclone/rcd.ts`, which cannot import this test helper. */
const PORT_TAKEN = ['eaddrinuse', 'address already in use', 'only one usage of each socket address'];

/** Whether `err` says the port the server asked for was taken: its `code`, or the message (a SysError's includes rclone's stderr). */
export function isPortTaken(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ((err as { code?: unknown }).code === 'EADDRINUSE') return true;
  const message = err.message.toLowerCase();
  return PORT_TAKEN.some((text) => message.includes(text));
}

/**
 * Runs `start` on `candidate` and gives it back; when the start fails the candidate is stopped first (no child is left
 * behind), and a stop that fails too is swallowed so the start error is the one thrown (88).
 */
export async function startOrStop<T extends { stop(): Promise<void> }>(
  candidate: T,
  start: (candidate: T) => Promise<void>,
): Promise<T> {
  try {
    await start(candidate);
  } catch (err) {
    await candidate.stop().catch(() => undefined);
    throw err;
  }
  return candidate;
}

/**
 * Starts a server on a free loopback `host:port` that `start` is given. `freePort()` closes its probe before the server
 * binds, so another process (a parallel test file) can take the port in between; the start then fails with the bind error
 * and is tried once more on a new port. Any other failure, and a second taken port, reach the caller.
 */
export async function startOnFreePort<T>(
  start: (addr: string) => Promise<T>,
  pick: () => Promise<number> = freePort,
): Promise<T> {
  try {
    return await start(`127.0.0.1:${await pick()}`);
  } catch (err) {
    if (!isPortTaken(err)) throw err;
    return start(`127.0.0.1:${await pick()}`);
  }
}
