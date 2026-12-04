import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Platform } from '@aim/core/platform';
import { browseStart, dirsUrl, hasScheme, notesMountpoint, parentOf } from './root-picker.ts';
import type { DirListing } from './root-picker.ts';

describe('dirsUrl', () => {
  it('asks for the allowed roots without a path, else for the folders under it', () => {
    expect(dirsUrl('')).toBe('/api/fs/dirs');
    expect(dirsUrl('/import')).toBe('/api/fs/dirs?path=%2Fimport');
    expect(dirsUrl('/import/Card A & B?')).toBe('/api/fs/dirs?path=%2Fimport%2FCard%20A%20%26%20B%3F');
  });
});

describe('hasScheme and browseStart', () => {
  it('see a scheme in what a restic repository takes, and in nothing a folder is written as', () => {
    for (const url of ['rest:https://host:8000/repo', 's3:s3.amazonaws.com/bucket', 'b2:bucket:path', 'rclone:remote:path', 'REST:x', 'https://host/']) {
      expect(hasScheme(url), url).toBe(true);
      expect(browseStart(url), url).toBe('');
    }
    for (const folder of ['', '/import', '/mnt/backup repo', String.raw`C:\Photos`, 'C:/Photos', String.raw`\\host\share`, 'photos', 'C:']) {
      expect(hasScheme(folder), folder).toBe(false);
      expect(browseStart(folder), folder).toBe(folder);
    }
  });

  it('sees a scheme after leading white space', () => {
    expect(hasScheme(' rest:https://host:8000/repo')).toBe(true);
    expect(browseStart('\t s3:bucket')).toBe('');
    expect(hasScheme(' /import')).toBe(false);
  });
});

describe('parentOf', () => {
  const roots = ['/import', '/backup/'];

  it('is the folder above, up to an allowed root', () => {
    expect(parentOf('/import/2026/10', roots)).toBe('/import/2026');
    expect(parentOf('/import/2026', roots)).toBe('/import');
    expect(parentOf('/import/2026/', roots)).toBe('/import');
    expect(parentOf('/backup/x', roots)).toBe('/backup');
  });

  it('is undefined at an allowed root, however it is written, and for the roots listing', () => {
    expect(parentOf('/import', roots)).toBeUndefined();
    expect(parentOf('/import/', roots)).toBeUndefined();
    expect(parentOf('/backup', roots)).toBeUndefined();
    expect(parentOf('', roots)).toBeUndefined();
  });

  it('stops at the top of the filesystem', () => {
    expect(parentOf('/x', [])).toBe('/');
    expect(parentOf('/', [])).toBeUndefined();
    expect(parentOf('relative', [])).toBeUndefined();
  });

  it('walks Windows paths too (a worker on a Windows host)', () => {
    expect(parentOf('C:\\photos\\2026', ['C:\\photos'])).toBe('C:\\photos');
    expect(parentOf('C:\\photos', ['C:\\photos\\'])).toBeUndefined();
    // The worker answers resolved paths (backslashes) while the roots keep their configured spelling.
    expect(parentOf('C:\\photos', ['C:/photos'])).toBeUndefined();
    expect(parentOf('C:\\photos\\2026', ['C:/photos'])).toBe('C:\\photos');
    expect(parentOf('C:\\x', [])).toBe('C:\\');
    expect(parentOf('C:\\', [])).toBeUndefined();
  });

  // Review focus 1 (Task 184): the browser does not know the worker's system, so a drive-letter or UNC path is compared without case.
  it('is undefined at a Windows root typed in another case, with forward slashes or a trailing separator', () => {
    expect(parentOf('D:\\Photos', ['d:/Photos/'])).toBeUndefined();
    expect(parentOf('d:/Photos/', ['D:\\Photos'])).toBeUndefined();
    expect(parentOf('D:\\PHOTOS', ['d:\\photos'])).toBeUndefined();
    expect(parentOf('\\\\NAS\\Share\\Photos', ['//nas/share/photos/'])).toBeUndefined();
  });

  it('is the folder above for a Windows folder below a root typed in another case', () => {
    expect(parentOf('D:\\PHOTOS\\2026', ['d:/photos/'])).toBe('D:\\PHOTOS');
    expect(parentOf('\\\\NAS\\Share\\Photos\\2026', ['//nas/share/photos'])).toBe('\\\\NAS\\Share\\Photos');
  });

  it('stops at a share root: nothing above it can be listed', () => {
    expect(parentOf('\\\\nas\\share', [])).toBeUndefined();
    expect(parentOf('\\\\nas\\share\\', [])).toBeUndefined();
    expect(parentOf('//nas/share/x', [])).toBe('//nas/share');
  });

  it('keeps POSIX paths case-sensitive: /Import is not the root /import', () => {
    expect(parentOf('/Import', ['/import'])).toBe('/');
    expect(parentOf('/Import/a', ['/import'])).toBe('/Import');
  });
});

describe('the picker listing', () => {
  it('names the worker platform with the same values as @aim/core/platform', () => {
    expectTypeOf<DirListing['platform']>().toEqualTypeOf<Platform>();
    expect(['linux', 'win32', 'darwin'] satisfies DirListing['platform'][]).toHaveLength(3);
  });

  it('notes "not a mountpoint" for a Linux worker only', () => {
    expect(notesMountpoint({ platform: 'linux' })).toBe(true);
    expect(notesMountpoint({ platform: 'win32' })).toBe(false);
    expect(notesMountpoint({ platform: 'darwin' })).toBe(false);
  });
});
