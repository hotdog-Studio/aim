import path from 'node:path';
import { keepsCardTree, resolvePath } from '@aim/core/layout';
import type { FolderLayout } from '@aim/core/layout';
import type { MediaKind } from '@aim/core/media';

/**
 * Where a card sidecar goes for a clip whose copy an earlier job recorded (`ExporterType.placeSidecarBeside`, D52, R908, R909): the same rule as the
 * in-job placement. Beside the clip's copy, except under a layout that keeps the card's tree (`{card_path}`), where the sidecar lands in its own card
 * folder (P2 keeps its XML in CLIP, its proxy in PROXY; Sony its proxy in SUB).
 *
 * The in-job placement renders the layout with the job's tokens, which a later job no longer has. What it renders for the sidecar differs from what it
 * rendered for the clip only in the card folders (and the file name): every other token has the clip's value. So the layout is rendered for the clip and for
 * the sidecar with the same stand-in tokens, the difference between the two folders is found, and it is applied to the folder the clip's copy really has.
 * It is applied only when the clip's real folder ends the way the layout's folder for the clip does (the card folders and whatever the layout adds after
 * them, such as a kind or RAW subfolder): a layout whose later folders depend on tokens a stand-in cannot give is refused, never guessed.
 */

/** The wall clock every token of the stand-in context shows; it is common to the clip and the sidecar, so it never reaches the difference. */
const STAND_IN = { year: 2000, month: 1, day: 1, hour: 0, minute: 0, second: 0 };

/** The folders (relative to the root, no file name) the layout puts a file of `relpath`'s card folder in. */
function foldersOf(layout: FolderLayout, kind: MediaKind, clipRelpath: string, relpath: string): string[] {
  const rendered = resolvePath(
    '/',
    layout,
    {
      mtime: STAND_IN,
      imported: STAND_IN,
      card: 'card',
      job: 0,
      kind,
      seq: 1,
      filename: path.posix.basename(relpath),
      cardPath: path.posix.dirname(relpath) === '.' ? '' : path.posix.dirname(relpath),
    },
    path.posix.extname(clipRelpath),
  );
  return rendered.split('/').filter((s) => s !== '').slice(0, -1);
}

const same = (x: readonly string[], y: readonly string[]): boolean => x.length === y.length && x.every((segment, i) => segment === y[i]);

/**
 * The folders, relative to the root, for the sidecar `sidecarRelpath` of the clip `clip.relpath` whose copy is in `clipFolder` (relative to the root).
 * Throws an Error saying why when the layout puts the sidecar somewhere the recorded copy does not let us find.
 */
export function sidecarFolderSegments(layout: FolderLayout, clip: { relpath: string; kind: MediaKind }, sidecarRelpath: string, clipFolder: readonly string[]): string[] {
  if (!keepsCardTree(layout)) return [...clipFolder];
  const forClip = foldersOf(layout, clip.kind, clip.relpath, clip.relpath);
  const forSidecar = foldersOf(layout, clip.kind, clip.relpath, sidecarRelpath);
  let head = 0;
  while (head < forClip.length && head < forSidecar.length && forClip[head] === forSidecar[head]) head += 1;
  let tail = 0;
  while (tail < forClip.length - head && tail < forSidecar.length - head && forClip[forClip.length - 1 - tail] === forSidecar[forSidecar.length - 1 - tail]) tail += 1;
  const clipMiddle = forClip.slice(head, forClip.length - tail);
  const sidecarMiddle = forSidecar.slice(head, forSidecar.length - tail);
  const tailStart = clipFolder.length - tail;
  const middleStart = tailStart - clipMiddle.length;
  const clipEnd = forClip.slice(forClip.length - tail);
  if (middleStart < 0 || !same(clipFolder.slice(middleStart, tailStart), clipMiddle) || !same(clipFolder.slice(tailStart), clipEnd)) {
    throw new Error(`the layout's card folders for ${clip.relpath} are not where its copy was recorded, so ${sidecarRelpath} cannot be placed for it`);
  }
  return [...clipFolder.slice(0, middleStart), ...sidecarMiddle, ...clipFolder.slice(tailStart)];
}
