import { describe, expect, it } from 'vitest';
import { dedupeRoots, isWithinRoot, pathFor, rootKey, sameRoot } from './root-compare.ts';

describe('rootKey', () => {
  it('on Windows folds case, treats / and \\ alike, drops a trailing separator and collapses repeats', () => {
    expect(rootKey('d:/Photos/', 'win32')).toBe('d:\\photos');
    expect(rootKey('D:\\Photos', 'win32')).toBe('d:\\photos');
    expect(rootKey('D:\\\\Photos\\\\Raw\\', 'win32')).toBe('d:\\photos\\raw');
    expect(rootKey('D:\\Photos\\..\\Other', 'win32')).toBe('d:\\other');
  });

  it('keeps a drive root and a share root as roots', () => {
    expect(rootKey('d:/', 'win32')).toBe('d:\\');
    expect(rootKey('//NAS/Share/', 'win32')).toBe('\\\\nas\\share\\');
    expect(rootKey('\\\\nas\\share', 'win32')).toBe('\\\\nas\\share\\');
    expect(rootKey('\\\\NAS\\Share\\Photos\\', 'win32')).toBe('\\\\nas\\share\\photos');
  });

  it('on Linux and macOS is the path itself, byte for byte', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(rootKey('/Import/Photos/', platform)).toBe('/Import/Photos/');
      expect(rootKey('d:/Photos', platform)).toBe('d:/Photos');
    }
  });
});

describe('sameRoot', () => {
  it('is true for the same Windows folder however it is typed', () => {
    expect(sameRoot('d:/Photos/', 'D:\\Photos', 'win32')).toBe(true);
    expect(sameRoot('\\\\NAS\\share\\x', '//nas/SHARE/x/', 'win32')).toBe(true);
    expect(sameRoot('D:\\Photos', 'D:\\Photos2', 'win32')).toBe(false);
    expect(sameRoot('D:\\Photos', 'E:\\Photos', 'win32')).toBe(false);
  });

  it('is exact on Linux and macOS: case and a trailing separator count', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(sameRoot('/import', '/import', platform)).toBe(true);
      expect(sameRoot('/import', '/Import', platform)).toBe(false);
      expect(sameRoot('/import', '/import/', platform)).toBe(false);
    }
  });
});

describe('isWithinRoot', () => {
  it('on Windows passes a root itself and a folder below it, in any case and with either separator', () => {
    expect(isWithinRoot('D:\\Photos', 'd:/Photos/', 'win32')).toBe(true);
    expect(isWithinRoot('d:/photos/2026/raw', 'D:\\Photos', 'win32')).toBe(true);
    expect(isWithinRoot('D:\\PHOTOS\\x', 'D:\\Photos\\', 'win32')).toBe(true);
    expect(isWithinRoot('\\\\nas\\share\\a\\b', '//NAS/Share/a', 'win32')).toBe(true);
  });

  it('on Windows refuses a sibling that shares a prefix, another drive and a parent', () => {
    expect(isWithinRoot('D:\\Photos2', 'D:\\Photos', 'win32')).toBe(false);
    expect(isWithinRoot('E:\\Photos\\x', 'D:\\Photos', 'win32')).toBe(false);
    expect(isWithinRoot('D:\\', 'D:\\Photos', 'win32')).toBe(false);
    expect(isWithinRoot('D:\\Photos\\..\\Other', 'D:\\Photos', 'win32')).toBe(false);
  });

  it('on Windows reads a drive root as holding everything on the drive', () => {
    expect(isWithinRoot('D:\\x\\y', 'D:\\', 'win32')).toBe(true);
    expect(isWithinRoot('d:\\', 'D:/', 'win32')).toBe(true);
    expect(isWithinRoot('E:\\x', 'D:\\', 'win32')).toBe(false);
  });

  it('on Linux and macOS is the exact test it always was', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(isWithinRoot('/import', '/import', platform)).toBe(true);
      expect(isWithinRoot('/import/a', '/import', platform)).toBe(true);
      expect(isWithinRoot('/import/a', '/import/', platform)).toBe(true);
      expect(isWithinRoot('/import-b', '/import', platform)).toBe(false);
      expect(isWithinRoot('/Import/a', '/import', platform)).toBe(false);
      expect(isWithinRoot('/anything', '/', platform)).toBe(true);
    }
  });
});

describe('dedupeRoots', () => {
  it('keeps the first spelling of each Windows root', () => {
    expect(dedupeRoots(['D:\\Photos', 'd:/photos/', 'E:\\x', 'e:\\X'], 'win32')).toEqual(['D:\\Photos', 'E:\\x']);
  });

  it('keeps Linux roots that differ in case or in a trailing slash', () => {
    expect(dedupeRoots(['/a', '/A', '/a/', '/a'], 'linux')).toEqual(['/a', '/A', '/a/']);
  });
});

describe('pathFor', () => {
  it('is the path module of the platform whatever the host', () => {
    expect(pathFor('win32').sep).toBe('\\');
    expect(pathFor('linux').sep).toBe('/');
    expect(pathFor('darwin').sep).toBe('/');
  });
});
