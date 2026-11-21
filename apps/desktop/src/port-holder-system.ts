// The real programs behind `port-holder.ts`: the one place the shell starts a system program for the port's holder. Nothing here loads Electron.
import { execFile } from 'node:child_process';
import type { RunTool } from './port-holder.ts';

/** The most a system program may print (a netstat table of a busy machine is a few hundred KB). */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Starts `file` (an absolute path, which the caller built) with `args` as an argument array: no shell, no console window, ended when it runs past `boundMs`.
 * Resolves with its standard output; rejects when it cannot be started, exits with an error or is cut.
 */
export const runTool: RunTool = (file, args, boundMs) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: boundMs, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(stdout);
    });
  });

/**
 * The account the shell runs as, `DOMAIN\name`; undefined when either part is missing or the system will not say the name (`userName` is `os.userInfo().username`, which
 * throws on a system with no entry for the user): nothing is then "the user's own".
 */
export function currentUser(env: NodeJS.ProcessEnv, userName: () => string): string | undefined {
  const domain = env.USERDOMAIN;
  let name: string;
  try {
    name = userName();
  } catch {
    return undefined;
  }
  return domain === undefined || domain === '' || name === '' ? undefined : `${domain}\\${name}`;
}

/** The text of the file `file`, `undefined` when it is not there; any other failure rejects (a lock that cannot be read is not a lock that is not there). */
export async function textOrUndefined(read: (file: string) => Promise<string>, file: string): Promise<string | undefined> {
  try {
    return await read(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Whether process `pid` lives: a signal 0 reaches it (or is refused for lack of rights, which is a process too). `kill` is `process.kill`. */
export function processAlive(pid: number, kill: (pid: number, signal: 0) => unknown): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
