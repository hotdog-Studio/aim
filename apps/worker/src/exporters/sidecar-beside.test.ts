import { FolderLayoutSchema } from '@aim/core/layout';
import type { FolderLayout } from '@aim/core/layout';
import { sidecarFolderSegments } from './sidecar-beside.ts';

const layout = (over: Partial<FolderLayout> = {}): FolderLayout => FolderLayoutSchema.parse(over);
const mirror = layout({ preset: 'card_mirror', folder_template: '{import_date} {card}/{card_path}' });
const tree = layout({ folder_template: '{card_path}', raw_subfolder: 'RAW' });

describe('sidecarFolderSegments: where a sidecar goes for a clip whose copy was recorded (R909)', () => {
  it('is the clip’s own folder under a layout that does not keep the card tree, whatever card folder the sidecar came from', () => {
    const dated = layout();
    expect(sidecarFolderSegments(dated, { relpath: 'DCIM/A.CR3', kind: 'photo' }, 'OTHER/A.xmp', ['2026', '2026-10-23'])).toEqual(['2026', '2026-10-23']);
  });

  it('keeps the sidecar’s own card folder under a {card_path} layout', () => {
    const clip = { relpath: 'private/M4ROOT/CLIP/C0001.MP4', kind: 'video' as const };
    const real = ['2026-11-11 card', 'private', 'M4ROOT', 'CLIP'];
    expect(sidecarFolderSegments(mirror, clip, 'private/M4ROOT/SUB/C0001S03.MP4', real)).toEqual(['2026-11-11 card', 'private', 'M4ROOT', 'SUB']);
    expect(sidecarFolderSegments(mirror, clip, 'private/M4ROOT/CLIP/C0001M01.XML', real)).toEqual(real);
  });

  it('works for a clip at the root of the card and for a sidecar deeper than its clip', () => {
    expect(sidecarFolderSegments(mirror, { relpath: 'A.CR3', kind: 'photo' }, 'A.xmp', ['2026-11-11 card'])).toEqual(['2026-11-11 card']);
    expect(sidecarFolderSegments(mirror, { relpath: 'A.CR3', kind: 'photo' }, 'sub/A.xmp', ['2026-11-11 card'])).toEqual(['2026-11-11 card', 'sub']);
    expect(sidecarFolderSegments(mirror, { relpath: 'sub/A.CR3', kind: 'photo' }, 'A.xmp', ['2026-11-11 card', 'sub'])).toEqual(['2026-11-11 card']);
  });

  it('keeps the folders the layout adds after the card folders, such as a RAW subfolder', () => {
    const raw = { relpath: 'DCIM/100/A.CR3', kind: 'photo' as const };
    expect(sidecarFolderSegments(tree, raw, 'DCIM/101/A.xmp', ['DCIM', '100', 'RAW'])).toEqual(['DCIM', '101', 'RAW']);
    expect(sidecarFolderSegments(tree, raw, 'DCIM/100/A.xmp', ['x', 'DCIM', '100', 'RAW'])).toEqual(['x', 'DCIM', '100', 'RAW']);
  });

  it('refuses a copy that is not where the layout puts that clip, rather than guessing', () => {
    expect(() => sidecarFolderSegments(mirror, { relpath: 'private/M4ROOT/CLIP/C0001.MP4', kind: 'video' }, 'private/M4ROOT/SUB/C0001S03.MP4', ['elsewhere'])).toThrow(/not where its copy was recorded/);
    expect(() => sidecarFolderSegments(tree, { relpath: 'DCIM/A.CR3', kind: 'photo' }, 'DCIM2/A.xmp', ['DCIM', 'WRONG'])).toThrow(/cannot be placed/);
  });
});
