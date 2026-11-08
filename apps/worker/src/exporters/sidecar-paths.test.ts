import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { collisionSuffix, sidecarName, sidecarSources } from './sidecar-paths.ts';

describe('sidecarName', () => {
  it('gives a sidecar with its clip’s stem the clip’s new stem, so a rename takes it along', () => {
    expect(sidecarName('DCIM/100/DSC.ARW', 'DCIM/100/DSC.xmp', '20261023_DSC.ARW', '')).toBe('20261023_DSC.xmp');
  });

  it('does so for a sidecar in another folder, as P2 keeps its XML in CLIP', () => {
    expect(sidecarName('CONTENTS/VIDEO/0001AB.MXF', 'CONTENTS/CLIP/0001AB.XML', '0001AB.MXF', '')).toBe('0001AB.XML');
  });

  it('matches the stems without regard to case', () => {
    expect(sidecarName('DCIM/100/DSC.ARW', 'DCIM/100/dsc.XMP', 'NEW.ARW', '')).toBe('NEW.XMP');
  });

  it('keeps the name of a sidecar whose stem differs: C0001M01.XML stays C0001M01.XML', () => {
    expect(sidecarName('CLIP/C0001.MP4', 'CLIP/C0001M01.XML', '20261023_C0001.MP4', '')).toBe('C0001M01.XML');
  });

  it('gives that sidecar the suffix its clip received', () => {
    expect(sidecarName('CLIP/C0001.MP4', 'SUB/C0001S03.MP4', 'C0001_2.MP4', '_2')).toBe('C0001S03_2.MP4');
  });

  it('adds nothing to a same-stem sidecar for the suffix: its clip’s stem has it already', () => {
    expect(sidecarName('DCIM/100/DSC.ARW', 'DCIM/100/DSC.xmp', 'DSC_1.ARW', '_1')).toBe('DSC_1.xmp');
  });
});

describe('collisionSuffix', () => {
  it.each([
    ['/r/2026/DSC.ARW', '/r/2026/DSC_1.ARW', '_1'],
    ['/r/2026/DSC.ARW', '/r/2026/DSC_12.ARW', '_12'],
    ['/r/2026/DSC.ARW', '/r/2026/DSC.ARW', ''],
    ['2026/DSC.ARW', '2026/DSC_3.ARW', '_3'],
    ['C:\\r\\DSC.ARW', 'C:\\r\\DSC_1.ARW', '_1'],
    ['/r/NOEXT', '/r/NOEXT_1', '_1'],
  ])('%s → %s is %j', (rendered, final, expected) => {
    expect(collisionSuffix(rendered, final)).toBe(expected);
  });
});

describe('sidecarSources', () => {
  const card = path.resolve('card');
  const clip = (relpath: string, extra: { path?: string; sourcePath?: string } = {}): Parameters<typeof sidecarSources>[0] => ({
    relpath,
    path: path.join(card, ...relpath.split('/')),
    ...extra,
  });

  it('looks beside the clip, under the sidecar’s own name, for a sidecar in its folder', () => {
    expect(sidecarSources(clip('CLIP/C0001.MP4'), 'CLIP/C0001M01.XML')).toEqual([path.join(card, 'CLIP', 'C0001M01.XML')]);
  });

  it('looks in the sidecar’s own folder, found from the clip’s, when it is elsewhere', () => {
    expect(sidecarSources(clip('PRIVATE/M4ROOT/CLIP/C0001.MP4'), 'PRIVATE/M4ROOT/SUB/C0001S03.MP4')).toEqual([
      path.join(card, 'PRIVATE', 'M4ROOT', 'SUB', 'C0001S03.MP4'),
    ]);
  });

  it('looks at the source first, then beside a copy an earlier exporter moved', () => {
    const moved = path.resolve('out', '2026', 'RENAMED.MXF');
    const from = sidecarSources(clip('CONTENTS/VIDEO/0001AB.MXF', { path: moved, sourcePath: path.join(card, 'CONTENTS', 'VIDEO', '0001AB.MXF') }), 'CONTENTS/CLIP/0001AB.XML');
    expect(from).toEqual([path.join(card, 'CONTENTS', 'CLIP', '0001AB.XML'), path.resolve('out', '2026', 'RENAMED.XML')]);
  });

  it('looks beside a moved copy that took _1 only under the suffixed name of a sidecar with a name of its own, never the bare one', () => {
    const moved = path.resolve('out', '2026', 'C0001_1.MP4');
    const source = path.join(card, 'PRIVATE', 'M4ROOT', 'CLIP', 'C0001.MP4');
    const from = sidecarSources(clip('PRIVATE/M4ROOT/CLIP/C0001.MP4', { path: moved, sourcePath: source }), 'PRIVATE/M4ROOT/SUB/C0001S03.MP4');
    expect(from).toEqual([path.join(card, 'PRIVATE', 'M4ROOT', 'SUB', 'C0001S03.MP4'), path.resolve('out', '2026', 'C0001S03_1.MP4')]);
  });

  it('looks beside a moved copy that took no suffix under the bare name', () => {
    const moved = path.resolve('out', '2026', 'C0001.MP4');
    const source = path.join(card, 'PRIVATE', 'M4ROOT', 'CLIP', 'C0001.MP4');
    const from = sidecarSources(clip('PRIVATE/M4ROOT/CLIP/C0001.MP4', { path: moved, sourcePath: source }), 'PRIVATE/M4ROOT/SUB/C0001S03.MP4');
    expect(from[1]).toBe(path.resolve('out', '2026', 'C0001S03.MP4'));
  });

  it('does not read a clip’s own _001 for a collision suffix: an unmoved clip’s sidecar keeps its bare name (482)', () => {
    expect(sidecarSources(clip('PRIVATE/M4ROOT/CLIP/C0001_001.MP4'), 'PRIVATE/M4ROOT/CLIP/C0001M01.XML')).toEqual([
      path.join(card, 'PRIVATE', 'M4ROOT', 'CLIP', 'C0001M01.XML'),
    ]);
  });

  it('knows a moved copy that kept the clip’s own _001 took no suffix, and one that added _1 took _1 (482)', () => {
    const source = path.join(card, 'PRIVATE', 'M4ROOT', 'CLIP', 'C0001_001.MP4');
    const relpath = 'PRIVATE/M4ROOT/CLIP/C0001_001.MP4';
    const proxy = 'PRIVATE/M4ROOT/SUB/C0001S03.MP4';
    const plain = sidecarSources(clip(relpath, { path: path.resolve('out', 'C0001_001.MP4'), sourcePath: source }), proxy);
    const collided = sidecarSources(clip(relpath, { path: path.resolve('out', 'C0001_001_1.MP4'), sourcePath: source }), proxy);
    expect([plain[1], collided[1]]).toEqual([path.resolve('out', 'C0001S03.MP4'), path.resolve('out', 'C0001S03_1.MP4')]);
  });

  it('reads text a filename template appended to the clip’s name (C0001_cam1) as no collision suffix (R551)', () => {
    const source = path.join(card, 'PRIVATE', 'M4ROOT', 'CLIP', 'C0001.MP4');
    const proxy = 'PRIVATE/M4ROOT/SUB/C0001S03.MP4';
    const plain = sidecarSources(clip('PRIVATE/M4ROOT/CLIP/C0001.MP4', { path: path.resolve('out', 'C0001_cam1.MP4'), sourcePath: source }), proxy);
    const collided = sidecarSources(clip('PRIVATE/M4ROOT/CLIP/C0001.MP4', { path: path.resolve('out', 'C0001_cam1_2.MP4'), sourcePath: source }), proxy);
    expect([plain[1], collided[1]]).toEqual([path.resolve('out', 'C0001S03.MP4'), path.resolve('out', 'C0001S03_2.MP4')]);
  });

  it('takes the suffix the caller knows over any reading of the names (482)', () => {
    const source = path.join(card, 'CLIP', 'C0001.MP4');
    const from = sidecarSources({ ...clip('CLIP/C0001.MP4', { path: path.resolve('out', 'RENAMED.MP4'), sourcePath: source }), suffix: '_7' }, 'SUB/C0001S03.MP4');
    expect(from[1]).toBe(path.resolve('out', 'C0001S03_7.MP4'));
  });

  it('looks beside a renamed copy under its stem for a same-folder, same-stem sidecar (R17)', () => {
    const moved = path.resolve('prev', 'RENAMED_1.ARW');
    expect(sidecarSources(clip('DCIM/100/DSC.ARW', { path: moved }), 'DCIM/100/DSC.xmp')[0]).toBe(path.resolve('prev', 'RENAMED_1.xmp'));
  });
});
