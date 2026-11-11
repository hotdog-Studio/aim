import type { MediaFile } from '@aim/core/plugins';
import { TransformInstanceSchema } from '@aim/core/settings';
import type { TransformInstance } from '@aim/core/settings';
import { builtinRegistry } from '../plugins/load.ts';
import { estimateOutputBytes, outputFactorOf } from './space.ts';

/** D5, C4-04: what the transforms' derived files are expected to add to the work dir. */

const MB = 1024 * 1024;
const registry = builtinRegistry();

const instance = (type: string, config: Record<string, unknown> = {}, patch: Record<string, unknown> = {}): TransformInstance =>
  TransformInstanceSchema.parse({ id: `${type}-1`, type, name: type, config, ...patch });

const file = (relpath: string, size: number, patch: Partial<MediaFile> = {}): MediaFile => ({
  path: `/card/${relpath}`,
  relpath,
  size,
  mtime: 0,
  kind: /\.(mp4|mov|mts)$/i.test(relpath) ? 'video' : 'photo',
  fileRowId: 1,
  ...patch,
});

describe('outputFactorOf', () => {
  it('never takes a derived file for smaller than its input, except where the type guarantees it', () => {
    expect(outputFactorOf(instance('dng'))).toBe(1);
    expect(outputFactorOf(instance('share'))).toBe(1);
    expect(outputFactorOf(instance('preview-jpeg'))).toBe(1);
    expect(outputFactorOf(instance('timelapse'))).toBe(1);
    expect(outputFactorOf(instance('panorama'))).toBe(1);
    expect(outputFactorOf(instance('heif'))).toBeGreaterThan(1);
    // A drop-in the table does not know.
    expect(outputFactorOf(instance('some-plugin'))).toBe(1);
  });

  it('reads the settings that change what a type writes', () => {
    expect(outputFactorOf(instance('video', { preset: 'proxy' }))).toBeLessThan(1);
    expect(outputFactorOf(instance('video', { preset: 'compatible' }))).toBe(1);
    expect(outputFactorOf(instance('hdr', { format: 'tiff' }))).toBeGreaterThan(outputFactorOf(instance('hdr')));
    expect(outputFactorOf(instance('focus-stack', { format: 'tiff' }))).toBeGreaterThan(outputFactorOf(instance('focus-stack')));
    expect(outputFactorOf(instance('dng', { embed_original: true }))).toBeGreaterThan(outputFactorOf(instance('dng')));
    expect(outputFactorOf(instance('dng', { compression: 'none' }))).toBeGreaterThan(outputFactorOf(instance('dng')));
    expect(outputFactorOf(instance('metadata', { write: 'copy' }))).toBe(1);
    expect(outputFactorOf(instance('metadata'))).toBe(0);
  });
});

describe('estimateOutputBytes', () => {
  it('sums, over the enabled instances, the sizes of the files each applies to times its factor', () => {
    const files = [file('a.mp4', 100 * MB), file('b.mp4', 50 * MB), file('c.jpg', 10 * MB)];
    const compatible = instance('video', { preset: 'compatible' });
    // The video transform takes videos only, whatever its "applies to" says; the share copy is set to photos.
    const share = instance('share', {}, { id: 'share-1', apply_to: { kinds: ['photo'] } });
    expect(estimateOutputBytes([compatible, share], files, registry, new Set())).toBe(150 * MB + 10 * MB);
  });

  it('leaves out a disabled instance and a file the instance does not apply to', () => {
    const files = [file('a.jpg', 10 * MB), file('b.mp4', 80 * MB)];
    const photosOnly = instance('share', {}, { apply_to: { kinds: ['photo'] } });
    const off = instance('share', {}, { id: 'share-2', enabled: false });
    expect(estimateOutputBytes([photosOnly, off], files, registry, new Set())).toBe(10 * MB);
  });

  it('counts the DNG conversion for the RAW files only, and the HEIC conversion for the HEIC files only', () => {
    const files = [file('a.cr3', 30 * MB), file('b.jpg', 10 * MB), file('c.heic', 4 * MB), file('d.dng', 25 * MB)];
    const dng = instance('dng');
    const heif = instance('heif', {}, { id: 'heif-1' });
    expect(estimateOutputBytes([dng], files, registry, new Set())).toBe(30 * MB);
    expect(estimateOutputBytes([heif], files, registry, new Set())).toBe(4 * MB * outputFactorOf(heif));
  });

  it('leaves out the files of a retried merge group, which a grouped type does not merge again, but not those of a single-file type', () => {
    const files = [file('a.jpg', 10 * MB, { fileRowId: 1 }), file('b.jpg', 10 * MB, { fileRowId: 2 })];
    const hdr = instance('hdr');
    const share = instance('share', {}, { id: 'share-1' });
    expect(estimateOutputBytes([hdr], files, registry, new Set([1]))).toBe(10 * MB);
    expect(estimateOutputBytes([share], files, registry, new Set([1]))).toBe(20 * MB);
  });

  it('is 0 with no instance, and with an instance nothing applies to', () => {
    expect(estimateOutputBytes([], [file('a.jpg', MB)], registry, new Set())).toBe(0);
    expect(estimateOutputBytes([instance('dng')], [file('a.jpg', MB)], registry, new Set())).toBe(0);
  });
});
