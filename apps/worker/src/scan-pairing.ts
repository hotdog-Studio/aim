import { extOf } from '@aim/core/media';

/**
 * The pairing table: which files belong to a clip. A file that pairs is not a media file of its own: it travels with
 * the clip, whatever the clip's exporters do with the name, and an exporter that copies sidecars copies it (Task 95).
 * One row per device; a row holds one rule per way a file of that device can belong to a clip. Adding a maker is
 * adding a row here and a layout case to `scan-pairing.test.ts` (which fails until both exist).
 *
 * A rule is given a file's lower-cased relpath and says which clip it may belong to, as the clip's stem key
 * (`stemKey`: lower-cased folder and stem). The clip is found among the photos and videos the job imports.
 */
export type PairRole = 'sidecar' | 'proxy';

export interface PairingRule {
  /** What the rule matches, for the docs and the tests. */
  readonly layout: string;
  /**
   * `proxy`: a camera-made low-resolution copy; its clip lists it as `cameraProxy` too, so a proxy transform can use
   * it instead of encoding one. Every proxy travels as a sidecar as well.
   */
  readonly role: PairRole;
  /**
   * Whether the file's extension can also be one the job imports (a `.wav`, a P2 audio `.MXF`, a proxy `.MP4`). Such a
   * file with a clip is still the clip's sidecar and is never imported alone; one without a clip is media as before. A
   * file of an extension that is not importable pairs only when the `sidecars` option is on.
   */
  readonly alsoMedia: boolean;
  /**
   * The file is part of the clip itself, not an extra: without it the clip cannot be played (a P2 clip's audio
   * channels). The exporters copy an essential file whenever they copy the clip, whatever their `sidecars` option says
   * (R517), and verify the copy. An essential rule pairs only when the clip will list the file (the `sidecars` scan
   * option, off for an upload): otherwise the file would go nowhere, so it stays a media file of its own.
   */
  readonly essential: boolean;
  /** The extension the rule matches, lower case, no dot. */
  readonly ext: string;
  /** The stem keys of the clip a file with this lower-cased relpath belongs to, preferred first; none when the rule does not match. */
  readonly parents: (relpath: string) => readonly string[];
}

export interface PairingRow {
  readonly device: string;
  readonly rules: readonly PairingRule[];
}

/** Lower-cased folder and stem (the name up to its last dot): the key a file is paired by. */
export function stemKey(relpath: string): string {
  const dot = relpath.lastIndexOf('.');
  const slash = relpath.lastIndexOf('/');
  return (dot > slash ? relpath.slice(0, dot) : relpath).toLowerCase();
}

interface Kind {
  readonly role?: PairRole;
  readonly alsoMedia?: boolean;
  readonly essential?: boolean;
}

/** A file beside its clip with the clip's stem and one of `exts`: `<stem>.<ext>`. */
function sameStem(layout: string, exts: readonly string[], kind: Kind = {}): PairingRule[] {
  return exts.map((ext) => ({
    layout,
    role: kind.role ?? 'sidecar',
    alsoMedia: kind.alsoMedia ?? false,
    essential: kind.essential ?? false,
    ext,
    parents: (relpath) => (extOf(relpath) === ext ? [stemKey(relpath)] : []),
  }));
}

/** A file whose name a pattern splits; `clips` turns the match into the stem keys of its clip. */
function byPattern(
  layout: string,
  ext: string,
  pattern: RegExp,
  clips: (match: RegExpExecArray) => readonly string[],
  kind: Kind = {},
): PairingRule {
  return {
    layout,
    role: kind.role ?? 'sidecar',
    alsoMedia: kind.alsoMedia ?? false,
    essential: kind.essential ?? false,
    ext,
    parents: (relpath) => {
      const match = pattern.exec(relpath);
      return match === null ? [] : clips(match);
    },
  };
}

/** Any folders above a camera's own: a card copied into a drop folder keeps its structure below its own folder name. */
const ABOVE = '(?<above>(?:[^/]+/)*)';

/**
 * `<base>clip/<name>M01.XML` and `<base>sub/<name>S03.MP4` for the clip `<base>clip/<name>`: Sony's XAVC S (M4ROOT)
 * and XDCAM (XDROOT) cards, wherever the card's top is (`ABOVE`).
 */
function sonyClipFolders(base: string): PairingRule[] {
  const clip = (m: RegExpExecArray): string[] => [`${m.groups?.above ?? ''}${base}clip/${m.groups?.name ?? ''}`];
  return [
    byPattern('metadata XML in CLIP, named by clip and take (C0001M01.XML)', 'xml', new RegExp(String.raw`^${ABOVE}${base}clip/(?<name>[^/]+)m\d{2}\.xml$`), clip),
    // S01, S03, ...: the number varies by model.
    byPattern(
      'proxy in SUB, named by clip and proxy number (C0001S03.MP4)',
      'mp4',
      new RegExp(String.raw`^${ABOVE}${base}sub/(?<name>[^/]+)s\d{2}\.mp4$`),
      clip,
      { role: 'proxy', alsoMedia: true },
    ),
  ];
}

/** Panasonic P2: every folder of CONTENTS names the clip of VIDEO, wherever the card's top is (`ABOVE`). */
function p2Folders(): PairingRule[] {
  const clip = (m: RegExpExecArray): string[] => [`${m.groups?.above ?? ''}contents/video/${m.groups?.id ?? ''}`];
  const inFolder = (folder: string, ext: string, id = '(?<id>[^/]+)'): RegExp => new RegExp(String.raw`^${ABOVE}contents/${folder}/${id}\.${ext}$`);
  return [
    byPattern('metadata XML in CLIP', 'xml', inFolder('clip', 'xml'), clip),
    // One MXF per audio channel: the clip's id and two digits.
    byPattern('audio channels in AUDIO (0001AB00.MXF)', 'mxf', inFolder('audio', 'mxf', String.raw`(?<id>[^/]+)\d{2}`), clip, { alsoMedia: true, essential: true }),
    byPattern('icon in ICON', 'bmp', inFolder('icon', 'bmp'), clip),
    byPattern('proxy in PROXY', 'mp4', inFolder('proxy', 'mp4'), clip, { role: 'proxy', alsoMedia: true }),
  ];
}

/** GoPro: `GL010001.LRV` is the proxy of `GX010001.MP4` (AVC) or `GH010001.MP4` (HEVC). */
function goproProxy(): PairingRule {
  return byPattern(
    'proxy GL<chapter><number>.LRV of GX or GH',
    'lrv',
    /^(?<dir>(?:[^/]+\/)*)gl(?<n>\d{6})\.lrv$/,
    (m) => [`${m.groups?.dir ?? ''}gx${m.groups?.n ?? ''}`, `${m.groups?.dir ?? ''}gh${m.groups?.n ?? ''}`],
    { role: 'proxy' },
  );
}

/**
 * RED: the clip's `.RMD` sits beside its segments, or one folder up in the `.RDM` folder (the real layout); it
 * belongs to the first segment, `<clip>_001.R3D`, so the clip's other segments stay plain files.
 */
function redMetadata(): PairingRule[] {
  return [
    byPattern('metadata RMD beside the segments', 'rmd', /^(?<dir>(?:[^/]+\/)*)(?<clip>[^/]+)\.rmd$/, (m) => [
      `${m.groups?.dir ?? ''}${m.groups?.clip ?? ''}_001`,
    ]),
    byPattern('metadata RMD in the RDM folder', 'rmd', /^(?<rdm>(?:[^/]+\/)*(?<clip>[^/]+)\.rdm)\/\k<clip>\.rmd$/, (m) => [
      `${m.groups?.rdm ?? ''}/${m.groups?.clip ?? ''}.rdc/${m.groups?.clip ?? ''}_001`,
    ]),
  ];
}

export const PAIRING_TABLE: readonly PairingRow[] = [
  {
    device: 'Any',
    rules: [...sameStem('<stem>.xmp beside its clip', ['xmp']), ...sameStem('<stem>.wav beside a photo or video (a voice memo)', ['wav'], { alsoMedia: true })],
  },
  { device: 'Sony XAVC S', rules: sonyClipFolders('private/m4root/') },
  { device: 'Sony XDCAM', rules: sonyClipFolders('xdroot/') },
  { device: 'Canon Cinema EOS', rules: sameStem('<clip>.XML beside <clip>.MXF', ['xml']) },
  { device: 'Panasonic P2', rules: p2Folders() },
  {
    device: 'GoPro',
    rules: [
      ...sameStem('thumbnail <stem>.THM', ['thm']),
      ...sameStem('proxy <stem>.LRV of an older model', ['lrv'], { role: 'proxy' }),
      goproProxy(),
    ],
  },
  {
    device: 'DJI',
    rules: [...sameStem('per-frame GPS <stem>.SRT', ['srt']), ...sameStem('proxy <stem>.LRF', ['lrf'], { role: 'proxy' })],
  },
  { device: 'Blackmagic', rules: sameStem('<clip>.sidecar beside <clip>.braw', ['sidecar']) },
  { device: 'iPhone', rules: sameStem('edits <stem>.AAE', ['aae']) },
  { device: 'RED', rules: redMetadata() },
];

/** Every rule of the table, by the extension it matches: a file looks at the few rules for its own extension. */
export const RULES_BY_EXT: ReadonlyMap<string, readonly PairingRule[]> = (() => {
  const byExt = new Map<string, PairingRule[]>();
  for (const rule of PAIRING_TABLE.flatMap((row) => row.rules)) byExt.set(rule.ext, [...(byExt.get(rule.ext) ?? []), rule]);
  return byExt;
})();

/** The extensions some rule matches: a file of any other extension never pairs. */
export const pairedExtensions: ReadonlySet<string> = new Set(RULES_BY_EXT.keys());

/**
 * Whether the pairing table counts `relpath` as essential to its clip (R517): a file some essential rule matches by
 * name. Exporters copy such a file with its clip even when their `sidecars` option is off.
 */
export function isEssentialSidecar(relpath: string): boolean {
  const lower = relpath.toLowerCase();
  return (RULES_BY_EXT.get(extOf(lower)) ?? []).some((rule) => rule.essential && rule.parents(lower).length > 0);
}
