import { z } from 'zod';
import type { JobPhase, JobStatus } from './events.ts';

/** At most this many files in one upload (spec: Upload source, Limits). */
export const MAX_UPLOAD_FILES = 10_000;
/** The largest chunk one `PUT` may carry: 16 MiB, under Cloudflare's 100 MB request cap. */
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
/** The check and create routes read a manifest up to this size, above the 1 MiB JSON body cap. */
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
/** An upload card's volume id is this prefix plus the sending browser's id. */
export const UPLOAD_VOLUME_PREFIX = 'upload-';

/** The random id a browser keeps in its own storage: 32 lower-case hex. */
export const BrowserIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
/** XXH128 as `job_files.checksum` stores it: 32 lower-case hex. */
export const Xxh128Schema = z.string().regex(/^[0-9a-f]{32}$/);

/** GC path safety: no segment longer than this many UTF-8 bytes (a filesystem counts bytes, not UTF-16 units: SW-B-11 a). */
const MAX_SEGMENT_BYTES = 240;
const encoder = new TextEncoder();
const DRIVE_LETTER = /^[A-Za-z]:/;
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * The relpath as the manifest may carry it: forward slashes, no empty, `.` or `..` segment, no
 * leading `/`, no `\`, no drive letter (`C:`), no control character, each segment ≤ 240 UTF-8 bytes (GC
 * path safety); undefined when it is unsafe.
 */
export function safeRelpath(relpath: string): string | undefined {
  if (relpath.includes('\\') || DRIVE_LETTER.test(relpath) || CONTROL_CHARACTER.test(relpath)) return undefined;
  // A leading or trailing `/` leaves an empty segment, so it is refused here too.
  const safe = relpath.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && encoder.encode(s).length <= MAX_SEGMENT_BYTES);
  return safe ? relpath : undefined;
}

/** One picked file: `n` is its number in the upload, `mtime` epoch ms (the browser's `File.lastModified`). */
export const ManifestFileSchema = z.object({
  n: z.number().int().min(0),
  relpath: z.string().min(1).max(4096),
  size: z.number().int().min(0),
  mtime: z.number().int().min(0),
  xxh128: Xxh128Schema,
});

/** What the browser posts to the check and create calls: the card, an optional exporter override and every picked file. */
export const UploadManifestSchema = z
  .object({
    card: z.object({ id: BrowserIdSchema, name: z.string().trim().min(1).max(80) }),
    exporters: z.array(z.string()).optional(),
    files: z.array(ManifestFileSchema).min(1).max(MAX_UPLOAD_FILES),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<number>();
    manifest.files.forEach((file, i) => {
      if (seen.has(file.n)) ctx.addIssue({ code: 'custom', message: `Duplicate file number ${file.n}`, path: ['files', i, 'n'] });
      seen.add(file.n);
      if (safeRelpath(file.relpath) === undefined) ctx.addIssue({ code: 'custom', message: 'Unsafe path', path: ['files', i, 'relpath'] });
    });
  });

export type UploadManifest = z.infer<typeof UploadManifestSchema>;
export type ManifestFile = z.infer<typeof ManifestFileSchema>;

/** The check call's answer: the files to send, those the card already has (with the job that imported them), those never imported, and the bytes to send. */
export interface UploadCheck { send: number[]; skipped: Array<{ n: number; job_id: number }>; ignored: Array<{ n: number; reason: 'hidden' | 'file_type' | 'sidecar' | 'same_path' | 'same_path_essential' }>; bytes_to_send: number }
/** What a resuming browser reads: the job's state and how much of each wanted file has arrived. */
export interface UploadOffsets { job_id: number; status: JobStatus; phase: JobPhase; files: Array<{ n: number; offset: number; done: boolean; error?: string }> }

export const uploadVolumeId = (browserId: string): string => UPLOAD_VOLUME_PREFIX + browserId;
export const isUploadVolume = (volumeId: string): boolean => volumeId.startsWith(UPLOAD_VOLUME_PREFIX);
