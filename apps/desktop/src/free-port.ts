// The real "is this port free" check (design 6.2). A port is free when the shell can listen on it on the loopback address AND on the
// wildcard address: on Windows a bind on loopback can succeed while another program holds the wildcard address, and the first start of AIM's
// server would then fail on a port the shell had called free. Nothing here loads Electron.
import net from 'node:net';

/** The addresses that must both be free, asked in this order: the one AIM's web server binds, then the one that would conflict with it. */
export const CHECKED_ADDRESSES = ['127.0.0.1', '0.0.0.0'] as const;

/** Whether one listen on `host` and `port` works: the socket is closed again before this answers, so the next ask finds the port as it was. */
export type Bind = (port: number, host: string) => Promise<boolean>;

/** The real bind: listens exclusively, and says false for any error (in use, not allowed, no such address). */
export const bindOnce: Bind = (port, host) =>
  new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });

/**
 * Whether `port` is free on every checked address. The addresses are tried one after the other (two sockets on one port would collide
 * with each other), and the second is not tried when the first is taken.
 */
export async function isPortFree(port: number, bind: Bind = bindOnce): Promise<boolean> {
  return (await bind(port, CHECKED_ADDRESSES[0])) && (await bind(port, CHECKED_ADDRESSES[1]));
}
