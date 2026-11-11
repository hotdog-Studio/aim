import type { Db } from '@aim/core/db';
import { extOf, mediaKindOf } from '@aim/core/media';
import type { ManifestFile, UploadCheck } from '@aim/core/upload';
import { attachSidecars, classifyFile, loadImportedHashes, loadImportedKeys } from '../scan.ts';
import type { ScannedFile } from '../scan.ts';
import { compareCodeUnits } from '../sources/walk.ts';

/**
 * Takes back the sidecars whose path the pick holds more than once (R255: two picked files with one path, the second
 * `IMG_0001.xmp` of a flat pick from two folders). Everything after the pairing names a sidecar by its path, so such a pair
 * cannot be told apart, and the first clip would otherwise get the last one's bytes: they pair with no clip (their rows
 * stay `ignored` / `sidecar`) and are not sent. The paths taken back, for the job log.
 */
export function unpairAmbiguous(files: readonly ScannedFile[]): string[] {
  const taken = new Set<string>();
  for (const f of files) {
    const once = new Set<string>();
    for (const relpath of f.sidecars) {
      if (once.has(relpath)) taken.add(relpath);
      once.add(relpath);
    }
  }
  for (const f of files) {
    f.sidecars = f.sidecars.filter((relpath) => !taken.has(relpath));
    if (f.cameraProxy !== undefined && taken.has(f.cameraProxy)) f.cameraProxy = undefined;
  }
  return [...taken];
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
  unpairAmbiguous(inOrder);
  // The sidecars a pending clip lists: the job receives them with it.
  const travelling = new Set(inOrder.filter((f) => f.classification.status === 'pending').flatMap((f) => f.sidecars));
  const check: UploadCheck = { send: [], skipped: [], ignored: [], bytes_to_send: 0 };
  for (const { file, scanned } of entries) {
    const c = scanned.classification;
    if (c.status === 'pending' || (c.status === 'ignored' && c.reason === 'sidecar' && travelling.has(file.relpath))) {
      check.send.push(file.n);
      check.bytes_to_send += file.size;
    } else if (c.status === 'skipped' && c.reason === 'already_imported') {
      check.skipped.push({ n: file.n, job_id: c.previousJobId });
    } else if (c.status === 'ignored') {
      check.ignored.push({ n: file.n, reason: c.reason === 'hidden' || c.reason === 'sidecar' ? c.reason : 'file_type' });
    }
    // `failed` needs a read error, which a manifest entry never carries.
  }
  return check;
}
