import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DestinationClaims, claimKey, foldCase } from './claims.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-claims-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('claimKey: one key for every spelling of one destination (R789, R794 2)', () => {
  const NFC = '\u00e9clair.JPG';
  const NFD = 'e\u0301clair.JPG';

  it('folds case and Unicode form: a name in NFC and the same name in NFD are one key', () => {
    expect(NFC).not.toBe(NFD);
    expect(claimKey(path.join(dir, NFC))).toBe(claimKey(path.join(dir, NFD)));
    expect(claimKey(path.join(dir, NFC))).toBe(claimKey(path.join(dir, NFD.toLowerCase())));
    expect(foldCase(`remote:${NFD}`)).toBe(foldCase(`remote:${NFC}`));
  });

  it('gives a folder named in NFC and one named in NFD the same key (a destination that treats them as one)', () => {
    expect(claimKey(path.join(dir, `\u00e9`, 'a.jpg'))).toBe(claimKey(path.join(dir, 'e\u0301', 'a.jpg')));
  });

  it('gives the same key through a symbolic link to the root, for a folder that exists and for one that does not yet', async () => {
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    await mkdir(path.join(real, '2026'), { recursive: true });
    await writeFile(path.join(real, '2026', 'A.JPG'), 'a');
    // A junction on Windows (no privilege needed), a plain symbolic link elsewhere.
    await symlink(real, link, 'junction');
    expect(claimKey(path.join(link, '2026', 'A.JPG'))).toBe(claimKey(path.join(real, '2026', 'A.JPG')));
    expect(claimKey(path.join(link, 'not', 'made', 'yet', 'B.JPG'))).toBe(claimKey(path.join(real, 'not', 'made', 'yet', 'B.JPG')));
    expect(claimKey(path.join(link, '2026', 'NEW.JPG'))).toBe(claimKey(path.join(real, '2026', 'new.jpg')));
  });

  it('keeps distinct destinations distinct', async () => {
    await mkdir(path.join(dir, 'one'));
    expect(claimKey(path.join(dir, 'one', 'A.JPG'))).not.toBe(claimKey(path.join(dir, 'two', 'A.JPG')));
    expect(claimKey(path.join(dir, 'one', 'A.JPG'))).not.toBe(claimKey(path.join(dir, 'one', 'B.JPG')));
  });

  it('refuses a second export a path whose spelling differs by form or by a link, so two jobs never pick one destination', async () => {
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    await mkdir(real);
    await symlink(real, link, 'junction');
    const first = new DestinationClaims(claimKey);
    const second = new DestinationClaims(claimKey);
    try {
      expect(first.tryClaim(path.join(real, NFC))).toBe(true);
      expect(second.tryClaim(path.join(link, NFD))).toBe(false);
      expect(second.isClaimed(path.join(link, NFD))).toBe(true);
    } finally {
      first.release();
      second.release();
    }
  });
});
