import { createPrivateKey } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeHostKey } from './rclone.ts';

describe('writeHostKey', () => {
  it('writes an ed25519 PKCS8 key that rclone serve sftp reads, a new one each time', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-hostkey-'));
    try {
      const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')];
      await Promise.all([writeHostKey(a), writeHostKey(b)]);
      const pem = await readFile(a, 'utf8');
      expect(pem.startsWith('-----BEGIN PRIVATE KEY-----')).toBe(true);
      expect(createPrivateKey(pem).asymmetricKeyType).toBe('ed25519');
      expect(await readFile(b, 'utf8')).not.toBe(pem);
      if (process.platform !== 'win32') expect((await stat(a)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
