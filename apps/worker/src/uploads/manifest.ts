import type { Db } from '@aim/core/db';
import { extOf, mediaKindOf } from '@aim/core/media';
import type { ManifestFile, UploadCheck } from '@aim/core/upload';
import { attachSidecars, classifyFile, loadImportedHashes, loadImportedKeys } from '../scan.ts';
import type { ScannedFile } from '../scan.ts';
import { compareCodeUnits } from '../sources/walk.ts';

/**
 * The check call's answer, from `classifyFile` over the manifest with the card's keys and hashes, then the pairing table
 * over the whole pick as the job's scan runs it (an upload lists no sidecars, but a file the table keeps out of the media
 * whatever the option says, a voice memo beside its photo or a camera proxy beside its clip, is a sidecar and is not sent);
 * no row is written. `instances` are the job's exporter ids in order (the override, else every enabled instance).
 */
export function classifyManifest(
  db: Db,
  volumeId: string,
  files: ManifestFile[],
  extensions: Set<string>,
  instances: readonly string[],
): UploadCheck {
  const opts = { volumeId, extensions, instances, imported: loadImportedKeys(db, volumeId), hashes: loadImportedHashes(db, volumeId) };
  const entries = files.map((file) => ({
    file,
    scanned: { ...file, classification: classifyFile(file, opts), ext: extOf(file.relpath), kind: mediaKindOf(file.relpath), sidecars: [] } satisfies ScannedFile,
  }));
  // In relpath order, as the job's scan lists them: the first pending file of a stem is the clip that owns a sidecar.
  attachSidecars(entries.map((e) => e.scanned).sort((a, b) => compareCodeUnits(a.relpath, b.relpath)), extensions, false);
  const check: UploadCheck = { send: [], skipped: [], ignored: [], bytes_to_send: 0 };
  for (const { file, scanned } of entries) {
    const c = scanned.classification;
    if (c.status === 'pending') {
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
