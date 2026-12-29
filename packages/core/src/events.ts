import { z } from 'zod';
import { NOTIFY_EVENTS, type NotificationView } from './notifications.ts';
import type { SourceCapabilities } from './plugins.ts';

export const JOB_STATUSES = ['queued', 'running', 'success', 'partial', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
/** In the order the importer runs them; an upload's `receiving` takes the place of a camera's `downloading`. */
export const JOB_PHASES = ['mounting', 'scanning', 'receiving', 'downloading', 'reading_dates', 'making_thumbnails', 'transforming', 'copying', 'uploading', 'finishing'] as const;
export type JobPhase = (typeof JOB_PHASES)[number];
export const FILE_STATUSES = ['pending', 'imported', 'partial', 'failed', 'skipped', 'ignored', 'cancelled'] as const;
export type FileStatus = (typeof FILE_STATUSES)[number];
/**
 * `not_received`: an upload's file the browser never sent (the job went on without it). `not_taken`: no exporter instance
 * of the job takes the file's kind (Immich takes no audio): listed and counted as skipped, never a failure. `support`: a
 * file under a camera folder that is neither media nor a sidecar (MEDIAPRO.XML, LASTCLIP.TXT): listed as ignored, and copied
 * only by an exporter with `copy_all_files`. `duplicate`: the file's content is identical to a file already imported from the same camera body, in
 * this job or an earlier one (a dual-slot camera's mirrored copy); it is copied nowhere and its row names the twin. `merged`: a grouped
 * transform (a timelapse) replaced the file with a merged one on its group's first file's row (`keep_original` off); its row names that file.
 */
export const FILE_REASONS = ['already_imported', 'at_destination', 'file_type', 'hidden', 'sidecar', 'support', 'read_error', 'not_received', 'not_taken', 'duplicate', 'merged'] as const;
export type FileReason = (typeof FILE_REASONS)[number];

/**
 * `ejected`: the OS ejected the card's volume at the owner's request (or after a job with "Unmount when done" on); the row stays,
 * reading "Ejected — safe to remove", although the volume has left the poll. It starts no job and offers no Unmount.
 */
export type DeviceState = 'detected' | 'not_camera' | 'ignored' | 'waiting' | 'importing' | 'done' | 'ejected' | 'error';
/**
 * `sourceKind`: the type id of the source; `sourceName`: the instance's display name ("Studio NAS", "Card reader",
 * "Camera"); `capabilities`: what its type declares, from which the web words the card (never by `sourceKind`). `ejects`: the source
 * can eject a card (`Source.eject`): its `done` card reads "Imported", not "Safe to remove", until the card is ejected.
 */
export interface DeviceView { id: string; state: DeviceState; message?: string; warning?: string; sourceKind: string; sourceName: string; capabilities: SourceCapabilities; label?: string; nickname?: string; vendor?: string; model?: string; size?: number; fstype?: string; newFiles?: number; hasRules: boolean; jobId?: number; busy?: boolean; ejects?: boolean }
export interface ExporterProgress { id: string; name: string; status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; files_done: number; files_total: number; bytes_done: number }
/**
 * `waiting`: set while a receiving upload has had no chunk for 60 s: the row shows "Waiting for the browser" and when the job gives up (ISO).
 * `thumbs`: set while the job makes its thumbnails: how many files are done of how many.
 */
export interface JobView { id: number; volume_id: string; status: JobStatus; phase: JobPhase; files_done: number; files_total: number; bytes_done: number; bytes_total: number; rate_bps: number; eta_s: number | null; current_file?: string; exporters: ExporterProgress[]; waiting?: { reason: 'browser'; gives_up_at: string }; thumbs?: { done: number; total: number } }
/**
 * One external tool in the health report. `found` is true only for a tool AIM can start; a `.cmd` or `.bat` shim is found on disk but
 * not runnable, so it has its `path`, `found: false` and `problem: 'cmd-shim'`. `neededBy`: each feature that needs the tool, and
 * whether an instance of it is on now (a `core` need is always on).
 */
export interface ToolView { name: string; found: boolean; path?: string; problem?: 'cmd-shim'; /** True when the worker's system has no build of this tool for the features that need it (set by the worker, so the browser never guesses that it is unavailable): never counted as missing. Only a Windows worker sets it today, and the browser's words name Windows (`apps/web/src/lib/tools.ts`); a system that marks a tool for another reason has to send the words, or the browser to say which system, first. */ unavailable?: true; /** Set with `found: true` when `path` is a `.cmd` shim AIM does not run itself: the JavaScript entry it starts instead, with its own Node (the Immich CLI that npm installs). */ runs?: string; /** Set (true) with `found: true` for what ships with AIM: the Immich CLI package (`path` is its JavaScript entry, which AIM starts with its own Node) and a program from the bundled folder that `corepack pnpm tools:fetch` filled (`path` is the program). Absent for one in the tools folder or on PATH. */ bundled?: true; /** Set (true) on a missing tool that `corepack pnpm tools:fetch` fetches on the worker's system (Windows, and Linux on x64 or arm64), and only when the worker runs from a checkout that has the command (an installed app or the Docker image has none): the browser says to run it. Set by the worker. */ fetchable?: true; /** Set (true) on a missing tool (`found: false`) that AIM ships and fetches (the ones `fetchable` names) when the worker is an installed app with a bundled tools folder: the program came with AIM, so it went missing from the install and installing AIM again brings it back. Never set with `fetchable`. Set by the worker; the words are the browser's. */ shipped?: true; /** Set on a missing tool (`found: false`) that a person can install on the worker's system: on Linux a short text that reads after "To install: " (a command such as `sudo apt install gphoto2`, or a phrase naming where the project's own release is), written by the worker (`INSTALL_ON_LINUX`); the browser shows it as it is. Absent for a tool that is found, one the system has no text for (the Immich CLI ships with AIM) and every system but Linux. */ install?: string; /** Set (true) on a missing tool (`found: false`) that the Windows installer left out at the person's choice (the record `left-out-at-install.txt` in the bundled tools folder; `LEFT_OUT_PROGRAMS` in the worker). It is unavailable by that choice, not missing: never counted as missing, never `shipped` or `fetchable`, and the browser words it as left out at install. Not set when the person put the program in the tools folder or on PATH themselves (it is then found and used). Set by the worker. */ left_out?: true; /** With `left_out`: the item of the Windows installer's components page that the tool is part of (`ffmpeg` for ffmpeg and ffprobe, `Hugin` for its programs, else the tool's own name), the word the person ticks to add it back. Set by the worker. */ left_out_item?: string; neededBy: Array<{ kind: 'transform' | 'exporter' | 'source' | 'core'; typeId: string; enabled: boolean; /** Set (true) only on the needs of a `left_out` tool that hold for some instances of the type, not every one (restic needs rclone only for an `rclone:` repository): the Add list does not disable such a type. */ conditional?: true }> }
export interface HealthView { worker_version: string; schema: number; immich: Record<string, { ok: boolean; message: string; checked_at: string }>; roots: Record<string, { path: string; free_bytes: number; mounted: boolean; /** `false` when the root does not exist yet (the Folder exporter creates it on its first copy); absent otherwise. */ exists?: false }>; notifiers: Record<string, { ok: boolean; error?: string; at: string }>; /** What the lenient read of the stored settings repaired, in short words: an instance listed here is not in use. Empty when nothing was; after ten lines a last one says how many more there are. */ settings_repairs: string[]; /** Every external tool AIM can use, found or not, and which features need it; refreshed with the health check and on a settings reload. */ tools: ToolView[]; /** Whether `tools` is a report the worker has made: false until the first one, when the empty list means "not looked at yet", not "no tools". Set by the worker. */ tools_checked: boolean; /** Why the tools report failed, in a few words, while `tools_checked` is still false because every report so far has failed: the page then says the check failed instead of that it is checking. Absent otherwise. Set by the worker. */ tools_error?: string }
/** `unread_notifications`: how many kept notifications are unread (the bell's count). */
export interface StateSnapshot { devices: DeviceView[]; jobs: JobView[]; queue: number[]; paused: boolean; health: HealthView; unread_notifications: number }
/**
 * `notification`: a kept entry, new (`update: false`) or again with a delivery's outcome
 * (`update: true`: not a new entry); `notifications_read`: entries were marked read. Both
 * carry the unread count after the change. `ping`: sent every 15 s (the worker's `pingMs`), whatever else
 * the stream carries, so the browser can tell a silent stream from a lost one; it carries no state.
 */
export type AimEvent =
  | { type: 'device'; device: DeviceView }
  | { type: 'device_removed'; id: string }
  | { type: 'job'; job: JobView }
  | { type: 'log'; job_id: number; ts: string; level: string; line: string }
  | { type: 'state'; state: StateSnapshot }
  | { type: 'notification'; notification: NotificationView; unread: number; update: boolean }
  | { type: 'notifications_read'; unread: number }
  | { type: 'ping' };

export const ImportCommandSchema = z.object({ exporters: z.array(z.string()).optional() });
export type ImportCommand = z.infer<typeof ImportCommandSchema>;

export const JobsQuerySchema = z.object({
  status: z.string().optional(),
  volume: z.string().optional(),
  exporter: z.string().optional(),
  q: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  per_page: z.coerce.number().int().min(1).max(200).default(50),
});
export type JobsQuery = z.infer<typeof JobsQuerySchema>;

export const JobFilesQuerySchema = z.object({
  status: z.string().optional(),
  exporter: z.string().optional(),
  q: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  per_page: z.coerce.number().int().min(1).max(1000).default(200),
  around: z.coerce.number().int().min(1).optional(), // a job_files rowid: the list answers with the page that holds it under the same filters; `page` is ignored
  format: z.enum(['json', 'csv']).default('json'),
  view: z.enum(['list', 'tree']).default('list'),
});
export type JobFilesQuery = z.infer<typeof JobFilesQuerySchema>;

/** `GET /api/notifications`: newest first, the unread entries unless `show=all`, optionally one event. */
export const NotificationsQuerySchema = z.object({
  show: z.enum(['unread', 'all']).default('unread'),
  event: z.enum(NOTIFY_EVENTS).optional(),
  page: z.coerce.number().int().min(1).default(1),
  per_page: z.coerce.number().int().min(1).max(200).default(50),
});
export type NotificationsQuery = z.infer<typeof NotificationsQuerySchema>;

/**
 * `POST /api/notifications/read` and the worker's `/notifications/read`: some entries, or every one up to an id;
 * with `event`, only that event's entries up to the id ("Mark all read" under an event filter).
 */
export const MarkReadBodySchema = z.union([
  z.object({ ids: z.array(z.number().int().positive()).min(1) }),
  z.object({ up_to: z.number().int().positive(), event: z.enum(NOTIFY_EVENTS).optional() }),
]);
export type MarkReadBody = z.infer<typeof MarkReadBodySchema>;

export const LayoutPreviewBodySchema = z.object({ layout: z.unknown(), root: z.string().optional() });
export type LayoutPreviewBody = z.infer<typeof LayoutPreviewBodySchema>;

export const PluginTestBodySchema = z.object({ kind: z.enum(['exporter', 'notifier']), type: z.string(), config: z.record(z.string(), z.unknown()) });
export type PluginTestBody = z.infer<typeof PluginTestBodySchema>;

export class HttpError extends Error {
  status: number;
  body?: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}
