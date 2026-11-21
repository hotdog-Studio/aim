// The real "is this port free" check (design 6.2). A port is free when the shell can listen on it on the loopback address AND no program
// answers a connection there afterwards: on Windows a bind on loopback can succeed while another program holds the wildcard address, and
// the first start of AIM's server would then fail on a port the shell had called free, so the check asks for a connection. It never listens
// on any other address: the first listen of a program with no rule on the wildcard address raises Windows' firewall question, and that question
// belongs to the "Other devices" switch (design 6.7), not to AIM.exe at its first start. Nothing here loads Electron.
import net from 'node:net';

/** The one address the shell listens on and connects to: the one AIM's web server binds. */
export const LOOPBACK = '127.0.0.1';

/** How long a connection may stay neither accepted nor refused before something is taken to be there (loopback answers at once). */
export const REACH_WAIT_MS = 1000;

/** Whether one listen on the loopback address and `port` works: the socket is closed again before this answers, so the next ask finds the port as it was. */
export type Bind = (port: number) => Promise<boolean>;

/** Whether a connection to `host` and `port` is accepted, or leaves its fate undecided (a program is there). */
export type Reach = (port: number, host: string) => Promise<boolean>;

/** Makes the socket `reachOnce` connects with; `net.connect` in the real check. */
export type Dial = (options: { port: number; host: string }) => net.Socket;

/** The real bind: listens exclusively on the loopback address, and says false for any error (in use, not allowed). */
export const bindOnce: Bind = (port) =>
  new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host: LOOPBACK, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });

/**
 * The real reach: connects and drops the socket at once, sending nothing. False only for a refusal (nothing listens there); an accepted
 * connection, a timeout and any other error all say true, because something might be there and the port is then not offered.
 */
export const reachOnce = (port: number, host: string, dial: Dial = net.connect): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const socket = dial({ port, host });
    const settle = (reached: boolean): void => {
      socket.destroy();
      resolve(reached);
    };
    socket.setTimeout(REACH_WAIT_MS);
    socket.once('connect', () => settle(true));
    socket.once('timeout', () => settle(true));
    socket.once('error', (error: NodeJS.ErrnoException) => settle(error.code !== 'ECONNREFUSED'));
  });

/**
 * Whether `port` is free: the listen on the loopback address works, and, with that socket closed again, a connection to the same address
 * is refused. A program on the wildcard address (IPv4, or IPv6 with IPv4 beside it) accepts the connection, so the port is taken; one on an
 * IPv6 address alone, which AIM's web does not conflict with, is refused and the port is free. The connection goes second, after the close
 * has finished, because the check's own socket would answer it otherwise.
 */
export async function isPortFree(
  port: number,
  bind: Bind = bindOnce,
  reach: Reach = (target, host) => reachOnce(target, host),
): Promise<boolean> {
  return (await bind(port)) && !(await reach(port, LOOPBACK));
}
