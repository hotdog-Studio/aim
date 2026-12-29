import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { SettingsFileBodySchema } from '@aim/core/settings-file';
import type { SettingsFile, SettingsFileBody, SettingsFileHead, SettingsFileLock } from '@aim/core/settings-file';

/** A wrong password and a damaged file are told apart by nobody: both are this, in these words. */
export class SettingsFileLockError extends Error {
  constructor() {
    super('Wrong password, or the file is damaged');
    this.name = 'SettingsFileLockError';
  }
}

// The cost is fixed here, not in the file: a file cannot ask this AIM for a cheaper key. A later format number may carry others.
const SCRYPT_COST = 2 ** 15;
const SCRYPT_BLOCK = 8;
const SCRYPT_PARALLEL = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** scrypt needs 128 * N * r bytes, 32 MiB at these values; Node's default limit is 32 MiB, so the cap is set above it. */
const SCRYPT_MAX_MEMORY = 64 * 1024 * 1024;

function keyOf(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      KEY_BYTES,
      { N: SCRYPT_COST, r: SCRYPT_BLOCK, p: SCRYPT_PARALLEL, maxmem: SCRYPT_MAX_MEMORY },
      (error, key) => (error === null ? resolve(key) : reject(error)),
    );
  });
}

/** What the lock's check covers besides the data: the head as written, so a changed head value fails the open. */
const aadOf = (head: unknown): Buffer => Buffer.from(JSON.stringify(head), 'utf8');

/**
 * `body` sealed with `password` (scrypt for the key, AES-256-GCM for the data), beside `head`, which stays readable and is covered by the
 * seal. `head` is returned as given: it is written to the file as it is, so the open reads back the same text the seal covered.
 */
export async function lockBody(head: object, body: SettingsFileBody, password: string): Promise<SettingsFile> {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', await keyOf(password, salt), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadOf(head));
  const data = Buffer.concat([cipher.update(JSON.stringify(body), 'utf8'), cipher.final()]);
  const locked: SettingsFileLock = {
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return { head: head as SettingsFileHead, locked };
}

/** A part of the lock as bytes, or the lock error when it is not the size it must be. */
function part(text: string, bytes: number): Buffer {
  const buffer = Buffer.from(text, 'base64');
  if (buffer.length !== bytes) throw new SettingsFileLockError();
  return buffer;
}

/**
 * The body of a locked file. `head` is the file's head as parsed from its JSON (not through a schema): any value changed since the seal
 * fails the open, and so does a wrong password, a part cut short or changed, and a content that is not a settings body. All of them throw
 * `SettingsFileLockError`.
 */
export async function unlockBody(head: unknown, locked: SettingsFileLock, password: string): Promise<SettingsFileBody> {
  const salt = part(locked.salt, SALT_BYTES);
  const iv = part(locked.iv, IV_BYTES);
  const tag = part(locked.tag, TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', await keyOf(password, salt), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aadOf(head));
  decipher.setAuthTag(tag);
  let plain: string;
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(locked.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new SettingsFileLockError();
  }
  const parsed = SettingsFileBodySchema.safeParse(parseJson(plain));
  if (!parsed.success) throw new SettingsFileLockError();
  return parsed.data;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
