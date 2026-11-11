import type { Db } from '@aim/core/db';
import { extOf, mediaKindOf } from '@aim/core/media';
import type { ManifestFile, UploadCheck } from '@aim/core/upload';
import { attachSidecars, classifyFile, loadImportedHashes, loadImportedKeys } from '../scan.ts';
import type { ScannedFile } from '../scan.ts';
import { isEssentialSidecar } from '../scan-pairing.ts';
import { compareCodeUnits } from '../sources/walk.ts';

/** What `unpairAmbiguous` found: the sidecar paths a clip lists twice, and which of them are essential. */
export interface AmbiguousSidecars {
  /** Every such path: none of them is sent. */
  paths: string[];
  /** Those the pairing table counts essential to their clip (a P2 audio channel): they stay listed, so the clip fails for want of them. */
  essential: string[];
}

/**
 * Takes back the sidecars whose path the pick holds more than once (R255: two picked files with one path, the second
 * `IMG_0001.xmp` of a flat pick from two folders). Everything after the pairing names a sidecar by its path, so such a pair
 * cannot be told apart, and the first clip would otherwise get the last one's bytes: they pair with no clip (their rows
 * stay `ignored` / `sidecar`) and are not sent (D50, R881). An ESSENTIAL one (a P2 audio channel, R860) stays listed once on
 * its clip, and on every clip of the same path, instead, though it is not sent: its exporter then finds no file and fails the clip with the essential error,
 * where dropping it from the list would import the clip without its audio.
 */
export function unpairAmbiguous(files: readonly ScannedFile[]): AmbiguousSidecars {
  const twice = new Set<string>();
  for (const f of files) {
    const once = new Set<string>();
    for (const relpath of f.sidecars) {
      if (once.has(relpath)) twice.add(relpath);
      once.add(relpath);
    }
  }
  const essential = [...twice].filter(isEssentialSidecar);
  // Every file of the clip's path pairs through one stem, so the first of them owns the sidecars; its twins (another card's
  // clip of the same path) are owed the essential ones too, or they would import as a clip with no audio.
  const owed = new Map<string, string[]>();
  for (const f of files) {
    const mine = f.sidecars.filter((relpath) => essential.includes(relpath));
    if (mine.length > 0) owed.set(f.relpath, mine);
  }
  for (const f of files) {
    const wanted = f.classification.status === 'pending' ? (owed.get(f.relpath) ?? []) : [];
    f.sidecars = [...new Set([...f.sidecars, ...wanted])].filter((relpath) => !twice.has(relpath) || essential.includes(relpath));
    if (f.cameraProxy !== undefined && twice.has(f.cameraProxy)) f.cameraProxy = undefined;
  }
  return { paths: [...twice], essential };
}

/** The reason the check gives for an ignored file: a sidecar whose path the pick holds twice has its own (D50). */
function ignoredReason(reason: string, ambiguous: boolean): UploadCheck['ignored'][number]['reason'] {
  if (reason === 'sidecar') return ambiguous ? 'same_path' : 'sidecar';
  return reason === 'hidden' ? 'hidden' : 'file_type';
}

/**
 * The check call's answer, from `classifyFile` over the manifest with the card's keys and hashes, then the pairing table
 * over the whole pick as the job's scan runs it, sidecars listed as a card's are (D15): a file the table pairs with a clip
 * that is pending (an `.xmp` beside its RAW, a voice memo beside its photo, a camera proxy beside its clip) travels with
 * it, so it is sent; one whose clip is not pending (already imported, or not in the pick) is answered as it stands, a
 * `sidecar` when the clip is in the pick, else a file type; no row is written. `instances` are the job's exporter ids in order (the override, else every enabled instance).
 */
export function classifyManifest(
  db: Db,
  volumeId: string,
  files: ManifestFile[],
  extensions: Set<string>,
  instances: readonly string[],
): UploadCheck {
  const opts = { volumeId, extensions, instances, imported: loadImportedKeys(db, volumeId), hashes: loadImportedHashes(db, volumeId) };
  const entries = files.map((file): { file: ManifestFile; scanned: ScannedFile } => ({
    file,
    scanned: { ...file, classification: classifyFile(file, opts), ext: extOf(file.relpath), kind: mediaKindOf(file.relpath), sidecars: [] },
  }));
  // In relpath order, as the job's scan lists them: the first pending file of a stem is the clip that owns a sidecar.
  const inOrder = entries.map((e) => e.scanned).sort((a, b) => compareCodeUnits(a.relpath, b.relpath));
  attachSidecars(inOrder, extensions, true);
  const ambiguous = new Set(unpairAmbiguous(inOrder).paths);
  // The sidecars a pending clip lists: the job receives them with it, but not one whose path the pick holds twice.
  const travelling = new Set(inOrder.filter((f) => f.classification.status === 'pending').flatMap((f) => f.sidecars));
  for (const relpath of ambiguous) travelling.delete(relpath);
  const check: UploadCheck = { send: [], skipped: [], ignored: [], bytes_to_send: 0 };
  for (const { file, scanned } of entries) {
    const c = scanned.classification;
    if (c.status === 'pending' || (c.status === 'ignored' && c.reason === 'sidecar' && travelling.has(file.relpath))) {
      check.send.push(file.n);
      check.bytes_to_send += file.size;
    } else if (c.status === 'skipped' && c.reason === 'already_imported') {
      check.skipped.push({ n: file.n, job_id: c.previousJobId });
    } else if (c.status === 'ignored') {
      check.ignored.push({ n: file.n, reason: ignoredReason(c.reason, ambiguous.has(file.relpath)) });
    }
    // `failed` needs a read error, which a manifest entry never carries.
  }
  return check;
}
