import type { z } from 'zod';
import type { WallClock, TokenContext } from './layout/tokens.ts';
import type { NotifyEvent } from './notifications.ts';

/**
 * `sourcePath`: where the file was read from before any exporter moved `path` (the card path, or
 * the camera download in the work dir). Sidecars are looked for beside `path`, then beside
 * `sourcePath`. Derived files have none.
 */
export interface MediaFile { path: string; sourcePath?: string; relpath: string; size: number; mtime: number; taken_at?: string; taken?: WallClock; camera?: string; make?: string; kind: 'photo' | 'video'; checksum?: string; sha1?: string; fileRowId: number; sidecars?: string[]; derivedFrom?: string; variant?: string }
export interface FileResult { file: MediaFile; status: 'done' | 'skipped' | 'failed'; location?: string; verified?: boolean; error?: string }
/**
 * A `failed` result whose `error` starts with this was caused by reading the source (the card),
 * not by the destination: the importer records the file as `failed` / `read_error`.
 */
export const READ_ERROR_PREFIX = 'read error: ';
export interface TestResult { ok: boolean; message: string; warning?: string }
export interface ExportContext {
  jobId: number; volume: { id: string; label?: string; nickname?: string }; workDir: string; bytesTotal: number; wantSha1: boolean;
  cancelled(): boolean; progress(bytes: number, currentFile?: string): void; log(level: 'info' | 'warn' | 'error', line: string): void;
  render(template: string, file: MediaFile): string; tokenContext(file: MediaFile): TokenContext;
  /**
   * The worker's time zone: the IANA name in its `TZ` (e.g. `Europe/London`), or undefined when
   * `TZ` is unset, which means the process zone. A file's `taken` (and `taken_at`) is the capture
   * wall clock with no zone, and `tokenContext(file).imported` is the job's start as a wall clock
   * in this zone: an exporter whose destination wants an instant (Immich's `fileCreatedAt`) reads
   * them in `tz`. `mtime` is already an instant (epoch ms). Templates need nothing from it:
   * `render()` shows capture times as written and `{mtime}` in this zone.
   */
  tz?: string;
}
export interface Exporter { validate(ctx?: Pick<ExportContext, 'bytesTotal'>): Promise<string[]>; test?(): Promise<TestResult>; export(files: MediaFile[], ctx: ExportContext): AsyncIterable<FileResult> }
export interface ExporterType<C extends z.ZodType = z.ZodType> { pluginKind: 'exporter'; typeId: string; displayName: string; config: C; producesLocalCopy?: boolean; supportsTest?: boolean; create(instanceId: string, config: z.infer<C>): Exporter }
export interface Transformer { transform(files: MediaFile[], ctx: ExportContext): AsyncIterable<MediaFile> }
export interface TransformerType<C extends z.ZodType = z.ZodType> { pluginKind: 'transformer'; typeId: string; displayName: string; config: C; create(instanceId: string, config: z.infer<C>): Transformer }
export interface NotifyMessage { event: NotifyEvent; title: string; body: string; url?: string; priority: 'default' | 'high' }
export interface Notifier { validate(): Promise<string[]>; test(): Promise<TestResult>; send(msg: NotifyMessage): Promise<void> }
export interface NotifierType<C extends z.ZodType = z.ZodType> { pluginKind: 'notifier'; typeId: string; displayName: string; config: C; create(instanceId: string, config: z.infer<C>): Notifier }
export type PluginType = ExporterType | TransformerType | NotifierType;
export type PluginKind = 'exporter' | 'transformer' | 'notifier';
/** A plugin file that failed to load, or a type whose config schema cannot be described. */
export interface PluginLoadError { file: string; error: string }
/** A plugin type as the worker's `GET /plugins` describes it; `schema` is its config's input JSON Schema, secret fields marked `secret: true`. */
export interface PluginDescription { kind: PluginKind; typeId: string; displayName: string; schema: Record<string, unknown>; producesLocalCopy: boolean; supportsTest: boolean; builtin: boolean }

function isPluginOfKind(x: unknown, kind: string): boolean {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const o = x as Record<string, unknown>;
  const config = o.config as { safeParse?: unknown } | null | undefined;
  return o.pluginKind === kind
    && typeof o.typeId === 'string'
    && typeof o.displayName === 'string'
    && typeof config === 'object' && config !== null && typeof config.safeParse === 'function'
    && typeof o.create === 'function';
}
export function isExporterType(x: unknown): x is ExporterType { return isPluginOfKind(x, 'exporter'); }
export function isTransformerType(x: unknown): x is TransformerType { return isPluginOfKind(x, 'transformer'); }
export function isNotifierType(x: unknown): x is NotifierType { return isPluginOfKind(x, 'notifier'); }

/**
 * `settling`: a drop folder whose fingerprint has not held for `drop_settle_s` yet: shown
 * `detected` with "Settling…", not gated. `revision`: a drop folder's fingerprint text
 * (`revisionOf`); a change on a `done` device re-admits it.
 */
export interface DeviceInfo { id: string; sourceKind: 'block' | 'ptp' | 'fake' | 'drop' | 'upload'; devPath?: string; port?: string; label?: string; vendor?: string; model?: string; fstype?: string; size?: number; uuid?: string; busy?: boolean; settling?: true; revision?: string }
/** `xxh128`: 32 lower-case hex, an upload manifest's content hash (the dedupe resolves it to the key it was imported under). */
export interface SourceFile { relpath: string; size: number; mtime: number; readError?: string; xxh128?: string }
/** A file `materializeMany` was given (the same object), with its local path or why it could not be read. */
export type Materialized = { file: SourceFile; path: string } | { file: SourceFile; error: string };
/**
 * `materializeMany`, when a session has it, takes every file at once so a camera can download them
 * in batches; results may come in any order, and the next batch starts only when the consumer asks
 * for more, so one that stops iterating (a cancel) stops between batches.
 *
 * `kind`: set by the sources that are neither a mount nor a camera; the scan then walks the whole
 * volume whatever `require_dcim` says, and the download phase is labelled `receiving` for an upload.
 */
export interface SourceSession { volumeId: string; root?: string; kind?: 'drop' | 'upload'; hasDcim(): Promise<boolean>; list(): AsyncIterable<SourceFile>; materialize(f: SourceFile, workDir: string): Promise<string>; materializeMany?(files: SourceFile[], workDir: string): AsyncIterable<Materialized>; close(): Promise<void> }
export interface Source { kind: 'block' | 'ptp' | 'fake' | 'drop' | 'upload'; poll(): Promise<DeviceInfo[]>; open(dev: DeviceInfo): Promise<SourceSession> }

/** What a device shows when its camera cannot be claimed (spec: Sources). */
export const CAMERA_BUSY_MESSAGE = 'Camera busy or locked';

/** PTP: camera claimed by another process, or locked. */
export class BusyError extends Error {
  constructor(message = CAMERA_BUSY_MESSAGE) {
    super(message);
    this.name = 'BusyError';
  }
}
