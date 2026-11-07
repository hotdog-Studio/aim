import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { DEFAULT_EXTENSIONS, parseExtensions } from '@aim/core/settings';
import { describe, expect, it } from 'vitest';
import { fixtureCard } from '../../../test/helpers/cards.ts';
import { PAIRING_TABLE, isEssentialSidecar, pairedExtensions } from './scan-pairing.ts';
import { dedupeKey, scanVolume } from './scan.ts';
import type { ImportedEntry, ScannedFile } from './scan.ts';
import { DirSession } from './sources/dir-session.ts';

const f = (relpath: string): SourceFile => ({ relpath, size: 10, mtime: 100 });

function stub(files: SourceFile[]): SourceSession {
  return {
    volumeId: 'vol',
    hasCameraFolders: () => Promise.resolve(true),
    list: async function* () {
      for (const file of files) yield file;
    },
    materialize: () => Promise.reject(new Error('unused')),
    close: () => Promise.resolve(),
  } as unknown as SourceSession;
}

const defaults = {
  requireDcim: true,
  extensions: parseExtensions(DEFAULT_EXTENSIONS),
  sidecars: true,
  imported: new Map<string, ImportedEntry>(),
  instances: ['nas'],
};

const scanCard = (card: string, opts = defaults): Promise<ScannedFile[]> =>
  scanVolume(new DirSession(card, fixtureCard(card), () => Promise.resolve()), opts);

const scanStub = (relpaths: string[], opts = defaults): Promise<ScannedFile[]> => scanVolume(stub(relpaths.map(f)), opts);

const byPath = (files: ScannedFile[], relpath: string): ScannedFile => {
  const found = files.find((x) => x.relpath === relpath);
  if (found === undefined) throw new Error(`${relpath} is not in the scan`);
  return found;
};

/** One layout of the pairing table: a clip on its fixture card, and what travels with it. */
interface Layout {
  device: string;
  card: string;
  media: string;
  /** In code-unit order, as `ScannedFile.sidecars` lists them. */
  sidecars: string[];
  proxy?: string;
}

const LAYOUTS: Layout[] = [
  { device: 'Any', card: 'pair-sidecar', media: 'DCIM/100MSDCF/DSC.ARW', sidecars: ['DCIM/100MSDCF/DSC.xmp'] },
  {
    device: 'Sony XAVC S',
    card: 'sony-xavc',
    media: 'PRIVATE/M4ROOT/CLIP/C0001.MP4',
    sidecars: ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'],
    proxy: 'PRIVATE/M4ROOT/SUB/C0001S03.MP4',
  },
  {
    device: 'Sony XDCAM',
    card: 'xdroot',
    media: 'XDROOT/Clip/C0001.MXF',
    sidecars: ['XDROOT/Clip/C0001M01.XML', 'XDROOT/Sub/C0001S01.MP4'],
    proxy: 'XDROOT/Sub/C0001S01.MP4',
  },
  {
    device: 'Canon Cinema EOS',
    card: 'canon-cinema',
    media: 'CONTENTS/CLIPS001/A001C001_261023AB_CANON/A001C001_261023AB_CANON.MXF',
    sidecars: ['CONTENTS/CLIPS001/A001C001_261023AB_CANON/A001C001_261023AB_CANON.XML'],
  },
  {
    device: 'Panasonic P2',
    card: 'p2',
    media: 'CONTENTS/VIDEO/0001AB.MXF',
    sidecars: [
      'CONTENTS/AUDIO/0001AB00.MXF',
      'CONTENTS/AUDIO/0001AB01.MXF',
      'CONTENTS/CLIP/0001AB.XML',
      'CONTENTS/ICON/0001AB.BMP',
      'CONTENTS/PROXY/0001AB.MP4',
    ],
    proxy: 'CONTENTS/PROXY/0001AB.MP4',
  },
  {
    device: 'GoPro',
    card: 'action-cams',
    media: 'DCIM/100GOPRO/GX010001.MP4',
    sidecars: ['DCIM/100GOPRO/GL010001.LRV', 'DCIM/100GOPRO/GX010001.THM'],
    proxy: 'DCIM/100GOPRO/GL010001.LRV',
  },
  {
    device: 'DJI',
    card: 'action-cams',
    media: 'DCIM/100MEDIA/DJI_0001.MP4',
    sidecars: ['DCIM/100MEDIA/DJI_0001.LRF', 'DCIM/100MEDIA/DJI_0001.SRT'],
    proxy: 'DCIM/100MEDIA/DJI_0001.LRF',
  },
  {
    device: 'Blackmagic',
    card: 'braw',
    media: 'Pocket4K_2026-10-23_1042_C0001.braw',
    sidecars: ['Pocket4K_2026-10-23_1042_C0001.sidecar'],
  },
  { device: 'iPhone', card: 'action-cams', media: 'DCIM/100APPLE/IMG_0001.HEIC', sidecars: ['DCIM/100APPLE/IMG_0001.AAE'] },
  {
    device: 'RED',
    card: 'red',
    media: 'A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/A001_C001_0101XX_001.R3D',
    sidecars: ['A001_C001_0101XX.RDM/A001_C001_0101XX.RDC/A001_C001_0101XX.RMD'],
  },
];

const ids = LAYOUTS.map((l): [string] => [l.device]);
const layoutOf = (device: string): Layout => {
  const found = LAYOUTS.find((l) => l.device === device);
  if (found === undefined) throw new Error(`no layout for ${device}`);
  return found;
};

describe('the pairing table', () => {
  it('has a layout test for every row, and a row for every layout test', () => {
    expect(PAIRING_TABLE.map((row) => row.device)).toEqual(LAYOUTS.map((l) => l.device));
  });

  it('starts with the generic row: xmp and wav beside a clip with its stem', () => {
    expect(PAIRING_TABLE[0]?.rules.map((r) => [r.role, r.alsoMedia])).toEqual([
      ['sidecar', false],
      ['sidecar', true],
    ]);
  });

  it('knows the extensions a file may pair by', () => {
    expect(pairedExtensions.has('xml')).toBe(true);
    expect(pairedExtensions.has('jpg')).toBe(false);
  });
});

describe('a pending clip lists its sidecars and its camera proxy, over the fixture cards', () => {
  it.each(ids)('%s', async (device) => {
    const layout = layoutOf(device);
    const out = await scanCard(layout.card);
    const clip = byPath(out, layout.media);
    expect({ sidecars: clip.sidecars, proxy: clip.cameraProxy }).toEqual({ sidecars: layout.sidecars, proxy: layout.proxy });
  });
});

describe('a sidecar is not a file of its own, over the fixture cards', () => {
  it.each(ids)('%s', async (device) => {
    const layout = layoutOf(device);
    const out = await scanCard(layout.card);
    expect(layout.sidecars.map((s) => byPath(out, s).classification)).toEqual(
      layout.sidecars.map(() => ({ status: 'ignored', reason: 'sidecar' })),
    );
  });
});

describe('an already-imported clip', () => {
  const importedClip = (media: string): Map<string, ImportedEntry> =>
    new Map([[dedupeKey('vol', media, 10, 100), { jobId: 3, exporters: 'all' as const }]]);

  it.each(ids)('%s: its sidecars stay ignored as sidecars and travel with nothing', async (device) => {
    const layout = layoutOf(device);
    const out = await scanStub([layout.media, ...layout.sidecars], { ...defaults, imported: importedClip(layout.media) });
    expect({
      clip: byPath(out, layout.media).classification.status,
      sidecars: byPath(out, layout.media).sidecars,
      rest: layout.sidecars.map((s) => byPath(out, s).classification),
    }).toEqual({
      clip: 'skipped',
      sidecars: [],
      rest: layout.sidecars.map(() => ({ status: 'ignored', reason: 'sidecar' })),
    });
  });
});

describe('with the sidecars option off', () => {
  it('still keeps an importable proxy out of the media, lists nothing on the clip, and leaves the essential audio channels media (R517)', async () => {
    const layout = layoutOf('Panasonic P2');
    const out = await scanStub([layout.media, ...layout.sidecars], { ...defaults, sidecars: false });
    expect({
      clip: byPath(out, layout.media).sidecars,
      proxy: byPath(out, layout.media).cameraProxy,
      proxyRow: byPath(out, 'CONTENTS/PROXY/0001AB.MP4').classification,
      audio: byPath(out, 'CONTENTS/AUDIO/0001AB00.MXF').classification.status,
      xml: byPath(out, 'CONTENTS/CLIP/0001AB.XML').classification,
    }).toEqual({
      clip: [],
      proxy: undefined,
      proxyRow: { status: 'ignored', reason: 'sidecar' },
      audio: 'pending',
      xml: { status: 'ignored', reason: 'file_type' },
    });
  });

  it('marks the P2 audio channels essential, and no other row’s file', () => {
    expect(
      ['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/CLIP/0001AB.XML', 'CONTENTS/PROXY/0001AB.MP4', 'DCIM/1/A.wav', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4'].map(isEssentialSidecar),
    ).toEqual([true, false, false, false, false]);
  });
});

describe('a camera proxy', () => {
  it('is only a sidecar when its clip is there: Sony SUB/C0002S03.MP4 alone is a video of its own', async () => {
    const out = await scanStub(['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'PRIVATE/M4ROOT/SUB/C0002S03.MP4']);
    expect(byPath(out, 'PRIVATE/M4ROOT/SUB/C0002S03.MP4').classification).toEqual({ status: 'pending' });
  });

  it('matches the S0n suffix of any model: C0001S01 and C0001S12 both pair', async () => {
    const out = await scanStub(['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'PRIVATE/M4ROOT/SUB/C0001S01.MP4', 'PRIVATE/M4ROOT/SUB/C0001S12.MP4']);
    expect(byPath(out, 'PRIVATE/M4ROOT/CLIP/C0001.MP4').sidecars).toEqual([
      'PRIVATE/M4ROOT/SUB/C0001S01.MP4',
      'PRIVATE/M4ROOT/SUB/C0001S12.MP4',
    ]);
  });

  it('is the first proxy found when a clip has two', async () => {
    const out = await scanStub(['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'PRIVATE/M4ROOT/SUB/C0001S12.MP4', 'PRIVATE/M4ROOT/SUB/C0001S01.MP4']);
    expect(byPath(out, 'PRIVATE/M4ROOT/CLIP/C0001.MP4').cameraProxy).toBe('PRIVATE/M4ROOT/SUB/C0001S01.MP4');
  });

  it('pairs a GoPro HEVC clip: GL010001.LRV belongs to GH010001.MP4', async () => {
    const out = await scanStub(['DCIM/100GOPRO/GH010001.MP4', 'DCIM/100GOPRO/GL010001.LRV']);
    expect(byPath(out, 'DCIM/100GOPRO/GH010001.MP4').cameraProxy).toBe('DCIM/100GOPRO/GL010001.LRV');
  });

  it('pairs an older GoPro by stem: GOPR0005.LRV and .THM', async () => {
    const out = await scanStub(['DCIM/100GOPRO/GOPR0005.MP4', 'DCIM/100GOPRO/GOPR0005.LRV', 'DCIM/100GOPRO/GOPR0005.THM']);
    expect(byPath(out, 'DCIM/100GOPRO/GOPR0005.MP4')).toMatchObject({
      sidecars: ['DCIM/100GOPRO/GOPR0005.LRV', 'DCIM/100GOPRO/GOPR0005.THM'],
      cameraProxy: 'DCIM/100GOPRO/GOPR0005.LRV',
    });
  });

  it('is not marked on a clip whose sidecars are only metadata', async () => {
    const out = await scanStub(['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'PRIVATE/M4ROOT/CLIP/C0001M01.XML']);
    expect(byPath(out, 'PRIVATE/M4ROOT/CLIP/C0001.MP4').cameraProxy).toBeUndefined();
  });
});

describe('matching', () => {
  it('is case-insensitive on every segment: a FAT card shows what the camera wrote', async () => {
    const out = await scanStub(['contents/video/0001ab.mxf', 'CONTENTS/Clip/0001AB.xml', 'Contents/Proxy/0001Ab.Mp4']);
    expect(byPath(out, 'contents/video/0001ab.mxf').sidecars).toEqual(['CONTENTS/Clip/0001AB.xml', 'Contents/Proxy/0001Ab.Mp4']);
  });

  it('does not pair across clips: C0002M01.XML is no sidecar of C0001', async () => {
    const out = await scanStub(['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'PRIVATE/M4ROOT/CLIP/C0002M01.XML']);
    expect(byPath(out, 'PRIVATE/M4ROOT/CLIP/C0002M01.XML').classification).toEqual({ status: 'ignored', reason: 'file_type' });
  });

  it('pairs P2 channels by their clip, not by their own stem: 0001AB00 is no clip', async () => {
    const out = await scanStub(['CONTENTS/VIDEO/0001AB.MXF', 'CONTENTS/VIDEO/0002CD.MXF', 'CONTENTS/AUDIO/0002CD00.MXF']);
    expect(byPath(out, 'CONTENTS/VIDEO/0002CD.MXF').sidecars).toEqual(['CONTENTS/AUDIO/0002CD00.MXF']);
  });

  it('leaves a P2 audio channel with no clip a media file of its own', async () => {
    const out = await scanStub(['CONTENTS/AUDIO/0009ZZ00.MXF']);
    expect(out[0]?.classification).toEqual({ status: 'pending' });
  });

  it('pairs a card copied into a folder of a drop folder: the camera’s folders may sit below others', async () => {
    const out = await scanStub(
      ['Shoot 1/Card A/PRIVATE/M4ROOT/CLIP/C0001.MP4', 'Shoot 1/Card A/PRIVATE/M4ROOT/SUB/C0001S03.MP4', 'Shoot 1/Card B/CONTENTS/VIDEO/0001AB.MXF', 'Shoot 1/Card B/CONTENTS/CLIP/0001AB.XML'],
      { ...defaults, requireDcim: false },
    );
    expect(out.map((x) => [x.relpath, x.sidecars])).toEqual([
      ['Shoot 1/Card A/PRIVATE/M4ROOT/CLIP/C0001.MP4', ['Shoot 1/Card A/PRIVATE/M4ROOT/SUB/C0001S03.MP4']],
      ['Shoot 1/Card A/PRIVATE/M4ROOT/SUB/C0001S03.MP4', []],
      ['Shoot 1/Card B/CONTENTS/CLIP/0001AB.XML', []],
      ['Shoot 1/Card B/CONTENTS/VIDEO/0001AB.MXF', ['Shoot 1/Card B/CONTENTS/CLIP/0001AB.XML']],
    ]);
  });

  it('pairs clips of one stem in different folders each with its own sidecars: the folder is part of the key', async () => {
    const out = await scanStub([
      'DCIM/100GOPRO/GX010001.MP4',
      'DCIM/100GOPRO/GX010001.THM',
      'DCIM/101GOPRO/GX010001.MP4',
      'DCIM/101GOPRO/GX010001.THM',
      'DCIM/101GOPRO/GL010001.LRV',
    ]);
    expect(out.filter((x) => x.kind === 'video').map((x) => [x.relpath, x.sidecars, x.cameraProxy])).toEqual([
      ['DCIM/100GOPRO/GX010001.MP4', ['DCIM/100GOPRO/GX010001.THM'], undefined],
      ['DCIM/101GOPRO/GX010001.MP4', ['DCIM/101GOPRO/GL010001.LRV', 'DCIM/101GOPRO/GX010001.THM'], 'DCIM/101GOPRO/GL010001.LRV'],
    ]);
  });

  it('leaves an orphan XML ignored as a file type', async () => {
    const out = await scanStub(['CONTENTS/CLIP/0009ZZ.XML']);
    expect(out[0]?.classification).toEqual({ status: 'ignored', reason: 'file_type' });
  });

  it('keeps the generic rule exact: DSC.ARW.xmp (lightroom style) pairs with nothing', async () => {
    const out = await scanStub(['DCIM/100/DSC.ARW', 'DCIM/100/DSC.ARW.xmp']);
    expect(byPath(out, 'DCIM/100/DSC.ARW').sidecars).toEqual([]);
  });

  it('gives the sidecars of a RAW+JPEG pair to the first pending one, as today', async () => {
    const out = await scanStub(['DCIM/100/DSC.ARW', 'DCIM/100/DSC.JPG', 'DCIM/100/DSC.xmp', 'DCIM/100/DSC.wav']);
    expect(byPath(out, 'DCIM/100/DSC.ARW').sidecars).toEqual(['DCIM/100/DSC.wav', 'DCIM/100/DSC.xmp']);
  });

  it('pairs the RMD of a RED clip kept in its RDM folder with the first segment', async () => {
    const rdc = 'A001_C002_0101XX.RDM/A001_C002_0101XX.RDC';
    const out = await scanStub([`${rdc}/A001_C002_0101XX_001.R3D`, `${rdc}/A001_C002_0101XX_002.R3D`, 'A001_C002_0101XX.RDM/A001_C002_0101XX.RMD']);
    expect({
      first: byPath(out, `${rdc}/A001_C002_0101XX_001.R3D`).sidecars,
      second: byPath(out, `${rdc}/A001_C002_0101XX_002.R3D`).sidecars,
    }).toEqual({ first: ['A001_C002_0101XX.RDM/A001_C002_0101XX.RMD'], second: [] });
  });
});

describe('a Blackmagic card at its top level', () => {
  it('keeps the .sidecar of a .braw although a lone top-level file is outside the camera roots', async () => {
    const out = await scanCard('braw');
    expect(out.map((x) => [x.relpath, x.classification.status])).toEqual([
      ['Pocket4K_2026-10-23_1042_C0001.braw', 'pending'],
      ['Pocket4K_2026-10-23_1042_C0001.sidecar', 'ignored'],
      ['Pocket4K_2026-10-23_1043_C0002.braw', 'pending'],
    ]);
  });

  it('inventories no top-level file that pairs with nothing', async () => {
    const out = await scanStub(['LONE.sidecar', 'NOTES.txt', 'CLIP_0001.braw', 'CLIP_0001.sidecar']);
    expect(out.map((x) => x.relpath)).toEqual(['CLIP_0001.braw', 'CLIP_0001.sidecar']);
  });

  it('does not take a top-level sidecar for a clip that is outside the roots too', async () => {
    const out = await scanStub(['Backup/IMG_1.JPG', 'Backup/IMG_1.xmp', 'IMG_9.xmp']);
    expect(out).toEqual([]);
  });

  it('is not seen when the camera-folder rule is off: the card is scanned whole, sidecar paired once', async () => {
    const out = await scanStub(['CLIP_0001.braw', 'CLIP_0001.sidecar'], { ...defaults, requireDcim: false });
    expect(out.map((x) => x.relpath)).toEqual(['CLIP_0001.braw', 'CLIP_0001.sidecar']);
  });
});

describe('support files (R482)', () => {
  const marking = { ...defaults, supportInstances: ['mirror'] };
  const supportOf = (files: ScannedFile[]): string[] => files.filter((x) => x.support !== undefined).map((x) => x.relpath);

  it.each([
    ['p2', ['LASTCLIP.TXT']],
    ['sony-xavc', ['PRIVATE/M4ROOT/MEDIAPRO.XML']],
    ['xdroot', ['XDROOT/DISCMETA.XML', 'XDROOT/MEDIAPRO.XML']],
    ['canon-cinema', ['CONTENTS/CLIPS001/A001C001_261023AB_CANON/A001C001_261023AB_CANON.CIF']],
    ['avchd', [
      'PRIVATE/AVCHD/BDMV/CLIPINF/00000.CPI',
      'PRIVATE/AVCHD/BDMV/INDEX.BDM',
      'PRIVATE/AVCHD/BDMV/MOVIEOBJ.BDM',
      'PRIVATE/AVCHD/BDMV/PLAYLIST/00000.MPL',
    ]],
  ])('marks what the %s card holds besides media and sidecars as support, ignored with the reason support', async (card, expected) => {
    const out = await scanCard(card, marking);
    expect(supportOf(out)).toEqual(expected);
    expect(out.filter((x) => x.support !== undefined).map((x) => x.classification)).toEqual(expected.map(() => ({ status: 'ignored', reason: 'support' })));
  });

  it('never makes a sidecar, a pending clip or a hidden file one', async () => {
    const out = await scanStub(
      ['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'PRIVATE/M4ROOT/SUB/C0001S03.MP4', 'PRIVATE/M4ROOT/._MEDIAPRO.XML', 'PRIVATE/M4ROOT/.hidden/INDEX.BIN', 'PRIVATE/M4ROOT/MEDIAPRO.XML'],
      marking,
    );
    expect(out.map((x) => [x.relpath, 'reason' in x.classification ? [x.classification.status, x.classification.reason].join('/') : x.classification.status])).toEqual([
      ['PRIVATE/M4ROOT/._MEDIAPRO.XML', 'ignored/hidden'],
      ['PRIVATE/M4ROOT/.hidden/INDEX.BIN', 'ignored/hidden'],
      ['PRIVATE/M4ROOT/CLIP/C0001.MP4', 'pending'],
      ['PRIVATE/M4ROOT/CLIP/C0001M01.XML', 'ignored/sidecar'],
      ['PRIVATE/M4ROOT/MEDIAPRO.XML', 'ignored/support'],
      ['PRIVATE/M4ROOT/SUB/C0001S03.MP4', 'ignored/sidecar'],
    ]);
  });

  it('is an orphan sidecar once its clip is gone: a THM or XML with nothing to belong to', async () => {
    const out = await scanStub(['PRIVATE/M4ROOT/CLIP/C0002M01.XML', 'DCIM/100GOPRO/GX010001.THM'], marking);
    expect(supportOf(out)).toEqual(['DCIM/100GOPRO/GX010001.THM', 'PRIVATE/M4ROOT/CLIP/C0002M01.XML']);
  });

  it('leaves a file outside the camera roots alone, and the top-level files of a card without roots', async () => {
    const out = await scanStub(['Backup/notes.txt', 'DCIM/100A/notes.txt'], { ...marking, requireDcim: false });
    expect(supportOf(out)).toEqual(['DCIM/100A/notes.txt']);
  });

  describe('top-level files of a volume with a camera root (R522)', () => {
    it('lists a regular file beside a DCIM root as support, and no hidden one, no importable one and no sidecar-less folder', async () => {
      const out = await scanStub(['DCIM/100A/A.JPG', 'NOTES.TXT', '.Trashes', '._NOTES.TXT', 'REC001.MP4', 'Backup/b.txt'], marking);
      expect(out.map((x) => x.relpath)).toEqual(['DCIM/100A/A.JPG', 'NOTES.TXT']);
      expect(byPath(out, 'NOTES.TXT')).toMatchObject({ classification: { status: 'ignored', reason: 'support' }, support: { due: ['mirror'] } });
    });

    it('lists a P2 card’s LASTCLIP.TXT at the card root', async () => {
      const out = await scanCard('p2', marking);
      expect(byPath(out, 'LASTCLIP.TXT').classification).toEqual({ status: 'ignored', reason: 'support' });
    });

    it('returns no row for the top-level files of a volume without a camera root, as before', async () => {
      const out = await scanStub(['Backup/a.JPG', 'NOTES.TXT', 'REC001.MP4'], marking);
      expect(out).toEqual([]);
    });

    it('returns none without the option, and none for a Blackmagic card, whose clips sit at the top level', async () => {
      const plain = await scanStub(['DCIM/100A/A.JPG', 'NOTES.TXT'], defaults);
      const braw = await scanStub(['A_C0001.braw', 'A_C0001.sidecar', 'NOTES.TXT'], marking);
      expect([plain.map((x) => x.relpath), braw.map((x) => x.relpath)]).toEqual([['DCIM/100A/A.JPG'], ['A_C0001.braw', 'A_C0001.sidecar']]);
    });

    it('marks them in a whole-volume scan too (a retry), and leaves a sidecar a sidecar', async () => {
      const out = await scanStub(['DCIM/100A/A.JPG', 'NOTES.TXT', 'Backup/b.txt'], { ...marking, requireDcim: false });
      expect(out.map((x) => [x.relpath, x.support !== undefined])).toEqual([['Backup/b.txt', false], ['DCIM/100A/A.JPG', false], ['NOTES.TXT', true]]);
    });

    it('is due the instances without a record, like any support file', async () => {
      const known = new Map<string, ImportedEntry>([[dedupeKey('vol', 'NOTES.TXT', 10, 100), { jobId: 3, exporters: new Set(['a']) }]]);
      const two = { ...marking, supportInstances: ['a', 'b'] };
      const out = await scanStub(['DCIM/100A/A.JPG', 'NOTES.TXT'], { ...two, imported: known });
      expect(byPath(out, 'NOTES.TXT').support?.due).toEqual(['b']);
    });
  });

  it('marks nothing without the option: an upload sends no camera folders, so a file there stays file_type', async () => {
    const out = await scanCard('sony-xavc', defaults);
    expect([supportOf(out), byPath(out, 'PRIVATE/M4ROOT/MEDIAPRO.XML').classification]).toEqual([[], { status: 'ignored', reason: 'file_type' }]);
  });

  describe('which instances are due the file', () => {
    const known = (...exporters: string[]): Map<string, ImportedEntry> =>
      new Map([[dedupeKey('vol', 'XDROOT/MEDIAPRO.XML', 10, 100), { jobId: 4, exporters: new Set(exporters) }]]);
    const dueOf = async (opts: Partial<typeof marking>): Promise<readonly string[] | undefined> =>
      byPath(await scanStub(['XDROOT/MEDIAPRO.XML'], { ...marking, ...opts }), 'XDROOT/MEDIAPRO.XML').support?.due;

    it('is every instance that copies all files for a file nobody has', async () => {
      expect(await dueOf({ supportInstances: ['a', 'b'] })).toEqual(['a', 'b']);
    });

    it('is none when no instance copies all files: the file is still listed as support', async () => {
      expect(await dueOf({ supportInstances: [] })).toEqual([]);
    });

    it('is the instances with no record of the file', async () => {
      expect(await dueOf({ supportInstances: ['a', 'b'], imported: known('a') })).toEqual(['b']);
    });

    it('is none when every such instance has the file, so a second import copies nothing', async () => {
      expect(await dueOf({ supportInstances: ['a', 'b'], imported: known('a', 'b') })).toEqual([]);
    });

    it('is none for a file indexed before per-instance records existed', async () => {
      const all = new Map<string, ImportedEntry>([[dedupeKey('vol', 'XDROOT/MEDIAPRO.XML', 10, 100), { jobId: 4, exporters: 'all' }]]);
      expect(await dueOf({ supportInstances: ['a'], imported: all })).toEqual([]);
    });

    it('is every instance for a file whose size or time changed since', async () => {
      const stale = new Map<string, ImportedEntry>([[dedupeKey('vol', 'XDROOT/MEDIAPRO.XML', 11, 100), { jobId: 4, exporters: new Set(['a']) }]]);
      expect(await dueOf({ supportInstances: ['a'], imported: stale })).toEqual(['a']);
    });
  });
});
