import { z } from 'zod';

/** A drop folder card's volume id is this prefix plus the folder's name (spec: Drop source, Cards). */
export const DROP_VOLUME_PREFIX = 'drop-';
/** The card of the files placed directly in the drop folder: the bare prefix, since no folder name is empty. */
export const DROP_ROOT_VOLUME_ID = 'drop-';

/**
 * What happens to a drop folder's files once a job has imported them (spec: Drop source, After import):
 * `keep` leaves them where they are (the default), `move` renames them under the drop folder's done
 * folder, `delete` removes them. A source instance sets it for its folder and a card's rules override it.
 */
export const AFTER_IMPORT = ['keep', 'move', 'delete'] as const;
export type AfterImport = (typeof AFTER_IMPORT)[number];

/**
 * What the walker watches for change: the entries under a drop folder (files and folders, hidden
 * ones included), the bytes of its files and the newest mtime (epoch ms) of any entry but a folder,
 * so a rename, which moves only its folder's mtime, changes nothing (R345).
 */
export const DropFingerprintSchema = z.object({ count: z.number().int(), bytes: z.number().int(), newest: z.number().int() });
/**
 * `volumes.source_state` of a drop card: the fingerprint its last job imported, or the one a user
 * cancelled its job at (`outcome`, R344), and when. A state stored before `outcome` existed reads
 * as imported.
 */
export const DropStateSchema = z.object({
  fingerprint: DropFingerprintSchema,
  imported_at: z.string(),
  outcome: z.enum(['imported', 'cancelled']).default('imported'),
});

export type DropFingerprint = z.infer<typeof DropFingerprintSchema>;
/** A drop card's state as read back: `outcome` is always there, a row stored before it reads as imported. */
export type DropState = z.infer<typeof DropStateSchema>;
/** A drop card's state as written: `outcome` may be left out (imported). */
export type DropStateInput = z.input<typeof DropStateSchema>;

/** The card of a top-level folder of the drop folder; the root card is `DROP_ROOT_VOLUME_ID`. */
export const dropVolumeId = (folder: string): string => DROP_VOLUME_PREFIX + folder;
export const isDropVolume = (id: string): boolean => id.startsWith(DROP_VOLUME_PREFIX);

/** A fingerprint as `DeviceInfo.revision` carries it: `count:bytes:newest`. */
export const revisionOf = (fp: DropFingerprint): string => `${fp.count}:${fp.bytes}:${fp.newest}`;

const REVISION = /^(-?\d+):(-?\d+):(-?\d+)$/;

/**
 * The fingerprint a revision was written from; undefined for text `revisionOf` cannot have
 * written (zod's `int()` also refuses a number past the safe-integer range).
 */
export function parseRevision(text: string): DropFingerprint | undefined {
  const parts = REVISION.exec(text);
  if (parts === null) return undefined;
  const [count, bytes, newest] = parts.slice(1).map(Number);
  return DropFingerprintSchema.safeParse({ count, bytes, newest }).data;
}
