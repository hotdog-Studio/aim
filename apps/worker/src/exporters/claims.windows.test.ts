import { describe, expect, it } from 'vitest';
import { ClaimKeys, claimKey } from './claims.ts';

// Review focus 1 (Task 184): a destination typed `q:/Photos/` and one typed `Q:\photos` are one destination on Windows, so the
// registry that stops two jobs picking one path gives them one key. Drive Q: is one no machine here has, so nothing resolves
// and the answer is the spelling alone, on a Windows host and a Linux one.
describe('claimKey on Windows', () => {
  it('is one key for q:/Photos/x/ and Q:\\photos\\X', () => {
    expect(claimKey('q:/Photos/x/', 'win32')).toBe('q:\\photos\\x');
    expect(claimKey('Q:\\photos\\X', 'win32')).toBe('q:\\photos\\x');
    expect(claimKey('Q:\\Photos\\\\x', 'win32')).toBe(claimKey('q:/photos/X/', 'win32'));
  });

  it('keeps a share and a drive apart, and reads a share typed with / as the share', () => {
    expect(claimKey('//NAS/Share/a', 'win32')).toBe('\\\\nas\\share\\a');
    expect(claimKey('Q:\\a', 'win32')).not.toBe(claimKey('E:\\a', 'win32'));
  });

  it('on Linux and macOS is the resolved path, lower-cased as ever (R789)', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(claimKey('/Import/A/', platform)).toBe('/import/a');
      expect(claimKey('/import/a', platform)).not.toBe(claimKey('/import/b', platform));
    }
  });
});

describe('ClaimKeys on Windows', () => {
  it('gives one key to a file whichever way its root was typed', async () => {
    const keys = new ClaimKeys('win32');
    await keys.resolve('q:/Photos/');
    await keys.resolve('Q:\\PHOTOS');
    expect(keys.keyOf('Q:\\photos\\2026\\A.jpg')).toBe(keys.keyOf('q:/PHOTOS/2026/a.JPG'));
    expect(keys.keyOf('q:/Photos/a.jpg')).toBe('q:\\photos\\a.jpg');
  });

  // Fix round 1: a root that is a link (a junction) resolves to its target, and that holds for a file typed in another case.
  describe('through a link', () => {
    const enoent = (): Promise<string> => Promise.reject(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));
    /** `q:\Link` is a junction to `Q:\Target`; the real realpath of Windows answers for the folder in any case. */
    const realpath = (p: string): Promise<string> => (p.toLowerCase() === 'q:\\link' ? Promise.resolve('Q:\\Target') : enoent());

    it('on Windows a file under the link in another case or with / has the target-based key', async () => {
      const keys = new ClaimKeys('win32', realpath);
      await keys.resolve('q:/Link');
      expect(keys.keyOf('Q:\\LINK\\2026\\A.jpg')).toBe('q:\\target\\2026\\a.jpg');
      expect(keys.keyOf('q:/link/2026/a.jpg')).toBe(keys.keyOf('Q:\\Target\\2026\\A.JPG'));
    });

    it('resolving the same root in two cases asks the disk once', async () => {
      const asked: string[] = [];
      const keys = new ClaimKeys('win32', (p) => {
        asked.push(p);
        return realpath(p);
      });
      await keys.resolve('q:/Link');
      await keys.resolve('Q:\\LINK');
      expect(asked.filter((p) => p.toLowerCase() === 'q:\\link')).toHaveLength(1);
    });

    it('on Linux the lookup stays exact: /Link is not /link', async () => {
      const keys = new ClaimKeys('linux', (p) => (p === '/Link' ? Promise.resolve('/target') : enoent()));
      await keys.resolve('/Link');
      expect(keys.keyOf('/Link/a.jpg')).toBe('/target/a.jpg');
      expect(keys.keyOf('/link/a.jpg')).toBe('/link/a.jpg');
    });
  });
});
