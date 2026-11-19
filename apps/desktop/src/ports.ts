// The web's and the worker's ports (design 6.2). Plain logic: whether a port is free is asked through a parameter, so a busy port is tested
// without opening one, and nothing here loads Electron.

/** The pair the shell uses: the web server's port and the worker's. */
export interface PortPair {
  webPort: number;
  workerPort: number;
}

/** How many pairs `choosePorts` looks at, the remembered one included, before it gives up. */
export const MAX_PORT_TRIES = 50;

/** The last port there is. */
const LAST_PORT = 65_535;

/**
 * The ports to use: the remembered pair when both are free, else the next pair upward (both ports move together, by two, so the web
 * never takes the port the worker had), at most `MAX_PORT_TRIES` pairs in all and never past the last port. `changed` says the answer is
 * not the remembered pair, so the shell can tell the user and keep it (the web's address is the page's origin, and the browser keeps the
 * theme and the upload identity per origin: it should not move without a reason).
 * `isFree` is the caller's check, for example a try to listen on the port; a check that throws makes this throw.
 */
export async function choosePorts(saved: PortPair, isFree: (port: number) => Promise<boolean>): Promise<PortPair & { changed: boolean }> {
  let last = saved;
  for (let tried = 0; tried < MAX_PORT_TRIES; tried++) {
    const pair = { webPort: saved.webPort + 2 * tried, workerPort: saved.workerPort + 2 * tried };
    if (pair.webPort > LAST_PORT || pair.workerPort > LAST_PORT) break;
    last = pair;
    // The pairs are asked about one after another on purpose: the first free one wins, and each answer decides whether to ask on.
    if ((await isFree(pair.webPort)) && (await isFree(pair.workerPort))) return { ...pair, changed: tried > 0 }; // NOSONAR S9382: sequential by design
  }
  throw new Error(`No free pair of ports between ${saved.webPort} and ${last.workerPort}: another program holds them. Close it, or free a port, and start AIM again.`);
}
