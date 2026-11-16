import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClaimKeys, DestinationClaims, claimKey, foldCase } from './claims.ts';

// A pass-through spy: the keys must be built from what was resolved once, not from a file system call per claim.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, realpath: vi.fn(actual.realpath) };
});
const { realpath } = await import('node:fs/promises');

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-claims-'));
});

afterEach(async () => {
  vi.mocked(realpath).mockClear();
  await rm(dir, { recursive: true, force: true });
});

/** The keys of `paths` built after their folders were resolved the way an export does it (the root, once). */
async function keysOf(roots: string[], ...paths: string[]): Promise<string[]> {
  const keys = new ClaimKeys();
  for (const root of roots) await keys.resolve(root);
  return paths.map(keys.keyOf);
}

describe('claim keys: one key for every spelling of one destination (R789, R794 2)', () => {
  const NFC = 'éclair.JPG';
  const NFD = 'éclair.JPG';

  it('folds case and Unicode form: a name in NFC and the same name in NFD are one key', () => {
    expect(NFC).not.toBe(NFD);
    expect(claimKey(path.join(dir, NFC))).toBe(claimKey(path.join(dir, NFD)));
    expect(claimKey(path.join(dir, NFC))).toBe(claimKey(path.join(dir, NFD.toLowerCase())));
    expect(foldCase(`remote:${NFD}`)).toBe(foldCase(`remote:${NFC}`));
  });

  it('gives a folder named in NFC and one named in NFD the same key (a destination that treats them as one)', async () => {
    const [a, b] = await keysOf([dir], path.join(dir, 'é', 'a.jpg'), path.join(dir, 'é', 'a.jpg'));
    expect(a).toBe(b);
  });

  it('gives the same key through a symbolic link to the root, for a folder that exists and for one that does not yet', async () => {
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    await mkdir(path.join(real, '2026'), { recursive: true });
    await writeFile(path.join(real, '2026', 'A.JPG'), 'a');
    // A junction on Windows (no privilege needed), a plain symbolic link elsewhere.
    await symlink(real, link, 'junction');
    const through = await keysOf([link], path.join(link, '2026', 'A.JPG'), path.join(link, 'not', 'made', 'yet', 'B.JPG'), path.join(link, '2026', 'NEW.JPG'));
    const direct = await keysOf([real], path.join(real, '2026', 'A.JPG'), path.join(real, 'not', 'made', 'yet', 'B.JPG'), path.join(real, '2026', 'new.jpg'));
    expect(through).toEqual(direct);
  });

  it('builds a key before the folder exists that equals the key built after it exists (a root resolved once)', async () => {
    const root = path.join(dir, 'later', 'root');
    const before = (await keysOf([root], path.join(root, '2026', 'A.JPG')))[0];
    await mkdir(path.join(root, '2026'), { recursive: true });
    await writeFile(path.join(root, '2026', 'A.JPG'), 'a');
    expect((await keysOf([root], path.join(root, '2026', 'A.JPG')))[0]).toBe(before);
  });

  it('reads the file system when a root is resolved and never when a key is built', async () => {
    const keys = new ClaimKeys();
    await keys.resolve(dir);
    const asked = vi.mocked(realpath).mock.calls.length;
    expect(asked).toBeGreaterThan(0);
    for (let n = 0; n < 50; n += 1) keys.keyOf(path.join(dir, `${n}`, 'A.JPG'));
    expect(vi.mocked(realpath).mock.calls.length).toBe(asked);
    // A root resolved once is not asked again.
    await keys.resolve(dir);
    expect(vi.mocked(realpath).mock.calls.length).toBe(asked);
  });

  it('keeps distinct destinations distinct', async () => {
    await mkdir(path.join(dir, 'one'));
    const [a, b, c] = await keysOf([dir], path.join(dir, 'one', 'A.JPG'), path.join(dir, 'two', 'A.JPG'), path.join(dir, 'one', 'B.JPG'));
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('keys a path outside every resolved root by its absolute path', () => {
    const keys = new ClaimKeys();
    expect(keys.keyOf(path.join(dir, 'x', 'A.JPG'))).toBe(claimKey(path.join(dir, 'x', 'A.JPG')));
  });

  it('refuses a second export a path whose spelling differs by form or by a link, so two jobs never pick one destination', async () => {
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    await mkdir(real);
    await symlink(real, link, 'junction');
    const [viaReal, viaLink] = [new ClaimKeys(), new ClaimKeys()];
    await viaReal.resolve(real);
    await viaLink.resolve(link);
    const first = new DestinationClaims(viaReal.keyOf);
    const second = new DestinationClaims(viaLink.keyOf);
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

describe('a name an export took for a clip (final review I2)', () => {
  it('is a clip’s for this export only, while claimShared still lets the job’s sidecars share a name', () => {
    const job = {};
    const claims = new DestinationClaims((p) => p, job);
    const other = new DestinationClaims((p) => p, job);
    try {
      expect(claims.tryClaim('/dst/a.WAV')).toBe(true);
      expect(claims.claimShared('/dst/b.xmp')).toBe(true);
      expect(claims.claimedByClip('/dst/a.WAV')).toBe(true);
      expect(claims.claimedByClip('/dst/b.xmp')).toBe(false);
      expect(claims.claimedByClip('/dst/never.WAV')).toBe(false);
      expect(other.claimedByClip('/dst/a.WAV')).toBe(false);
    } finally {
      claims.release();
      other.release();
    }
    expect(claims.claimedByClip('/dst/a.WAV')).toBe(false);
  });
});
