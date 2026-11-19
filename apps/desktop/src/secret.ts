// The window's secret (D104): made at each start, handed to the server as `AIM_DESKTOP_SECRET`, kept by the shell. Nothing here loads Electron.
import { randomBytes } from 'node:crypto';

/** The secret's size in bytes. */
const SECRET_BYTES = 32;

/** A new secret: 32 random bytes as 64 hex digits. `random` is the source of the bytes, replaceable for a test. */
export function newSecret(random: (size: number) => Uint8Array = randomBytes): string {
  return Buffer.from(random(SECRET_BYTES)).toString('hex');
}
