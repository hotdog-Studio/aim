import { createHash } from 'node:crypto';
import type { EarlierResult, ExportContext, MediaFile } from '@aim/core/plugins';
import { instantOf } from './immich.ts';

/**
 * The job manifest (R592): one JSON document a webhook receives, a script reads on stdin and the manifest exporter writes. Keys are
 * snake_case like the API's, times are ISO-8601, and a change of shape bumps `schema_version`.
 */
export interface ManifestLocation {
  exporter_id: string;
  status: EarlierResult['status'];
  location?: string;
  verified?: boolean;
}

export interface ManifestFile {
  relpath: string;
  size: number;
  /** The file's modification time, an ISO-8601 instant. */
  mtime: string;
  /** The capture time as the camera wrote it: a wall clock with no zone. */
  taken_at?: string;
  kind: MediaFile['kind'];
  /** Set on a file a transform derived from another (R127): its variant and the relpath it derives from. */
  variant?: string;
  derived_from?: string;
  hashes: { xxh128?: string; sha1?: string };
  /** What the instances that ran before this one reported for the file, in the order they ran. */
  locations: ManifestLocation[];
}

export interface JobManifest {
  schema_version: 1;
  /** Set on the sample the Test button sends. */
  test?: true;
  job: {
    id: number;
    volume_id: string;
    card: string;
    nickname?: string;
    started_at: string;
    host: string;
    app_version: string;
    idempotency_key: string;
  };
  files: ManifestFile[];
}

/** A file's name in the idempotency key, in a manifest and in a script's per-file lines: its relpath, then `/variant` for a derived file. */
export const nameOf = (file: Pick<MediaFile, 'relpath' | 'variant'>): string => (file.variant === undefined ? file.relpath : `${file.relpath}/${file.variant}`);

/**
 * UTF-16 code-unit order, the order of a plain `.sort()`. Not `localeCompare`: the idempotency key must give the same bytes under every
 * locale and ICU build.
 */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * The hex SHA-256 of `<job id>\n` and the sorted `relpath[/variant]` list joined by `\n` (R593): the same job and file list give the
 * same key, however the files are ordered, so a receiver can answer a repeat with 208 or 409.
 */
export function idempotencyKey(jobId: number, files: ReadonlyArray<Pick<MediaFile, 'relpath' | 'variant'>>): string {
  const names = files.map((file) => nameOf(file)).sort(compareCodeUnits);
  return createHash('sha256').update(`${jobId}\n${names.join('\n')}`).digest('hex');
}

function locationOf(result: EarlierResult): ManifestLocation {
  return {
    exporter_id: result.exporter_id,
    status: result.status,
    ...(result.location === undefined ? {} : { location: result.location }),
    ...(result.verified === undefined ? {} : { verified: result.verified }),
  };
}

function entryOf(file: MediaFile, earlier: readonly EarlierResult[]): ManifestFile {
  const hashes: ManifestFile['hashes'] = {};
  if (file.checksum !== undefined) hashes.xxh128 = file.checksum;
  if (file.sha1 !== undefined) hashes.sha1 = file.sha1;
  return {
    relpath: file.relpath,
    size: file.size,
    mtime: new Date(file.mtime).toISOString(),
    ...(file.taken_at === undefined ? {} : { taken_at: file.taken_at }),
    kind: file.kind,
    ...(file.variant === undefined ? {} : { variant: file.variant }),
    ...(file.derivedFrom === undefined ? {} : { derived_from: file.derivedFrom }),
    hashes,
    locations: earlier.map((result) => locationOf(result)),
  };
}

/**
 * The manifest of `files` as `ctx`'s job: one entry per file and per derived variant, in the order given, each with the results of
 * the instances before this one (`ctx.earlierResults`). The job start is the importer's wall clock read in the worker's zone.
 */
export function buildManifest(files: readonly MediaFile[], ctx: ExportContext): JobManifest {
  const first = files[0];
  const tokens = first === undefined ? undefined : ctx.tokenContext(first);
  const { volume } = ctx;
  return {
    schema_version: 1,
    job: {
      id: ctx.jobId,
      volume_id: volume.id,
      card: tokens?.card ?? volume.nickname ?? volume.label ?? volume.id,
      ...(volume.nickname === undefined ? {} : { nickname: volume.nickname }),
      started_at: new Date(tokens === undefined ? Date.now() : instantOf(tokens.imported, ctx.tz)).toISOString(),
      host: ctx.host,
      app_version: ctx.appVersion,
      idempotency_key: idempotencyKey(ctx.jobId, files),
    },
    files: files.map((file) => entryOf(file, ctx.earlierResults(file))),
  };
}

/** The manifest the Test button sends: job 0, flagged `test`, two sample files, one of them with an earlier destination's result. */
export function sampleManifest(): JobManifest {
  const taken = '2026-01-01T12:00:00';
  const mtime = Date.UTC(2026, 0, 1, 12, 0, 0);
  const files: ManifestFile[] = [
    {
      relpath: 'DCIM/100AIM/AIM00001.JPG',
      size: 1_048_576,
      mtime: new Date(mtime).toISOString(),
      taken_at: taken,
      kind: 'photo',
      hashes: { xxh128: '0123456789abcdef0123456789abcdef', sha1: '0123456789abcdef0123456789abcdef01234567' },
      locations: [{ exporter_id: 'sample-folder', status: 'done', location: '/photos/2026/2026-01-01/AIM00001.JPG', verified: true }],
    },
    { relpath: 'DCIM/100AIM/AIM00002.MP4', size: 52_428_800, mtime: new Date(mtime).toISOString(), taken_at: taken, kind: 'video', hashes: {}, locations: [] },
  ];
  return {
    schema_version: 1,
    test: true,
    job: {
      id: 0,
      volume_id: 'sample-card',
      card: 'Sample card',
      started_at: new Date(mtime).toISOString(),
      host: 'aim',
      app_version: 'test',
      idempotency_key: idempotencyKey(0, files),
    },
    files,
  };
}
