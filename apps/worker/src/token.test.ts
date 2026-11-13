import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realRun } from './sys.ts';
import { ensureWorkerToken } from './token.ts';
import { icaclsPath, prepareConfigDir } from './config-dir.ts';
import { ACLS_ON_TEMP, grantEveryoneRead, ownSid, restoreAllDenies, strangersOn, trusteesOn } from '../test/helpers/win-acl.ts';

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

  it.skipIf(process.platform === 'win32')('creates the file with mode 0600 (POSIX only: Windows has no mode bits; its twin is the access list below)', async () => {
    await ensureWorkerToken(dir);
    expect((await stat(tokenFile())).mode & 0o777).toBe(0o600);
  });

  // writeFile's mode only applies to a file it creates, so a kept or a replaced blank file is tightened.
  it.skipIf(process.platform === 'win32')('tightens an existing token file to mode 0600 (POSIX only: mode bits)', async () => {
    await writeFile(tokenFile(), 'abc123\n', { mode: 0o644 });
    expect(await ensureWorkerToken(dir)).toBe('abc123');
    expect((await stat(tokenFile())).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('tightens a replaced blank token file to mode 0600 (POSIX only: mode bits)', async () => {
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

// What stands in for mode 0600 on Windows: the token sits in the config folder AIM made private (its parent's entries removed, the account,
// SYSTEM and Administrators only), and the file inherits that list. Real icacls, read back as an SDDL, so in any language of Windows.
// The temp folder already lists only those three, so the folder is made in a parent that hands Everyone read to what is made in it (an
// inheritable grant, inside this test's own temp folder): without the product's own step (the parent's entries removed) the config folder
// and its token would list Everyone, and these cases fail.
describe.skipIf(process.platform !== 'win32' || !ACLS_ON_TEMP)('the token file on Windows (Windows only: real icacls; the twin of the mode 0600 cases; skipped where the temp folder keeps no access lists)', () => {
  afterEach(restoreAllDenies);

  /** A config folder AIM makes private, as the worker's start does, in a parent that would give Everyone read on it. */
  async function privateFolder(): Promise<string> {
    const parent = path.join(dir, 'parent');
    await mkdir(parent);
    await grantEveryoneRead(parent);
    // The setup bites: a folder made in the parent without the product's step lists Everyone.
    const plain = path.join(parent, 'plain');
    await mkdir(plain);
    expect(await strangersOn(plain)).toEqual(['Everyone']);
    const folder = path.join(parent, 'config');
    const reports: string[] = [];
    await prepareConfigDir(folder, 'win32', { run: realRun, log: () => {}, report: (m) => reports.push(m), env: { ...process.env, AIM_ALLOWED_ROOTS: dir } });
    expect(reports).toEqual([]);
    return folder;
  }

  /** The file's list names the account and nobody outside SYSTEM and Administrators. */
  async function expectPrivate(target: string): Promise<void> {
    const trustees = (await trusteesOn(target)).map((t) => t.toUpperCase());
    expect(trustees).toContain((await ownSid()).toUpperCase());
    expect(await strangersOn(target)).toEqual([]);
  }

  it('is listed for no other principal when it is new, and the check sees a principal that is added', async () => {
    const folder = await privateFolder();
    const token = await ensureWorkerToken(folder);
    const file = path.join(folder, 'worker.token');
    expect(await readFile(file, 'utf8')).toBe(token);
    await expectPrivate(folder);
    await expectPrivate(file);
    // The check is not vacuous: Everyone on the file is named.
    await realRun(icaclsPath(process.env), [file, '/grant', '*S-1-1-0:R']);
    expect(await strangersOn(file)).toEqual(['Everyone']);
  }, 20_000);

  it('stays listed for no other principal when a token is kept and when a blank one is replaced', async () => {
    const folder = await privateFolder();
    const file = path.join(folder, 'worker.token');
    await writeFile(file, 'abc123\n');
    expect(await ensureWorkerToken(folder)).toBe('abc123');
    await expectPrivate(file);
    await writeFile(file, '\n');
    expect(await ensureWorkerToken(folder)).toMatch(/^[0-9a-f]{64}$/);
    await expectPrivate(file);
  }, 20_000);
});
