import { randomBytes } from 'node:crypto';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * The bearer token every API request must carry, in `<configDir>/worker.token`
 * where the web app reads it. An existing token is kept so a restart does not
 * lock out a web process that already read it. The file is always left at mode
 * 0600: `writeFile`'s mode only applies when it creates the file.
 */
export async function ensureWorkerToken(configDir: string): Promise<string> {
  const file = path.join(configDir, 'worker.token');
  try {
    const existing = (await readFile(file, 'utf8')).trim();
    await chmod(file, 0o600);
    if (existing) return existing;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const token = randomBytes(32).toString('hex');
  await writeFile(file, token, { mode: 0o600 });
  return token;
}
