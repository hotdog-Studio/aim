import { describe, expect, it } from 'vitest';
import { MAX_UPLOAD_FILES, UploadManifestSchema, isUploadVolume, safeRelpath, uploadVolumeId } from './upload.ts';

const BROWSER = '0123456789abcdef0123456789abcdef';
const HASH = 'a'.repeat(32);
const entry = (n: number, patch: Record<string, unknown> = {}) => ({
  n, relpath: `DCIM/100MSDCF/DSC${String(n).padStart(5, '0')}.JPG`, size: 3, mtime: 1_700_000_000_000, xxh128: HASH, ...patch,
});
const manifest = (files: unknown[]) => ({ card: { id: BROWSER, name: 'iPhone · Safari' }, files });

describe('safeRelpath', () => {
  it.each([
    'DCIM/100MSDCF/DSC00001.JPG',
    'IMG_1.HEIC',
    `${'a'.repeat(236)}.jpg`,
    // SW-B-11 (a): the cap counts UTF-8 bytes, as GC path safety says (240): 80 characters of 3 bytes fit.
    '写'.repeat(80),
    '🎞'.repeat(60),
  ])('accepts %s', (relpath) => {
    expect(safeRelpath(relpath)).toBe(relpath);
  });

  it.each([
    ['a leading parent segment', '../x.jpg'],
    ['a parent segment inside', 'a/../b.jpg'],
    ['a current-directory segment', './x.jpg'],
    ['an absolute path', '/etc/x.jpg'],
    ['a drive letter with a backslash', 'C:\\x.jpg'],
    ['a drive letter with a slash', 'C:/x.jpg'],
    ['a backslash', 'a\\b.jpg'],
    ['an empty segment', 'a//b.jpg'],
    ['a trailing slash', 'DCIM/'],
    ['a segment of 241 bytes', `${'a'.repeat(237)}.jpg`],
    ['a segment of 100 three-byte characters (300 bytes, 100 chars: SW-B-11 a)', `${'写'.repeat(100)}.jpg`],
    ['a segment of 61 four-byte characters (244 bytes)', '🎞'.repeat(61)],
    ['81 three-byte characters (243 bytes) in a second segment', `a/${'写'.repeat(81)}`],
    ['a NUL', 'a\u0000.jpg'],
    ['a DEL', 'a\u007f.jpg'],
  ])('refuses %s', (_why, relpath) => {
    expect(safeRelpath(relpath)).toBeUndefined();
  });
});

describe('UploadManifestSchema', () => {
  it('accepts a manifest of up to MAX_UPLOAD_FILES files and trims the card name', () => {
    const files = Array.from({ length: MAX_UPLOAD_FILES }, (_, n) => entry(n));
    const parsed = UploadManifestSchema.parse({ ...manifest(files), card: { id: BROWSER, name: '  Pixel 8 · Chrome ' } });
    expect(parsed.files).toHaveLength(10_000);
    expect(parsed.card.name).toBe('Pixel 8 · Chrome');
  });

  it('refuses 10,001 files', () => {
    const files = Array.from({ length: MAX_UPLOAD_FILES + 1 }, (_, n) => entry(n));
    const result = UploadManifestSchema.safeParse(manifest(files));
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path)).toEqual([['files']]);
  });

  it('refuses a repeated n', () => {
    const result = UploadManifestSchema.safeParse(manifest([entry(0), entry(1), entry(1, { relpath: 'IMG_2.JPG' })]));
    expect(result.success).toBe(false);
    expect(result.error!.issues).toEqual([expect.objectContaining({ path: ['files', 2, 'n'] })]);
  });

  it('refuses an unsafe relpath at its own path', () => {
    const result = UploadManifestSchema.safeParse(manifest([entry(0, { relpath: '../../etc/passwd.jpg' }), entry(1)]));
    expect(result.success).toBe(false);
    expect(result.error!.issues).toEqual([expect.objectContaining({ path: ['files', 0, 'relpath'], message: 'Unsafe path' })]);
  });

  it('refuses a hash that is not 32 lower-case hex digits', () => {
    expect(UploadManifestSchema.safeParse(manifest([entry(0, { xxh128: 'a'.repeat(31) })])).success).toBe(false);
    expect(UploadManifestSchema.safeParse(manifest([entry(0, { xxh128: 'A'.repeat(32) })])).success).toBe(false);
  });

  it('refuses a card id that is not a browser id', () => {
    expect(UploadManifestSchema.safeParse({ ...manifest([entry(0)]), card: { id: 'phone', name: 'Phone' } }).success).toBe(false);
  });
});

describe('upload volumes', () => {
  it('names an upload card by its browser id and recognises it', () => {
    expect(uploadVolumeId(BROWSER)).toBe(`upload-${BROWSER}`);
    expect(isUploadVolume(uploadVolumeId(BROWSER))).toBe(true);
    expect(isUploadVolume('fake-basic')).toBe(false);
  });
});
