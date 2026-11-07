import type { Db } from '@aim/core/db';
import type { ManifestFile, UploadCheck } from '@aim/core/upload';
import { classifyFile, loadImportedHashes, loadImportedKeys } from '../scan.ts';

/**
 * The check call's answer, from `classifyFile` over the manifest with the card's keys and hashes;
 * no row is written. `instances` are the job's exporter ids in order (the override, else every
 * enabled instance).
 */
export function classifyManifest(
  db: Db,
  volumeId: string,
  files: ManifestFile[],
  extensions: Set<string>,
  instances: readonly string[],
): UploadCheck {
  const opts = { volumeId, extensions, instances, imported: loadImportedKeys(db, volumeId), hashes: loadImportedHashes(db, volumeId) };
  const check: UploadCheck = { send: [], skipped: [], ignored: [], bytes_to_send: 0 };
  for (const file of files) {
    const c = classifyFile(file, opts);
    if (c.status === 'pending') {
      check.send.push(file.n);
      check.bytes_to_send += file.size;
    } else if (c.status === 'skipped' && c.reason === 'already_imported') {
      check.skipped.push({ n: file.n, job_id: c.previousJobId });
    } else if (c.status === 'ignored') {
      // `classifyFile` never pairs sidecars (the scan does), so anything not hidden is a file type.
      check.ignored.push({ n: file.n, reason: c.reason === 'hidden' ? 'hidden' : 'file_type' });
    }
    // `failed` needs a read error, which a manifest entry never carries.
  }
  return check;
}
