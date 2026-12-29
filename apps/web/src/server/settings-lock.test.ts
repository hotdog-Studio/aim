import { describe, expect, it } from 'vitest';
import { defaultSettings } from '@aim/core/settings';
import { readSettingsFile } from '@aim/core/settings-file';
import type { SettingsFileBody, SettingsFileLock } from '@aim/core/settings-file';
import { SettingsFileLockError, lockBody, unlockBody } from './settings-lock.ts';

const WORDS = 'Wrong password, or the file is damaged';
const PASSWORD = 'correct horse battery';

const head = {
  kind: 'aim-settings',
  format: 1,
  aim_version: '1.20.9',
  platform: 'linux',
  packaging: 'server',
  saved_at: '2026-12-29T10:00:00.000Z',
  secrets: true,
};

const body = (): SettingsFileBody => ({
  settings: {
    ...defaultSettings(),
    exporters: [{ id: 'nas', type: 'demo', name: 'NAS', enabled: true, order: 0, config: { root: '/mnt/nas', api_key: 'fixture-secret-7f3a' } }],
  },
  left_out: {},
  cards: [{ id: 'CARD-1', nickname: 'Body 1', ignored: false, rules: null, label: null, vendor: null, model: null, fstype: null, size: null }],
});

/** The file as a person's disk holds it: the text, read back the way a load reads it. */
async function locked(password = PASSWORD): Promise<{ head: unknown; locked: SettingsFileLock }> {
  const file = await lockBody(head, body(), password);
  if (!('locked' in file)) throw new Error('lockBody gave an unlocked file');
  return { head: file.head, locked: file.locked };
}

const flipByte = (base64: string, at: number): string => {
  const bytes = Buffer.from(base64, 'base64');
  bytes[at] = (bytes[at] ?? 0) ^ 0x01;
  return bytes.toString('base64');
};

describe('lockBody and unlockBody', { timeout: 20_000 }, () => {
  it('gives the body back with the password, from a file that is only ciphertext', async () => {
    const file = await lockBody(head, body(), PASSWORD);
    const text = JSON.stringify(file);
    expect(text).not.toContain('fixture-secret-7f3a');
    expect(text).not.toContain('CARD-1');
    expect(file).toEqual({ head, locked: expect.objectContaining({ kdf: 'scrypt' }) });
    const read = readSettingsFile(text);
    if (!read.ok || !('locked' in read.file)) throw new Error('the locked file does not read as one');
    expect(await unlockBody(read.head, read.file.locked, PASSWORD)).toEqual(body());
  });

  it('uses a fresh salt and iv each time, with the sizes the lock is built on', async () => {
    const first = await locked();
    const second = await locked();
    expect(first.locked.salt).not.toBe(second.locked.salt);
    expect(first.locked.iv).not.toBe(second.locked.iv);
    expect(Buffer.from(first.locked.salt, 'base64')).toHaveLength(16);
    expect(Buffer.from(first.locked.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(first.locked.tag, 'base64')).toHaveLength(16);
  });

  it('refuses a wrong password with the one message', async () => {
    const file = await locked();
    const failure = await unlockBody(file.head, file.locked, 'not the password').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SettingsFileLockError);
    expect((failure as Error).message).toBe(WORDS);
  });

  it('refuses a changed byte in the data with the same message', async () => {
    const file = await locked();
    const changed = { ...file.locked, data: flipByte(file.locked.data, 3) };
    await expect(unlockBody(file.head, changed, PASSWORD)).rejects.toThrow(WORDS);
  });

  it('refuses a changed tag, salt or iv with the same message', async () => {
    const file = await locked();
    for (const part of ['tag', 'salt', 'iv'] as const) {
      const changed = { ...file.locked, [part]: flipByte(file.locked[part], 0) };
      await expect(unlockBody(file.head, changed, PASSWORD), part).rejects.toThrow(WORDS);
    }
  });

  it('refuses a changed head value, and a head key added, with the same message', async () => {
    const file = await locked();
    await expect(unlockBody({ ...head, aim_version: '1.20.10' }, file.locked, PASSWORD)).rejects.toThrow(WORDS);
    await expect(unlockBody({ ...head, secrets: false }, file.locked, PASSWORD)).rejects.toThrow(WORDS);
    await expect(unlockBody({ ...head, extra: 1 }, file.locked, PASSWORD)).rejects.toThrow(WORDS);
  });

  it('refuses parts that are cut short or are not base64 with the same message, never a crash', async () => {
    const file = await locked();
    await expect(unlockBody(file.head, { ...file.locked, iv: '' }, PASSWORD)).rejects.toThrow(WORDS);
    await expect(unlockBody(file.head, { ...file.locked, tag: 'AAAA' }, PASSWORD)).rejects.toThrow(WORDS);
    await expect(unlockBody(file.head, { ...file.locked, salt: '!!' }, PASSWORD)).rejects.toThrow(WORDS);
    await expect(unlockBody(file.head, { ...file.locked, data: '' }, PASSWORD)).rejects.toThrow(WORDS);
  });

  it('still opens a file that was reformatted: other whitespace, line ends and key order', async () => {
    const file = await locked();
    const reformatted = JSON.stringify({ locked: file.locked, head: file.head }, null, 4).replaceAll('\n', '\r\n');
    const read = readSettingsFile(reformatted);
    if (!read.ok || !('locked' in read.file)) throw new Error('the reformatted file does not read');
    expect(await unlockBody(read.head, read.file.locked, PASSWORD)).toEqual(body());
  });

  it('refuses a lock that holds something other than a settings body, as damage', async () => {
    const other = await lockBody(head, { nothing: true } as unknown as SettingsFileBody, PASSWORD);
    if (!('locked' in other)) throw new Error('not locked');
    await expect(unlockBody(other.head, other.locked, PASSWORD)).rejects.toThrow(WORDS);
  });
});
