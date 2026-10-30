import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureWorkerToken } from './token.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-token-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const tokenFile = () => path.join(dir, 'worker.token');

describe('ensureWorkerToken', () => {
  it('writes a fresh token of 32 random bytes as lowercase hex, then keeps it', async () => {
    const token = await ensureWorkerToken(dir);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(tokenFile(), 'utf8')).toBe(token);
    expect(await ensureWorkerToken(dir)).toBe(token);
  });

  it.skipIf(process.platform === 'win32')('creates the file with mode 0600', async () => {
    await ensureWorkerToken(dir);
    expect((await stat(tokenFile())).mode & 0o777).toBe(0o600);
  });

  // writeFile's mode only applies to a file it creates, so a kept or a replaced blank file is tightened.
  it.skipIf(process.platform === 'win32')('tightens an existing token file to mode 0600', async () => {
    await writeFile(tokenFile(), 'abc123\n', { mode: 0o644 });
    expect(await ensureWorkerToken(dir)).toBe('abc123');
    expect((await stat(tokenFile())).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('tightens a replaced blank token file to mode 0600', async () => {
    await writeFile(tokenFile(), '\n', { mode: 0o644 });
    expect(await ensureWorkerToken(dir)).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(tokenFile())).mode & 0o777).toBe(0o600);
  });

  // A /config on vfat, exFAT or some CIFS mounts cannot hold mode bits, and chmod fails with EPERM.
  it('keeps an existing token and warns once when the filesystem refuses its mode', async () => {
    await writeFile(tokenFile(), 'abc123\n');
    const lines: string[] = [];
    const refuse = async (): Promise<void> => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    };
    expect(await ensureWorkerToken(dir, { chmod: refuse, log: (line) => lines.push(line) })).toBe('abc123');
    expect(lines).toEqual([`Could not set mode 0600 on ${tokenFile()}: EPERM: operation not permitted`]);
  });

  it('reuses an existing token and leaves the file alone', async () => {
    await writeFile(tokenFile(), 'abc123\n');
    expect(await ensureWorkerToken(dir)).toBe('abc123');
    expect(await readFile(tokenFile(), 'utf8')).toBe('abc123\n');
  });

  it('replaces a blank token file', async () => {
    await writeFile(tokenFile(), ' \n');
    const token = await ensureWorkerToken(dir);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(tokenFile(), 'utf8')).toBe(token);
  });

  it('gives two fresh directories different tokens', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'aim-token-'));
    try {
      expect(await ensureWorkerToken(dir)).not.toBe(await ensureWorkerToken(other));
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});
