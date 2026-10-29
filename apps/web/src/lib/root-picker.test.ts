import { describe, expect, it } from 'vitest';
import { dirsUrl, parentOf } from './root-picker.ts';

describe('dirsUrl', () => {
  it('asks for the allowed roots without a path, else for the folders under it', () => {
    expect(dirsUrl('')).toBe('/api/fs/dirs');
    expect(dirsUrl('/import')).toBe('/api/fs/dirs?path=%2Fimport');
    expect(dirsUrl('/import/Card A & B?')).toBe('/api/fs/dirs?path=%2Fimport%2FCard%20A%20%26%20B%3F');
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
});
