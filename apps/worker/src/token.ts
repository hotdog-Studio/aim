import { randomBytes } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { messageOf } from './errors.ts';

export interface TokenDeps {
  /** Default: one `console.warn` line. */
  log?: (line: string) => void;
  /** Default: `fs.promises.chmod`; tests pass one that fails. */
  chmod?: (file: string, mode: number) => Promise<void>;
}

/**
 * The bearer token every API request must carry, in `<configDir>/worker.token`
 * where the web app reads it. An existing token is kept so a restart does not
 * lock out a web process that already read it. The file is always set to mode
 * 0600 (`writeFile`'s mode only applies when it creates the file); a filesystem
 * that refuses it gets a warning, not a worker that cannot start.
 */
export async function ensureWorkerToken(configDir: string, deps: TokenDeps = {}): Promise<string> {
  const file = path.join(configDir, 'worker.token');
  try {
    const existing = (await readFile(file, 'utf8')).trim();
    await tighten(file, deps);
    if (existing) return existing;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const token = randomBytes(32).toString('hex');
  await writeFile(file, token, { mode: 0o600 });
  return token;
}

/**
 * Mode 0600, or one warn line: a filesystem that cannot hold mode bits (vfat, exFAT, some CIFS
 * mounts) refuses the chmod, and the worker must still start.
 */
async function tighten(file: string, deps: TokenDeps): Promise<void> {
  try {
    await (deps.chmod ?? chmod)(file, 0o600);
  } catch (e) {
    (deps.log ?? console.warn)(`Could not set mode 0600 on ${file}: ${messageOf(e)}`);
  }
}
