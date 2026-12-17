import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { FolderLayoutSchema, cardRootFor, keepsCardTree, refineLayout, resolvePath, resolveSupportPath, validateLayout } from '@aim/core/layout';
import type { MediaKind } from '@aim/core/media';
import { formatBytes } from '@aim/core/notifications';
import { currentPlatform, defaultImportRoot } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { ExportContext, ExporterType, FileResult, MediaFile, SidecarBesideRequest, SidecarPlacement, SourceConfigProblem, TestResult } from '@aim/core/plugins';
import type { ExporterInstance } from '@aim/core/settings';
import { messageOf } from '../errors.ts';
import { underConfigDir } from '../fsdirs.ts';
import { freeBytes, isMountpoint, renameRetry } from '../fsutil.ts';
import { hashFile, hashingCopy, hashingLink, isDestinationTaken, isLinkRefused, isSourceError, markSourceError, partPathFor } from '../hash.ts';
import type { CopyHashes, CopyOptions, LinkOptions } from '../hash.ts';
import { dedupeRoots, rootKey } from '../root-compare.ts';
import { isEssentialSidecar } from '../scan-pairing.ts';
import { ClaimKeys, DestinationClaims, foldCase } from './claims.ts';
import { writeProofs } from './folder-ascmhl.ts';
import type { ProofFile } from './folder-ascmhl.ts';
import { sidecarFolderSegments } from './sidecar-beside.ts';
import { SIDECAR_SUFFIXES, collisionSuffix, firstPresent, sidecarName, sidecarSources, suffixOfCopy } from './sidecar-paths.ts';

// The templates' syntax is checked here, so Settings and a card's override refuse one that cannot render.
export const FolderConfigSchema = FolderLayoutSchema.extend({
  root: z.string().default(() => defaultImportRoot(process.env)).meta({ widget: 'dir' }),
  videos_root: z.string().optional().meta({ widget: 'dir' }),
  audio_root: z.string().optional().meta({ widget: 'dir' }),
  create_root: z.boolean().default(true),
  require_mountpoint: z.boolean().default(false),
  // A job-start refusal floor, not a warning (D21); the low-disk alert has its own fixed threshold.
  min_free_gb: z.number().min(0).default(0).meta({
    title: 'Refuse below (GB free)',
    description: 'A job that would start with less free space than this, or than its own size, is refused. 0 checks the job size only.',
  }),
  collision: z.enum(['suffix', 'skip', 'overwrite']).default('suffix'),
  verify: z.enum(['off', 'stream', 'reread']).default('stream'),
  write_manifest: z.boolean().default(false),
  // An ASC MHL generation in the destination's `ascmhl/` folder after each job, listing the files that landed (the clips and support files verified; a sidecar copy as it is on disk). Turns `verify` on.
  asc_mhl: z.boolean().default(false),
  // Every file under the camera folders, not only the media and their sidecars: the card's support files too (R482). Implies `sidecars`.
  copy_all_files: z.boolean().default(false),
}).superRefine(refineLayout);
export type FolderConfig = z.infer<typeof FolderConfigSchema>;

export const FOLDER_TYPE = 'folder';
/** The Media server type copies through the Folder exporter's code, into roots of the same three fields (`media-server.ts`). */
const MEDIA_SERVER_TYPE = 'media_server';
const MANIFEST = '.aim-manifest.xxh128';
/** Where the name starts on a manifest line: 32 hex digits and two spaces. */
const MANIFEST_NAME_AT = 34;
const GB = 1e9;
/** A policy skip leaves the file retryable and out of the dedupe index (R39). */
export const SKIP_COLLISION_ERROR = 'A different file already has this name (collision: skip)';
/** Copies of one file whose final name was taken on disk meanwhile, before it fails. */
const PLACE_ATTEMPTS = 3;

/** `_n` before the extension of the last path segment: '/x/DSC.ARW' → '/x/DSC_1.ARW'. */
export function withSuffix(p: string, n: number): string {
  const nameStart = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1;
  const dot = p.lastIndexOf('.');
  const cut = dot > nameStart ? dot : p.length;
  return `${p.slice(0, cut)}_${n}${p.slice(cut)}`;
}

const isNotFound = (err: unknown): boolean => (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

async function statOrUndefined(p: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.stat(p);
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

const optionalRoot = (value: string | undefined): string | undefined => (value === undefined || value.trim() === '' ? undefined : value);

/** The Card mirror preset copies a card's tree whole under one root: the kind roots do not apply. */
const isCardMirror = (cfg: Pick<FolderConfig, 'preset'>): boolean => cfg.preset === 'card_mirror';

/** Whether sidecars are copied beside every clip: the `sidecars` option, or `copy_all_files`, which copies the whole tree. */
const copiesSidecars = (cfg: Pick<FolderConfig, 'sidecars' | 'copy_all_files'>): boolean => cfg.sidecars || cfg.copy_all_files;

/** Where a kind of file goes: its own root when one is set (the Card mirror preset has none), else `root`. */
function rootFor(cfg: FolderConfig, kind: MediaKind): string {
  if (isCardMirror(cfg)) return cfg.root;
  if (kind === 'video') return optionalRoot(cfg.videos_root) ?? cfg.root;
  if (kind === 'audio') return optionalRoot(cfg.audio_root) ?? cfg.root;
  return cfg.root;
}

/** The roots in use, each once and `root` first; the videos root and the audio root only when they differ from the roots before (`rootKey`: on Windows `D:\Photos` and `d:/photos/` are one). */
function labelledRoots(cfg: FolderConfig, platform: Platform = currentPlatform()): Array<{ root: string; label?: 'videos' | 'audio' }> {
  const seen = new Set([rootKey(cfg.root, platform)]);
  const extra: Array<{ root: string; label: 'videos' | 'audio' }> = [];
  for (const [kind, label] of [['video', 'videos'], ['audio', 'audio']] as const) {
    const root = rootFor(cfg, kind);
    if (seen.has(rootKey(root, platform))) continue;
    seen.add(rootKey(root, platform));
    extra.push({ root, label });
  }
  return [{ root: cfg.root }, ...extra];
}

export const rootsOf = (cfg: FolderConfig, platform: Platform = currentPlatform()): string[] => labelledRoots(cfg, platform).map((r) => r.root);

/** What a root under the config folder is told (D12, C3-08): the files beside `aim.db` and `scripts/` are AIM's own. */
export const CONFIG_DIR_REFUSED = "Must not be inside AIM's config folder (AIM_CONFIG_DIR), which holds the database, the settings and the scripts";

const insideConfigDir = (root: string): boolean => underConfigDir(path.resolve(root), process.env);

/**
 * Save-time check of a Folder-shaped config (the Folder and Media server types, D12): `root`, `videos_root` and `audio_root` are
 * not the config folder or inside it. The roots policy (`AIM_ALLOWED_ROOTS`) is not asked of them. Each field is judged on its own.
 */
export function rootFieldProblems(cfg: Pick<FolderConfig, 'root' | 'videos_root' | 'audio_root'>): SourceConfigProblem[] {
  const fields = [['root', cfg.root], ['videos_root', optionalRoot(cfg.videos_root)], ['audio_root', optionalRoot(cfg.audio_root)]] as const;
  return fields.flatMap(([field, value]) => (value !== undefined && insideConfigDir(value) ? [{ path: field, message: CONFIG_DIR_REFUSED }] : []));
}

/**
 * The roots (videos and audio roots included) of the enabled Folder and Media server instances, each once: both write `.part` files
 * there, which the start-up sweep removes after a crash (C3-04). A config that does not parse as a Folder config has none.
 */
export function folderRoots(instances: ExporterInstance[], platform: Platform = currentPlatform()): string[] {
  const roots = instances
    .filter((i) => i.enabled && (i.type === FOLDER_TYPE || i.type === MEDIA_SERVER_TYPE))
    .flatMap((i) => {
      const parsed = FolderConfigSchema.safeParse(i.config);
      return parsed.success ? rootsOf(parsed.data, platform) : [];
    });
  return dedupeRoots(roots, platform);
}

/**
 * The folder one card's files of a job start from for this instance: `<root>/<import_date> <card>` under the Card mirror
 * preset (any layout whose folder template holds `{card_path}` and whose tokens above it are the same for every file of
 * the card: `{card}`, `{import_date}`, ...), else the root the file's kind goes to (a date or the camera above
 * `{card_path}` follows each file, so there is no one folder for the card). The ASC MHL history of a mirrored card sits
 * here (Task 97b). `file` is any file of the card in the job (it only supplies the card and the job's import date).
 */
export function cardRootOf(cfg: FolderConfig, ctx: Pick<ExportContext, 'tokenContext'>, file: MediaFile): string {
  return path.resolve(rootFor(cfg, file.kind), cardRootFor('/', cfg, ctx.tokenContext(file)).slice(1));
}

/**
 * "Root is not a mountpoint" when `required` and `root` is not one: on Linux and macOS the device test, on Windows a drive other than
 * the system drive or a UNC share (`isMountpoint`, design 5.3).
 */
export async function mountpointProblem(
  root: string,
  required: boolean,
  platform: Platform = currentPlatform(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  return required && !(await isMountpoint(root, platform, env)) ? `Root is not a mountpoint: ${root}` : undefined;
}

/** Why `root` cannot take files, or undefined. A missing root is created when `create_root` is on. */
async function rootProblem(root: string, cfg: FolderConfig): Promise<string | undefined> {
  // Before anything is created or written there: job start and Test arrive here too (D12).
  if (insideConfigDir(root)) return CONFIG_DIR_REFUSED;
  try {
    const st = await statOrUndefined(root);
    if (st === undefined) {
      if (!cfg.create_root) return `Root does not exist: ${root}`;
      await fs.promises.mkdir(root, { recursive: true });
    } else if (!st.isDirectory()) {
      return `Root is not a directory: ${root}`;
    }
    return await mountpointProblem(root, cfg.require_mountpoint);
  } catch (err) {
    return `Cannot use root ${root}: ${messageOf(err)}`;
  }
}

async function spaceProblem(root: string, need: number): Promise<string | undefined> {
  try {
    const free = await freeBytes(root);
    return free < need ? `Not enough free space: need ${formatBytes(need)}, ${formatBytes(free)} free` : undefined;
  } catch (err) {
    return `Cannot read the free space of ${root}: ${messageOf(err)}`;
  }
}

async function validateFolder(cfg: FolderConfig, ctx?: Pick<ExportContext, 'bytesTotal'>): Promise<string[]> {
  const need = Math.max(cfg.min_free_gb * GB, ctx?.bytesTotal ?? 0);
  const problems = await Promise.all(
    rootsOf(cfg).map(async (root) => (await rootProblem(root, cfg)) ?? (await spaceProblem(root, need))),
  );
  return [...validateLayout(cfg), ...problems.filter((p) => p !== undefined)];
}

async function writeProbe(root: string): Promise<string | undefined> {
  const probe = path.join(root, `.aim-write-test-${randomUUID()}`);
  try {
    await fs.promises.writeFile(probe, 'aim');
    await fs.promises.unlink(probe);
    return undefined;
  } catch (err) {
    return `Cannot write to ${root}: ${messageOf(err)}`;
  }
}

type RootTest = { ok: false; message: string } | { ok: true; free: string };

/** Writes and removes a probe file, then reads the free space. */
async function testRoot(root: string, cfg: FolderConfig): Promise<RootTest> {
  const problem = (await rootProblem(root, cfg)) ?? (await writeProbe(root));
  if (problem !== undefined) return { ok: false, message: problem };
  try {
    return { ok: true, free: formatBytes(await freeBytes(root)) };
  } catch (err) {
    return { ok: false, message: `Cannot read the free space of ${root}: ${messageOf(err)}` };
  }
}

async function testFolder(cfg: FolderConfig): Promise<TestResult> {
  const roots = labelledRoots(cfg);
  const outcomes = await Promise.all(roots.map(({ root }) => testRoot(root, cfg)));
  const free: string[] = [];
  for (const outcome of outcomes) {
    if (!outcome.ok) return { ok: false, message: outcome.message };
    free.push(outcome.free);
  }
  const named = roots.flatMap(({ label }, i) => (label === undefined ? [] : [`${label}: ${free[i]} free`]));
  const rest = named.length > 0 ? ` (${named.join(', ')})` : '';
  return { ok: true, message: `Writable, ${free[0]} free${rest}` };
}

/**
 * Writes `text` to a `.part` beside `file` (named as copies are, so a crash's leftover is swept at
 * the next start) and renames it over `file`: a reader, or a crash, sees the old text or the new,
 * never part of it.
 */
async function replaceFile(file: string, text: string): Promise<void> {
  const part = partPathFor(file);
  try {
    await fs.promises.writeFile(part, text, { flag: 'wx' });
    await renameRetry(part, file);
  } catch (err) {
    await fs.promises.rm(part, { force: true });
    throw err;
  }
}

/** Replaces any line for the same name when the file replaced an older one, so `xxhsum -c` stays clean. */
async function addManifestLine(dest: string, xxh128: string, replacing: boolean): Promise<void> {
  const manifest = path.join(path.dirname(dest), MANIFEST);
  const name = path.basename(dest);
  const line = `${xxh128}  ${name}\n`;
  if (!replacing) {
    await fs.promises.appendFile(manifest, line);
    return;
  }
  const old = await fs.promises.readFile(manifest, 'utf8').catch((err: unknown) => {
    if (isNotFound(err)) return '';
    throw err;
  });
  const kept = old.split('\n').filter((l) => l !== '' && l.slice(MANIFEST_NAME_AT) !== name);
  await replaceFile(manifest, kept.map((l) => `${l}\n`).join('') + line);
}

/**
 * Copies the sidecar at `from` to `to` with its own time. `verify` (an essential file under a verifying exporter): the
 * copy is read back before it takes its name and must hash as the stream did, else it never reaches `to`. `placed` is false for a
 * copy a retry found already there: this run placed nothing (D1, R745).
 */
async function copySidecarFrom(from: string, to: string, how: SidecarHow, linked?: Removal[]): Promise<{ path: string; placed: boolean; xxh128?: string }> {
  const st = await fs.promises.stat(from);
  const dest = await sidecarTarget(to, st.size, how);
  // A retry leaves a copy that landed the first time as it is.
  if (dest.present) return { path: dest.path, placed: false };
  // The sidecar's own folder on the card (a layout that keeps the card's tree) may not be there yet; made only now that
  // the source exists, so a sidecar found nowhere leaves no empty folder.
  await fs.promises.mkdir(path.dirname(dest.path), { recursive: true });
  const check: CopyOptions['verify'] = how.verify
    ? async (part, hashes) => {
        if ((await hashFile(part)).xxh128 !== hashes.xxh128) throw new ChecksumMismatchError();
      }
    : undefined;
  const expect = how.link ? { size: st.size, mtime: Math.round(st.mtimeMs) } : undefined;
  const placed = await placeFile(from, dest.path, { mtime: st.mtimeMs, place: how.place, verify: check }, expect);
  // Linked into place: its source name goes with the clip's, once the clip's export has succeeded (`removeSources`).
  if (placed.linked) linked?.push({ name: from, dest: dest.path, size: st.size, mtime: Math.round(st.mtimeMs) });
  return { path: dest.path, placed: true, xxh128: placed.hashes.xxh128 };
}

/**
 * Takes `from` to `to`: linked into place (`hashingLink`, R706) when `expect` is given (the size and mtime the file was read at), else
 * copied. A link that is refused for any reason (another file system, no hard links, no permission, a source that changed) touched
 * nothing and becomes the copy. A linked file keeps its source name until the caller removes it.
 */
async function placeFile(from: string, to: string, options: CopyOptions, expect: LinkOptions['expect']): Promise<Placed> {
  if (expect !== undefined) {
    try {
      return { hashes: await hashingLink(from, to, { ...options, expect }), linked: true };
    } catch (err) {
      if (!isLinkRefused(err)) throw err;
    }
  }
  return { hashes: await hashingCopy(from, to, options), linked: false };
}

/**
 * What `removal.name` is now, against the file that was linked into `removal.dest`: `held` when it is that file, still as the job read it
 * (the same inode on the same device, and the size and mtime of the name are those the job read); `changed` when it is that very inode but
 * its size or time moved, so it was rewritten in place after the link (R799) and the destination, which shares it, holds other bytes than the
 * job read; for a file system that reports no inode a moved size or time is `changed` as well (R873); `other` for a name that is another
 * file, is gone, or whose destination cannot be examined.
 */
async function linkState({ name, dest, size, mtime }: Removal): Promise<'held' | 'changed' | 'other'> {
  try {
    // Bigints: an inode or device number above 2^53 (inode64 XFS, NFS) would otherwise round to its neighbour (R730).
    const [held, linked] = await Promise.all([fs.promises.lstat(name, { bigint: true }), fs.promises.lstat(dest, { bigint: true })]);
    // The job's row holds `size` and `Math.round(mtimeMs)` of a plain stat; compare against exactly that, not a bigint's approximation of it.
    const plain = await fs.promises.lstat(name);
    const asRead = plain.size === size && Math.round(plain.mtimeMs) === mtime;
    if (held.ino > 0n && linked.ino > 0n) {
      if (held.ino !== linked.ino || held.dev !== linked.dev) return 'other';
      return asRead ? 'held' : 'changed';
    }
    // No inode: nothing tells a rewritten file from another one under the name, so a moved size or time fails the file too (R873).
    return asRead ? 'held' : 'changed';
  } catch {
    return 'other';
  }
}

/** Whether `a` and `b` are one inode on one device; false when either is missing or the file system reports no inode. */
async function sharesInode(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([fs.promises.lstat(a, { bigint: true }), fs.promises.lstat(b, { bigint: true })]);
    return x.ino > 0n && y.ino > 0n && x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/** The file in the drop folder changed while its link was being turned into a copy: the copy is not what the job read. */
class LinkChangedError extends Error {
  constructor(name: string) {
    super(`${name} changed in the drop folder while it was being exported; it stays there`);
    this.name = 'LinkChangedError';
  }
}

/** Names that changed in the drop folder after they were linked: the first one's message for the file's error, and every destination they share. */
interface Changed {
  readonly message: string;
  readonly dests: readonly string[];
}

/** The first message of `found`, with the destinations of all of them; undefined when none changed. */
function mergeChanged(...found: Array<Changed | undefined>): Changed | undefined {
  const some = found.filter((c): c is Changed => c !== undefined);
  const [first] = some;
  return first === undefined ? undefined : { message: first.message, dests: some.flatMap((c) => c.dests) };
}

/**
 * Replaces `link.dest`, a hard link to a drop-folder name that stays, by a copy of its own: the standard copy (hashed, fsynced, with the
 * file's time) to a hidden `.part` beside it, which takes `dest`'s name by rename; a failure removes the `.part` and leaves `dest` as it was.
 * The link shares its inode with the drop file, so a rewrite of that file in place while this copy runs would be copied silently: the copy
 * must still be the file the job read, by its checksum when the link step recorded one (and its size), else by size and time. If it is not,
 * nothing is replaced and a `LinkChangedError` says so.
 */
async function detachLink(link: Removal): Promise<void> {
  await hashingCopy(link.dest, link.dest, {
    place: 'replace',
    mtime: link.mtime,
    verify: async (part, hashes) => {
      const [made, shared] = await Promise.all([fs.promises.stat(part), fs.promises.stat(link.dest)]);
      const same = link.xxh128 === undefined ? Math.round(shared.mtimeMs) === link.mtime : hashes.xxh128 === link.xxh128;
      if (!same || made.size !== link.size) throw new LinkChangedError(path.basename(link.name));
    },
  });
}

/**
 * A drop-folder name to remove once a linked file's export has succeeded (R706): `dest` is where the same file now is, and `size` and
 * `mtime` (epoch ms, rounded) are what the job read, for a file system that reports no inode.
 */
interface Removal {
  readonly name: string;
  readonly dest: string;
  readonly size: number;
  readonly mtime: number;
  /** The XXH3-128 the link step recorded for the clip; a sidecar has none (R797). */
  readonly xxh128?: string;
}

/** What `placeFile` did: the hashes, and whether the file was linked into place (its source name still to be removed) rather than copied. */
interface Placed {
  readonly hashes: CopyHashes;
  readonly linked: boolean;
}

/** How one sidecar is copied: how it takes its name, whether it is read back, and whether a retry is leaving what landed. */
interface SidecarHow {
  readonly place: CopyOptions['place'];
  readonly verify: boolean;
  readonly again: boolean;
  /** An essential file (a P2 audio channel) takes the next free `_n` when its name is held by a file of another size (M9). */
  readonly essential: boolean;
  /** The sidecar is linked into place, as its clip was (Task 138, R706); a copy otherwise. */
  readonly link: boolean;
  /** Claims a name in the process registry (`DestinationClaims.claimShared`): false when another import running now holds it (R791). */
  readonly claim: (name: string) => boolean;
  /** Whether an earlier instance of this job (it has ended) claimed a name: a replacing copy never writes over what it placed (R794 3). */
  readonly earlier: (name: string) => boolean;
}

/** Where a sidecar of `size` bytes goes, and whether it is there already (a retry finds a copy that landed). */
type SidecarTarget = { path: string; present: boolean };

/**
 * The name a sidecar takes (M9). A free name, or one a replacing copy overwrites, as it is. A name held by a file of another
 * size: for an essential file the clip's `_n` fallback (`firstFreeSidecarName`), else an error naming the file. Held by a
 * file of the same size, a retry leaves it, and a first copy is refused: it may be another card's. A name another import running now
 * holds (its clip, or a sidecar it placed and recorded) is never written, replacing or not, until that import has ended (R791): an
 * essential file takes `_n`, any other is refused. Nor does a replacing copy write over a name an earlier instance of the same job claimed
 * (a card sidecar it placed and recorded, R794 3): the same two outcomes.
 */
async function sidecarTarget(to: string, size: number, how: SidecarHow): Promise<SidecarTarget> {
  // Asked before the claim, which takes the name for this export.
  const placedEarlier = how.place === 'replace' && how.earlier(to);
  if (!how.claim(to)) {
    if (!how.essential) throw new Error(`${path.basename(to)} is held by another import running now`);
    return firstFreeSidecarName(to, size, how, 1);
  }
  if (placedEarlier) {
    if (!how.essential) throw new Error(`${path.basename(to)} was placed by an earlier instance of this job; not overwritten`);
    return firstFreeSidecarName(to, size, how, 1);
  }
  const held = how.place === 'replace' ? undefined : await statOrUndefined(to);
  if (held === undefined) return { path: to, present: false };
  if (how.again && held.size === size) return { path: to, present: true };
  if (held.size === size) throw new Error(`${path.basename(to)} is already there; not overwritten`);
  if (!how.essential) throw new Error(`${path.basename(to)} already holds a different file`);
  return firstFreeSidecarName(to, size, how, 1);
}

/** `_1`, `_2`, …: the first name no other running import holds that is free, or (a retry) holds the copy that landed there before. */
async function firstFreeSidecarName(to: string, size: number, how: SidecarHow, n: number): Promise<SidecarTarget> {
  if (n > SIDECAR_SUFFIXES) throw new Error(`${path.basename(to)} and its _1 to _${SIDECAR_SUFFIXES} names already hold different files`);
  const candidate = withSuffix(to, n);
  if (!how.claim(candidate)) return firstFreeSidecarName(to, size, how, n + 1);
  const held = await statOrUndefined(candidate);
  if (held === undefined) return { path: candidate, present: false };
  if (how.again && held.size === size) return { path: candidate, present: true };
  return firstFreeSidecarName(to, size, how, n + 1);
}

/**
 * Places one card sidecar beside the copy of a clip an earlier job recorded (`ExporterType.placeSidecarBeside`, D52, R908, R909): in the folder the layout
 * gives that sidecar for that clip (`sidecarFolderSegments`, the card's own folder under `{card_path}`), under the name the in-job placement gives it, by the
 * in-job copy (`copySidecarFrom`: exclusive, so a name that is taken is refused and nothing is overwritten; read back and hashed). The name is claimed
 * for the job first (R791), and the claim stays with the job. The root is checked as an in-job copy checks it (`require_mountpoint`, `min_free_gb`, not
 * the config folder), and a job that was cancelled copies nothing. Rejects when it cannot place it.
 */
async function placeSidecarBesideFolder(cfg: FolderConfig, request: SidecarBesideRequest): Promise<SidecarPlacement> {
  const { clip, sidecar } = request;
  if (request.signal?.aborted === true) throw new Error('Cancelled');
  const root = rootFor(cfg, clip.kind);
  // The root guards of an in-job copy: the config folder, a root that is not a directory or not a mountpoint, too little free space. `create_root` does not
  // apply: the root holds the clip's copy, so a missing one is a problem, not a folder to make.
  const problem = (await rootProblem(root, { ...cfg, create_root: false })) ?? (await spaceProblem(root, cfg.min_free_gb * GB + sidecar.size));
  if (problem !== undefined) throw new Error(problem);
  const inside = path.relative(root, path.dirname(clip.location));
  if (inside.startsWith('..') || path.isAbsolute(inside)) throw new Error(`${clip.location} is not under the folder ${root}`);
  const folder = sidecarFolderSegments(cfg, clip, sidecar.relpath, inside === '' ? [] : inside.split(path.sep));
  const to = path.join(root, ...folder, sidecarName(clip.relpath, sidecar.relpath, path.basename(clip.location), suffixOfCopy(clip.relpath, clip.location)));
  const keys = new ClaimKeys();
  await keys.resolve(path.dirname(to));
  const claims = new DestinationClaims(keys.keyOf, request.signal);
  try {
    const essential = isEssentialSidecar(sidecar.relpath);
    const how: SidecarHow = { place: 'exclusive', verify: true, again: false, essential, link: false, claim: (name) => claims.claimShared(name), earlier: () => false };
    const placed = await copySidecarFrom(sidecar.path, to, how);
    return placed.xxh128 === undefined ? { location: placed.path } : { location: placed.path, xxh128: placed.xxh128 };
  } finally {
    claims.release();
  }
}

/** The result fields for the card sidecars an export placed: their relpaths and where each landed (`FileResult.sidecars`, `sidecarAt`; D1, R745, R869). */
function placementsOf(placed: ReadonlyMap<string, SidecarPlacement>): Pick<FileResult, 'sidecars' | 'sidecarAt'> {
  return placed.size > 0 ? { sidecars: [...placed.keys()], sidecarAt: Object.fromEntries(placed) } : {};
}

/** Fills in hashes the file does not carry yet; a known checksum is compared, never replaced. */
function fillHashes(file: MediaFile, hashes: CopyHashes): void {
  file.checksum ??= hashes.xxh128;
  if (hashes.sha1 !== undefined) file.sha1 ??= hashes.sha1;
}

class ChecksumMismatchError extends Error {
  constructor() {
    super('checksum mismatch');
    this.name = 'ChecksumMismatchError';
  }
}

/**
 * What is at a candidate destination: a path some export in the process claimed, nothing, the
 * same file, or something else (a collision).
 */
type Probe = { state: 'claimed' } | { state: 'free' } | { state: 'same'; verified: boolean } | { state: 'different' };

/** How a copy takes its final name, and whether its bytes count as job progress. */
interface CopyHow {
  readonly place: NonNullable<CopyOptions['place']>;
  readonly report: boolean;
  /** The size and mtime the file was read at when it is linked into place instead of copied (Task 138, R706): see `FolderExport.linkExpectation`. */
  readonly link: LinkOptions['expect'];
}

interface SidecarCopy {
  readonly file: MediaFile;
  /** Where the clip was read from for this copy: `file.path` before the copy moved it. */
  readonly src: string;
  readonly dest: string;
  /** The `_n` the clip's name got, if any. */
  readonly suffix: string;
  readonly place: CopyHow['place'];
  /** The clip was linked into place, so its sidecars are too (Task 138, R706). */
  readonly linked: boolean;
  /** Collects the source names of what was linked into place; they are removed once the whole export of the file has succeeded. */
  readonly removals: Removal[];
  /** Collects the card's sidecars this export placed at the destination, by relpath, with where each landed (`FileResult.sidecars`, D1, R745). */
  readonly placed: Map<string, SidecarPlacement>;
  /** The relpaths of card sidecars that were placed and then lost their name to a transform's sidecar (so they left `placed`): why a linked clip names them unplaced. */
  readonly tookName: Set<string>;
}

type CopyTarget = { kind: 'copy'; dest: string; replacing: boolean };
type Target = CopyTarget | { kind: 'present'; dest: string; verified: boolean } | { kind: 'occupied'; dest: string };

/** A free name takes the copy; a name that holds this very file is where the file already is. */
function freeOrSame(found: Probe, dest: string): Target | undefined {
  if (found.state === 'free') return { kind: 'copy', dest, replacing: false };
  if (found.state === 'same') return { kind: 'present', dest, verified: found.verified };
  return undefined;
}

/**
 * One `export()` call: claims each destination it picks in the process-wide registry (R38) and
 * remembers which roots were checked. `release()` gives the claims back when the call ends.
 */
class FolderExport {
  private readonly claims: DestinationClaims;
  /** The roots resolved through links, once each (R794 2); the claims' keys are built from them. */
  private readonly keys = new ClaimKeys();
  private readonly rootChecks = new Map<string, Promise<string | undefined>>();
  private readonly cfg: FolderConfig;
  private readonly ctx: ExportContext;
  private readonly sidecarCopies: Map<string, MediaFile> | undefined;
  /** The destinations a transform-made sidecar was placed at this run (case-folded and normalised, `foldCase`): a second file's sidecar of one name is left out. */
  private readonly derivedPlaced = new Set<string>();
  /** The destinations a CARD sidecar was placed at this run (case-folded and normalised): a later file's transform sidecar never overwrites one (R787). */
  private readonly cardPlaced = new Set<string>();

  /** `sidecarCopies`: where each sidecar that landed went (its destination, with its clip), for the ASC MHL generation. */
  constructor(cfg: FolderConfig, ctx: ExportContext, sidecarCopies?: Map<string, MediaFile>) {
    this.cfg = cfg;
    this.ctx = ctx;
    this.sidecarCopies = sidecarCopies;
    // Keyed by the job's signal, so what an earlier instance of the job placed is never replaced by this one (R789).
    this.claims = new DestinationClaims(this.keys.keyOf, ctx.signal);
  }

  release(): void {
    this.claims.release();
  }

  /** A sidecar's name, claimed for this job (R791): shared with the job's own sidecars, refused while another import holds it. */
  private readonly claimSidecar = (name: string): boolean => this.claims.claimShared(name);

  /** Whether an earlier instance of this job claimed a sidecar's name (R794 3). */
  private readonly claimedEarlier = (name: string): boolean => this.claims.claimedEarlierInJob(name);

  /** Never throws: any per-file error becomes a `failed` result; a source read error says so. */
  async exportFile(file: MediaFile): Promise<FileResult> {
    // No byte moved yet: the file is named from the start of its export to its recorded result, through the checks of the destination and of the source,
    // the folder and the claim, so a stop that waits for it can say which file it is finishing (D154).
    this.ctx.progress(0, file.relpath);
    try {
      return await this.place(file);
    } catch (err) {
      const message = messageOf(err);
      return { file, status: 'failed', error: isSourceError(err) ? READ_ERROR_PREFIX + message : message };
    }
  }

  private async place(file: MediaFile): Promise<FileResult> {
    const { root, dest } = this.destination(file);
    await this.keys.resolve(root);
    const problem = await this.checkRoot(root);
    if (problem !== undefined) return { file, status: 'failed', error: problem };
    return this.placeAt(file, dest, 1);
  }

  /** Picks the target for the rendered `dest` and acts on it; `attempt` counts copies whose name was taken. */
  private async placeAt(file: MediaFile, dest: string, attempt: number): Promise<FileResult> {
    const target = await this.target(file, dest);
    switch (target.kind) {
      case 'occupied':
        this.ctx.log('warn', `${file.relpath}: ${target.dest} already holds a different file; not copied (collision: skip)`);
        return { file, status: 'failed', error: SKIP_COLLISION_ERROR };
      case 'present': {
        // A retry finds the clip already there: its essential files that did not land the first time follow it now (R520).
        const src = file.path;
        // Before anything else: a destination that is still the drop file's inode (a first run left the link) becomes a copy of its own (R799).
        const changed = await this.detachFoundLink(file, src, target.dest);
        if (changed !== undefined) return { file, status: 'failed', location: target.dest, error: changed };
        // A hash match is this very file, so later instances read it there. A size-only match
        // (`verify: off`) may be another photo of that size: they keep reading the card's (R39).
        if (target.verified) file.path = target.dest;
        const placed = new Map<string, SidecarPlacement>();
        const lost = await this.copySidecars({ file, src, dest: target.dest, suffix: collisionSuffix(dest, target.dest), place: 'exclusive', linked: false, removals: [], placed, tookName: new Set() }, true);
        const sidecars = placementsOf(placed);
        if (lost !== undefined) return { file, status: 'failed', location: target.dest, error: lost, ...sidecars };
        return { file, status: 'skipped', location: target.dest, verified: target.verified, ...sidecars };
      }
      case 'copy':
        return this.copyOrMove(file, dest, target, attempt);
    }
  }

  /**
   * A file that took the target's name on disk during the copy is never replaced; the copy goes
   * to the next free name instead. Claims (case-folded, R789) rule that out inside the process, so
   * this is another process.
   */
  private async copyOrMove(file: MediaFile, dest: string, target: CopyTarget, attempt: number): Promise<FileResult> {
    try {
      return await this.copy(file, target.dest, target.replacing, attempt === 1, collisionSuffix(dest, target.dest));
    } catch (err) {
      if (!isDestinationTaken(err) || attempt >= PLACE_ATTEMPTS) throw err;
      this.ctx.log('warn', `${file.relpath}: ${target.dest} appeared during the copy; trying the next free name`);
      return this.placeAt(file, dest, attempt + 1);
    }
  }

  /** Native destination path: the layout is rendered under '/' and joined onto the configured root. */
  private destination(file: MediaFile, ext = path.posix.extname(file.relpath)): { root: string; dest: string } {
    // A support file goes to `root`: it is no video or audio, whatever its extension looks like.
    const root = file.support === true ? this.cfg.root : rootFor(this.cfg, file.kind);
    const tokens = this.ctx.tokenContext(file);
    // A support file keeps the card's own name, in the folder a media file of its date would get, then its folders on the card.
    const rel = file.support === true
      ? resolveSupportPath('/', this.cfg, tokens)
      : resolvePath('/', this.cfg, tokens, ext);
    return { root, dest: path.resolve(root, rel.slice(1)) };
  }

  /**
   * The folder a clip's sidecar lands in. Beside the clip, normally. A layout that keeps the card's tree (`{card_path}`)
   * puts it at its own folder on the card, so the maker's structure survives (P2 keeps its XML in CLIP, its proxy in PROXY).
   */
  private sidecarFolder(at: SidecarCopy, relpath: string): string {
    if (!keepsCardTree(this.cfg)) return path.dirname(at.dest);
    // The sidecar goes where its clip's kind and extension would put a file at its card path: a RAW clip's into the RAW subfolder (510).
    return path.dirname(this.destination({ ...at.file, relpath }, path.posix.extname(at.file.relpath)).dest);
  }

  private checkRoot(root: string): Promise<string | undefined> {
    let check = this.rootChecks.get(root);
    if (check === undefined) {
      check = rootProblem(root, this.cfg);
      this.rootChecks.set(root, check);
    }
    return check;
  }

  /**
   * `collision` governs only files that were on disk before the job; a path any export in the process
   * claimed (this job's own included: R16, R38), or a different file an earlier instance of this job
   * placed (R789), always takes `_n`. A target is claimed after the probe's last await and before it is
   * returned, so two exports never pick the same path.
   */
  private async target(file: MediaFile, dest: string): Promise<Target> {
    const found = await this.probe(file, dest);
    if (found.state === 'different' && this.cfg.collision === 'skip') return { kind: 'occupied', dest };
    const target: Target | undefined =
      found.state === 'different' && this.cfg.collision === 'overwrite'
        ? { kind: 'copy', dest, replacing: true }
        : freeOrSame(found, dest);
    if (target !== undefined && this.claims.tryClaim(dest)) return target;
    return this.firstFreeSuffix(file, dest);
  }

  /** `_n`, `_n+1`, …: the first unclaimed name that is free, or that already holds this very file. */
  private async firstFreeSuffix(file: MediaFile, dest: string, n = 1): Promise<Target> {
    const candidate = withSuffix(dest, n);
    const target = freeOrSame(await this.probe(file, candidate), candidate);
    if (target !== undefined && this.claims.tryClaim(candidate)) return target;
    return this.firstFreeSuffix(file, dest, n + 1);
  }

  /**
   * A path some export in the process claimed is never looked at. An existing file of the same
   * size is the same file by size alone when `verify` is off, otherwise only if the hashes match.
   * A different file that an earlier instance of this job placed is this job's, as a claim is (R789):
   * no `collision` rule applies to it, so an overwrite never removes a file a done row points at.
   */
  private async probe(file: MediaFile, candidate: string): Promise<Probe> {
    if (this.claims.isClaimed(candidate)) return { state: 'claimed' };
    const found = await this.probeDisk(file, candidate);
    return found.state === 'different' && this.claims.claimedEarlierInJob(candidate) ? { state: 'claimed' } : found;
  }

  /** What is on disk at `candidate`: nothing, the same file, or something else. */
  private async probeDisk(file: MediaFile, candidate: string): Promise<Probe> {
    const st = await statOrUndefined(candidate);
    if (st === undefined) return { state: 'free' };
    if (!st.isFile() || st.size !== file.size) return { state: 'different' };
    if (this.cfg.verify === 'off') return { state: 'same', verified: false };
    const source = await this.sourceChecksum(file);
    const existing = await hashFile(candidate);
    return existing.xxh128 === source ? { state: 'same', verified: true } : { state: 'different' };
  }

  /** The source's XXH3-128, read once per file (reused when an earlier step already set it). */
  private async sourceChecksum(file: MediaFile): Promise<string> {
    if (file.checksum !== undefined) return file.checksum;
    let hashes: CopyHashes;
    try {
      hashes = await hashFile(file.path, { sha1: this.ctx.wantSha1 });
    } catch (err) {
      // hashFile also reads destinations; only this call reads the source.
      markSourceError(err);
      throw err;
    }
    fillHashes(file, hashes);
    return hashes.xxh128;
  }

  /**
   * `report`: this copy's bytes count as job progress (false once an earlier copy of the file sent them). `suffix`: the
   * `_n` the name got because it was taken, which the clip's differently-named sidecars get too.
   */
  private async copy(file: MediaFile, dest: string, replacing: boolean, report: boolean, suffix: string): Promise<FileResult> {
    const src = file.path;
    const place = replacing ? 'replace' : 'exclusive';
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const { hashes, linked } = await this.copyVerified(file, src, dest, { place, report, link: await this.linkExpectation(file, dest) });
    fillHashes(file, hashes);
    file.path = dest;
    const removals: Removal[] = [];
    const clip: Removal = { name: src, dest, size: file.size, mtime: file.mtime, xxh128: hashes.xxh128 };
    const placed = new Map<string, SidecarPlacement>();
    const tookName = new Set<string>();
    let lost: string | undefined;
    try {
      lost = await this.copySidecars({ file, src, dest, suffix, place, linked, removals, placed, tookName });
      if (this.cfg.write_manifest) await this.writeManifest(dest, hashes.xxh128, replacing);
    } catch (err) {
      // The file is linked but its export did not finish: the drop name stays, so the destination must not keep sharing its file (R797).
      if (linked) await this.detachLinks([...removals, clip]);
      throw err;
    }
    const placedList = () => placementsOf(placed);
    // The clip is on disk but incomplete without its essential files: failed for this instance, and a retry copies them (R520).
    if (lost !== undefined) {
      if (linked) await this.detachLinks([...removals, clip]);
      return { file, status: 'failed', location: dest, error: lost, ...placedList() };
    }
    // Everything of this file's export has succeeded: only now does the drop folder lose the names it linked from (R706), unless a wanted card
    // sidecar of the clip was not placed: then none goes, as the step decides a clip and all its sidecars together (D48, D56).
    const unplaced = linked ? this.owedSidecars(file).filter((relpath) => !placed.has(relpath)).map((relpath) => this.unplacedWhy(file, relpath, tookName)) : [];
    const changed = await this.settleLinks(linked, clip, removals, unplaced);
    // A name that was rewritten in place after the link, or while its link was turned into a copy: the destination is not what the job read,
    // and the drop folder keeps the file (R797, R799). A sidecar that changed is not reported placed.
    if (changed !== undefined) {
      for (const [relpath, at] of placed) if (changed.dests.includes(at.location)) placed.delete(relpath);
      return { file, status: 'failed', location: dest, error: changed.message, ...placedList() };
    }
    return { file, status: 'done', location: dest, verified: this.cfg.verify !== 'off', ...placedList() };
  }

  /**
   * What becomes of the drop-folder names a clip and its sidecars were linked from once the export of the file has succeeded: they are removed
   * (`removeSources`), unless a card sidecar the clip was owed (`unplaced`: refused, failed, or replaced by a transform's sidecar at its name) is
   * not at the destination. Then no name is removed, whether the clip's or a sidecar's: the sidecar would stay alone in the drop folder, and the After import
   * step must judge the clip and all its sidecars together (D48, D56). The links become copies, as for a lost essential file. Returns what changed
   * in the drop folder meanwhile (R797, R799).
   */
  private async settleLinks(linked: boolean, clip: Removal, removals: readonly Removal[], unplaced: readonly string[]): Promise<Changed | undefined> {
    if (linked && unplaced.length > 0) {
      // Only a destination that still is the drop file: a sidecar's name a transform's sidecar replaced is another file already (D56, D57).
      const sharing: Removal[] = [];
      for (const link of [...removals, clip]) if ((await linkState(link)) !== 'other') sharing.push(link); // NOSONAR S9382 sequential
      const changed = await this.detachLinks(sharing);
      // A clip that changed in the drop folder meanwhile: the destination name this job linked is its own and goes, as `removeSources` does (R872).
      const clipChanged = changed?.dests.includes(clip.dest) === true;
      if (clipChanged) await fs.promises.unlink(clip.dest).catch(() => undefined);
      this.ctx.log(
        'info',
        `${path.basename(clip.name)}: ${unplaced.join('; ')}, so the clip stays in the drop folder with its sidecars; ${await this.linkOutcome(clip, clipChanged)}`,
      );
      return changed;
    }
    const removed = await this.removeSources(linked ? [clip, ...removals] : removals);
    return mergeChanged(removed.changed, await this.detachLinks(removed.shared));
  }

  /** One unplaced card sidecar of a linked clip, with the cause: a transform's sidecar took its name (taken out of the list by the stage, or written over the card's), else it was not copied (its own warning is above). */
  private unplacedWhy(file: MediaFile, relpath: string, tookName: ReadonlySet<string>): string {
    const taken = file.replacedSidecars?.includes(relpath) === true || tookName.has(relpath);
    return `its sidecar ${relpath} was not placed at the destination: ${taken ? "a transform's sidecar took its name" : 'it was not copied (see the warning above)'}`;
  }

  /** What became of the clip's destination name once its drop-folder name was kept: the line of `settleLinks`, said after the links were turned into copies. */
  private async linkOutcome(clip: Removal, clipChanged: boolean): Promise<string> {
    if (clipChanged) return 'the clip changed in the drop folder, so its destination name was removed and a Retry copies it again';
    if (await sharesInode(clip.name, clip.dest)) return 'the destination still shares its file with it (a copy of its own could not be made)';
    return 'the destination has a copy of its own';
  }

  /**
   * A Retry (or any later run) of a drop-folder file whose destination is still a hard link to the drop name, left by a first run whose
   * link was never turned into a copy (no space, say): the destination is given a file of its own now (R797's `detachLink`, verified
   * against the checksum the first run recorded, else the size and time), since the drop name may stay for a long time and a rewrite of it
   * in place would change the only copy. A drop name that changed meanwhile fails the file (its message is returned); any other failure
   * is a warning and leaves the link as it was. A destination that is a file of its own, or the very path being read (an earlier instance's
   * copy), is left alone.
   */
  private async detachFoundLink(file: MediaFile, src: string, dest: string): Promise<string | undefined> {
    if (this.ctx.source?.kind !== 'drop' || path.resolve(src) === path.resolve(dest) || !(await sharesInode(src, dest))) return undefined;
    try {
      await detachLink({ name: src, dest, size: file.size, mtime: file.mtime, xxh128: file.checksum });
      return undefined;
    } catch (err) {
      this.ctx.log('warn', `${path.basename(dest)} still shares its file with the drop folder's name: ${messageOf(err)}`);
      return err instanceof LinkChangedError ? err.message : undefined;
    }
  }

  /**
   * Whether the job's row of `file` has derived files (a proxy, a preview, a conversion) to export besides it, for any instance
   * (`source.derived`).
   */
  private hasDerivedFiles(file: MediaFile): boolean {
    return this.ctx.source?.derived?.has(file.fileRowId) === true;
  }

  /**
   * Gives each destination of a link whose drop-folder name stays a file of its own (R797): a link shares one inode with the name, and a
   * writer that rewrites the drop file in place (an FTP camera re-sending a reused name) would silently change the only copy. The copy is
   * made beside the destination and takes its name by rename, so a crash or a failure leaves the linked destination as it was. A copy
   * that fails (no space, say) is a warning and leaves the link (the file stays as it was reported); a file that was rewritten while it
   * was copied (`LinkChangedError`) is not: its message is returned, for the caller to fail the file, and its drop name stays.
   */
  private async detachLinks(links: readonly Removal[]): Promise<Changed | undefined> {
    const changed: Changed[] = [];
    for (const link of links) {
      try {
        await detachLink(link); // NOSONAR S9382 sequential: one copy at a time
      } catch (err) {
        if (err instanceof LinkChangedError) changed.push({ message: err.message, dests: [link.dest] });
        this.ctx.log('warn', `${path.basename(link.dest)} still shares its file with the drop folder's name: ${messageOf(err)}`);
      }
    }
    return mergeChanged(...changed);
  }

  /**
   * Removes the names a linked file had in the drop folder, one at a time: the clip's first (`links[0]`), then its sidecars' only once the
   * clip's name is gone, so a clip that stays never loses a sidecar name (a crash partway leaves at worst orphaned sidecar names, whose
   * bytes are at the destination). A name is removed only while it is still the file that was linked into place, as the job read it
   * (`linkState`): a sync tool may have renamed a newer version over it meanwhile, and a writer may have rewritten it in place (R799). A
   * name that is kept, or cannot be removed, leaves the file done, exported and verified, with its original in place for the after-import
   * step at the job's end: one `info` line. A name that was rewritten in place stays too, and fails the file: `changed`. Returns the links
   * whose name stays AND still shares its file with the destination (the removal failed, or the clip stayed and so did its sidecars): the
   * caller gives those destinations a file of their own (R797). A name that is another file now shares nothing.
   */
  private async removeSources(links: readonly Removal[]): Promise<{ shared: Removal[]; changed?: Changed }> {
    const shared: Removal[] = [];
    const changed: Changed[] = [];
    for (const [i, link] of links.entries()) {
      const outcome = await this.removeSource(link); // NOSONAR S9382 sequential: the clip's name goes first, its sidecars' after it
      if (outcome === 'shared') shared.push(link);
      if (outcome === 'changed') {
        changed.push({ message: new LinkChangedError(path.basename(link.name)).message, dests: [link.dest] });
        // The clip's destination name is this job's own link to the rewritten inode: it goes, so no later edit of the drop file reaches a
        // destination and a Retry lands a verified copy (R872). The bytes stay under the drop name.
        if (i === 0) await fs.promises.unlink(link.dest).catch(() => undefined); // NOSONAR S9382 the clip first, as its removal is
      }
      if (i === 0 && outcome !== 'removed') {
        // The clip stays: so do its sidecars' names, still one file with their destinations.
        shared.push(...links.slice(1));
        break;
      }
    }
    return { shared, changed: mergeChanged(...changed) };
  }

  /** Removes one linked name: `removed` (or already gone), `kept` (another file holds the name now), `changed` (the file was rewritten in place), `shared` (it could not be removed). */
  private async removeSource(link: Removal): Promise<'removed' | 'kept' | 'changed' | 'shared'> {
    try {
      const state = await linkState(link);
      if (state === 'held') {
        await fs.promises.unlink(link.name);
        return 'removed';
      }
      if (state === 'changed') {
        this.ctx.log('warn', `${path.basename(link.name)} changed in the drop folder after it was linked into the destination; it stays there and the file fails`);
        return 'changed';
      }
      if ((await statOrUndefined(link.name)) === undefined) return 'removed';
      this.keptSource(link, 'it is not the file that was linked into the destination any more');
      return 'kept';
    } catch (err) {
      if (isNotFound(err)) return 'removed';
      this.keptSource(link, messageOf(err));
      return 'shared';
    }
  }

  private keptSource(removal: Removal, why: string): void {
    this.ctx.log('info', `${path.basename(removal.name)} is linked into the destination but stays in its folder (${why}); it stays for the after-import step`);
  }

  /**
   * Whether the file is linked into place instead of copied (Task 138, R668, R706), and the size and mtime it must still have: it
   * comes from a drop folder card whose effective `after_import` is `move` or `delete` (the step would take the original away
   * anyway), this instance is the only destination of its kind on the card (`source.only`, R704, R749: no other enabled exporter, a
   * no-copy one included, can fail for it and leave a Retry without the original), the file's row has no derived files still to
   * export (`hasDerivedFiles`), this is the first instance to make a local copy (`path` is still the `sourcePath`; a transform's
   * derived file has none), and the file and the destination folder (made by now) are on one device. A file that cannot be examined
   * is copied, which reports whatever is wrong with it; so is one whose link the file system refuses (`placeFile`). A file whose row
   * has derived files (`source.derived`) is COPIED and its source names stay for the After import step, which decides once the row has
   * settled (C1-02, C4-07): a link would share one inode with the name that stays for minutes, and an in-place rewrite of the drop
   * file would change the destination (R797). A link whose name then stays all the same is turned into a copy (`detachLinks`).
   */
  private async linkExpectation(file: MediaFile, dest: string): Promise<LinkOptions['expect']> {
    const source = this.ctx.source;
    if (source?.kind !== 'drop' || (source.after_import !== 'move' && source.after_import !== 'delete')) return undefined;
    if (source.only?.includes(file.kind) !== true || this.hasDerivedFiles(file)) return undefined;
    if (file.sourcePath === undefined || file.path !== file.sourcePath) return undefined;
    try {
      const [from, to] = await Promise.all([fs.promises.stat(file.path, { bigint: true }), fs.promises.stat(path.dirname(dest), { bigint: true })]);
      return from.dev === to.dev ? { size: file.size, mtime: file.mtime } : undefined;
    } catch {
      return undefined;
    }
  }

  /** A copy that fails verification never reaches `dest`; it is retried once. */
  private async copyVerified(file: MediaFile, src: string, dest: string, how: CopyHow): Promise<Placed> {
    const verify = this.verifier(file.checksum);
    const first = await this.copyOnce(file, src, dest, verify, how, 1);
    if (first !== undefined) return first;
    // The retry re-sends bytes the job already counted, so it reports no progress.
    const second = await this.copyOnce(file, src, dest, verify, how, 2);
    if (second !== undefined) return second;
    throw new ChecksumMismatchError();
  }

  /**
   * The pre-rename check: the stream hash must equal a checksum the file already carries
   * (unless `verify` is off), and under `reread` the `.part` read back must equal the stream hash.
   */
  private verifier(expected: string | undefined): CopyOptions['verify'] {
    const mode = this.cfg.verify;
    if (mode === 'off' || (mode === 'stream' && expected === undefined)) return undefined;
    return async (part, hashes) => {
      if (expected !== undefined && hashes.xxh128 !== expected) throw new ChecksumMismatchError();
      if (mode === 'reread' && (await hashFile(part)).xxh128 !== hashes.xxh128) throw new ChecksumMismatchError();
    };
  }

  /**
   * The copy's (or link's) result, or undefined when it failed verification: its `.part` is already removed and `src` was never touched.
   */
  private async copyOnce(
    file: MediaFile,
    src: string,
    dest: string,
    verify: CopyOptions['verify'],
    how: CopyHow,
    attempt: 1 | 2,
  ): Promise<Placed | undefined> {
    try {
      return await placeFile(
        src,
        dest,
        {
          sha1: this.ctx.wantSha1,
          mtime: file.mtime,
          onBytes: how.report && attempt === 1 ? (n) => {
            // A report of no byte would be read as another file of this name beginning.
            if (n > 0) this.ctx.progress(n, file.relpath);
          } : undefined,
          verify,
          place: how.place,
        },
        how.link,
      );
    } catch (err) {
      if (!(err instanceof ChecksumMismatchError)) throw err;
      this.ctx.log('warn', `Checksum mismatch copying ${file.relpath} to ${dest} (attempt ${attempt} of 2)`);
      return undefined;
    }
  }

  /**
   * Sidecars are auxiliary: a failed copy is logged and never fails the file. They are placed
   * like their media file, so only an overwrite replaces a sidecar already there. With `sidecars` off the
   * clip's essential files (a P2 clip's audio channels, R517) are still copied, and one that cannot be copied
   * fails the clip (R520): the first such failure comes back as the message. `again`: the clip was already there
   * (a retry), so only its essential files are wanted, and one already there as it should be is left alone.
   */
  private async copySidecars(at: SidecarCopy, again = false): Promise<string | undefined> {
    const wanted = this.wantedSidecars(at.file.sidecars, again);
    // A card sidecar and a transform's sidecar that render to one name are written in turn, the card's first and the transform's over it
    // (Owner D56), on every platform: started together, the last rename would win by chance, and on Windows the loser of an overlap is refused
    // with EPERM. Writes to different names stay concurrent. The card's copy is waited for whether it placed, found the name taken, or failed.
    const cardWrites = new Map<string, Array<Promise<string | undefined>>>();
    const cardCopies = wanted.map((relpath) => {
      // The name first: a copy that is started has to be attached to the map and the wait below, whatever else is evaluated after it.
      const name = foldCase(this.cardSidecarPath(relpath, at));
      const copy = this.copySidecar(relpath, at, again);
      cardWrites.set(name, [...(cardWrites.get(name) ?? []), copy]);
      return copy;
    });
    const lost = await Promise.all([
      ...cardCopies,
      // What a transform made for the file always follows it, whatever the option says (R537); it never fails the clip.
      ...(at.file.derivedSidecars ?? []).map(async (from) => {
        await Promise.allSettled(cardWrites.get(foldCase(this.derivedSidecarPath(from, at))) ?? []);
        return this.copyDerivedSidecar(from, at, again);
      }),
    ]);
    // A card sidecar and a transform's sidecar written to one name (the transform's is written over the card's: D56 when the clip replaces an older
    // copy, D57 for any collision rule): the card's bytes are gone from the destination, so it is not reported placed and stays in the drop folder (M3, D1).
    for (const [relpath, { location: landedAt }] of at.placed) {
      if (!this.derivedPlaced.has(foldCase(landedAt))) continue;
      at.placed.delete(relpath);
      at.tookName.add(relpath);
      this.cardPlaced.delete(foldCase(landedAt));
      // A linked clip says it once, for the clip (`settleLinks`).
      if (!at.linked) this.ctx.log('info', `Sidecar ${relpath} was written to ${landedAt}, which a transform's sidecar also took; it is not counted as copied and stays in the drop folder`);
    }
    return lost.find((message) => message !== undefined);
  }

  /** Of the card sidecars `relpaths`, those this instance is to place: the essential ones always, the rest with `sidecars` or `copy_all_files` (D47); on a retry (`again`) only the essential ones. */
  private wantedSidecars(relpaths: readonly string[] = [], again = false): string[] {
    return relpaths.filter((relpath) => isEssentialSidecar(relpath) || (copiesSidecars(this.cfg) && !again));
  }

  /**
   * The card sidecars this instance owes a clip on a first copy: the ones it copies, and the ones the stage took out of `sidecars` because a transform's
   * sidecar took their name (`replacedSidecars`), which it would have copied otherwise. Each is placed, or the clip's drop-folder names stay (D48, D56).
   */
  private owedSidecars(file: MediaFile): string[] {
    return [...this.wantedSidecars(file.sidecars), ...this.wantedSidecars(file.replacedSidecars)];
  }

  /** The destination name a card sidecar renders to (before any `_n` an essential file takes). */
  private cardSidecarPath(relpath: string, at: SidecarCopy): string {
    return path.join(this.sidecarFolder(at, relpath), sidecarName(at.file.relpath, relpath, path.basename(at.dest), at.suffix));
  }

  /** The destination name a transform's sidecar renders to: beside the clip's copy, under the clip's stem. */
  private derivedSidecarPath(from: string, at: SidecarCopy): string {
    return path.join(path.dirname(at.dest), sidecarName(at.file.relpath, path.basename(from), path.basename(at.dest), at.suffix));
  }

  /**
   * A sidecar a transform made (R537) lands beside the clip's copy under the clip's stem (`sidecarName`: `DSC.xmp` of `DSC.ARW`,
   * whatever the layout renamed the clip to). It is read from the work dir, verified like an essential file, and a failure is a
   * warning that leaves the clip done: the stamp is a bonus, the clip is what was imported.
   */
  private async copyDerivedSidecar(from: string, at: SidecarCopy, again: boolean): Promise<undefined> {
    const to = this.derivedSidecarPath(from, at);
    // A RAW and a JPEG of one shot share a stem, so their sidecars share a name: the first placed keeps it, the other is left out quietly.
    const claim = foldCase(to);
    if (this.derivedPlaced.has(claim)) {
      this.ctx.log('info', `Sidecar ${path.basename(from)} made for ${at.file.relpath} not copied: ${to} was already placed for another file of this job`);
      return undefined;
    }
    // A card sidecar an earlier file placed here is reported placed (R787): a transform's sidecar of the same name must not overwrite its bytes.
    // This file's own card sidecar of the name was written just before (`copySidecars`) and is the one the transform's takes the name from (Owner D56).
    // `own` is this file's placement at the name, not "a card sidecar that overwrote an earlier file's": a card sidecar is paired to one parent (scan.ts),
    // a clip's destination name is unique in a job (the claims), and the stage drops a card sidecar of a transform's basename, so no second file's card
    // sidecar of the name can be in `at.placed` (an earlier file's is only in `cardPlaced`, which stays protected).
    const own = [...at.placed].find(([, placed]) => foldCase(placed.location) === claim);
    if (this.cardPlaced.has(claim) && own === undefined) {
      this.ctx.log('info', `Sidecar ${path.basename(from)} made for ${at.file.relpath} not copied: ${to} holds a sidecar from the card`);
      return undefined;
    }
    // Owner D57: whatever the collision rule, the transform's sidecar replaces the card sidecar THIS import just placed at the name, and nothing that was
    // there before the import. A first copy places exclusively, so the replace is allowed only for a name that still holds exactly the bytes this
    // instance placed (its recorded hash): the card's copy found it free, the job's claims keep every other import in this process off it, and a file
    // that is there now was put there since, so it stays. The card sidecar must be the file at THIS path: names are matched without case for the order
    // and the claims, but on a case-sensitive destination `DSC.XMP` and `DSC.xmp` are two files, and a `DSC.xmp` that is there is not the one this import
    // wrote (it may be an older file with the same bytes). So the card's location must be `to` exactly, or (a case-insensitive destination) the very same
    // file by inode; a file system that reports no inode gets the plain exclusive create. Any other name is a plain exclusive create: free, or refused as taken.
    let place = at.place;
    if (own !== undefined && place !== 'replace' && (await statOrUndefined(to)) !== undefined && (own[1].location === to || (await sharesInode(own[1].location, to)))) {
      const [relpath, placedCard] = own;
      const holdsCard = placedCard.xxh128 !== undefined && (await hashFile(to).then((h) => h.xxh128 === placedCard.xxh128, () => false));
      if (!holdsCard) {
        // The name was changed after the card sidecar was placed: the bytes recorded for it are not there, so it is not reported either.
        at.placed.delete(relpath);
        at.tookName.add(relpath);
        this.cardPlaced.delete(claim);
        this.ctx.log('warn', `Sidecar ${path.basename(from)} made by a transform not copied: ${to} no longer holds the card's sidecar ${relpath}, which is not counted as copied`);
        return undefined;
      }
      place = 'replace';
    }
    this.derivedPlaced.add(claim);
    try {
      const how: SidecarHow = { place, verify: this.cfg.verify !== 'off', again, essential: false, link: false, claim: this.claimSidecar, earlier: this.claimedEarlier };
      const { path: landedAt } = await copySidecarFrom(from, to, how);
      this.sidecarCopies?.set(landedAt, at.file);
    } catch (err) {
      this.derivedPlaced.delete(claim);
      this.ctx.log('warn', `Sidecar ${path.basename(from)} made by a transform not copied: ${messageOf(err)}`);
    }
    return undefined;
  }

  /**
   * A sidecar lands beside the clip's copy: under the clip's new stem when it shares the clip's stem, else under its
   * own name plus the clip's `_n` (`sidecarName`). It is read from beside the copy an earlier exporter moved, else
   * from its own relpath at the card or the camera download (DO5); it may be in another folder than the clip
   * (`sidecarSources`).
   */
  private async copySidecar(relpath: string, at: SidecarCopy, again: boolean): Promise<string | undefined> {
    const to = this.cardSidecarPath(relpath, at);
    // `file.path` is `dest` by now: the places are those of the clip as it was read.
    const clip = { relpath: at.file.relpath, path: at.src, sourcePath: at.file.sourcePath };
    const essential = isEssentialSidecar(relpath);
    try {
      const how: SidecarHow = { place: at.place, verify: this.cfg.verify !== 'off' && essential, again, essential, link: at.linked, claim: this.claimSidecar, earlier: this.claimedEarlier };
      let landedAt = to;
      let wasPlaced = false;
      let xxh128: string | undefined;
      await firstPresent(sidecarSources(clip, relpath), async (from) => {
        ({ path: landedAt, placed: wasPlaced, xxh128 } = await copySidecarFrom(from, to, how, at.removals));
      });
      this.sidecarCopies?.set(landedAt, at.file);
      if (wasPlaced) {
        at.placed.set(relpath, xxh128 === undefined ? { location: landedAt } : { location: landedAt, xxh128 });
        this.cardPlaced.add(foldCase(landedAt));
      }
      return undefined;
    } catch (err) {
      const message = `Sidecar ${relpath} not copied: ${messageOf(err)}`;
      this.ctx.log('warn', message);
      return essential ? message : undefined;
    }
  }

  private async writeManifest(dest: string, xxh128: string, replacing: boolean): Promise<void> {
    try {
      await addManifestLine(dest, xxh128, replacing);
    } catch (err) {
      this.ctx.log('warn', `Manifest not updated for ${dest}: ${messageOf(err)}`);
    }
  }
}

async function* exportFiles(
  cfg: FolderConfig,
  files: MediaFile[],
  ctx: ExportContext,
  sidecarCopies?: Map<string, MediaFile>,
): AsyncGenerator<FileResult> {
  const run = new FolderExport(cfg, ctx, sidecarCopies);
  try {
    for (const file of files) {
      if (ctx.cancelled()) return;
      // One file at a time, on purpose: suffixes follow file order and cancel lands between files.
      // An async generator awaits a yielded promise before handing the value out.
      yield run.exportFile(file);
    }
  } finally {
    // Also on a cancel, an error or a consumer that stops early; what was produced stays on disk.
    run.release();
  }
}

/** `asc_mhl` turns `verify` on: `off` becomes `stream`, the lightest check that makes a copy verified. */
const normalised = (cfg: FolderConfig): FolderConfig => (cfg.asc_mhl && cfg.verify === 'off' ? { ...cfg, verify: 'stream' } : cfg);

/** A file of the job that is in the destination, with what the ASC MHL generation needs to know about it. */
interface Landed {
  /** What the log calls it. */
  readonly name: string;
  /** The clip it belongs to (or is): the card and kind that decide its root. */
  readonly file: MediaFile;
  readonly dest: string;
  readonly xxh128?: string;
}

/** A result whose file is in the destination and verified: what a generation can vouch for. */
const isProvable = (r: FileResult): r is FileResult & { location: string } => r.status !== 'failed' && r.verified === true && r.location !== undefined;

const isBelow = (root: string, file: string): boolean => {
  const rel = path.relative(root, file);
  return rel !== '' && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
};

/** The folder the generation for `dest` goes in: the card's own folder, else the root (the videos or audio root too) that holds it. */
function proofRoot(cfg: FolderConfig, ctx: ExportContext, { file, dest }: Landed): string | undefined {
  return [cardRootOf(cfg, ctx, file), ...rootsOf(cfg).map((r) => path.resolve(r))].find((root) => isBelow(root, dest));
}

/** The generation's entry for a landed file, or none (the log says why) when no root of the instance holds it. */
function proofFile(cfg: FolderConfig, ctx: ExportContext, landed: Landed): ProofFile[] {
  const root = proofRoot(cfg, ctx, landed);
  if (root === undefined) {
    ctx.log('warn', `ASC MHL: ${landed.name} is left out of the generation: ${landed.dest} is not below a root of this destination`);
    return [];
  }
  return [{ name: landed.name, dest: landed.dest, root, xxh128: landed.xxh128 }];
}

/** The job log's line for a result the generation cannot vouch for. */
const leftOut = (r: FileResult): string =>
  `ASC MHL: ${r.file.relpath} is left out of the generation: ${r.status === 'failed' ? (r.error ?? 'its copy failed') : 'it was not verified'}`;

/**
 * The end-of-job hook of an instance with `asc_mhl`: one generation per card root with the files this job verified into the
 * destination (clip results, support files and the sidecars copied beside them), the failed ones left out and logged. Not for a cancelled job.
 */
async function proveJob(cfg: FolderConfig, ctx: ExportContext, results: readonly FileResult[], sidecarCopies: Map<string, MediaFile>): Promise<void> {
  try {
    if (ctx.cancelled()) return;
    for (const r of results.filter((x) => !isProvable(x))) ctx.log('warn', leftOut(r));
    const landed: Landed[] = [
      ...results.filter(isProvable).map((r) => ({ name: r.file.relpath, file: r.file, dest: r.location, xxh128: r.file.checksum })),
      ...[...sidecarCopies].map(([dest, file]) => ({ name: path.basename(dest), file, dest })),
    ];
    await writeProofs(ctx, landed.flatMap((l) => proofFile(cfg, ctx, l)), [MANIFEST]);
  } finally {
    sidecarCopies.clear();
  }
}

export const folderExporter: ExporterType<typeof FolderConfigSchema> = {
  pluginKind: 'exporter',
  typeId: FOLDER_TYPE,
  displayName: 'Folder',
  config: FolderConfigSchema,
  producesLocalCopy: true,
  // The copy is the file's own bytes (D1): the after-import step may take the original once every such destination has it.
  keepsBytes: true,
  // The sidecars `copySidecars` copies: the essential ones always, the rest with `sidecars` or `copy_all_files` (D47).
  placesSidecar: (config, relpath) => isEssentialSidecar(relpath) || copiesSidecars(config),
  placeSidecarBeside: placeSidecarBesideFolder,
  takes: ['photo', 'video', 'audio'],
  supportsTest: true,
  validate: rootFieldProblems,
  create: (_instanceId, given) => {
    const config = normalised(given);
    // The sidecars this job copied (their destination and clip), which the generation lists beside the clips' own results.
    const sidecarCopies = config.asc_mhl ? new Map<string, MediaFile>() : undefined;
    return {
      validate: (ctx) => validateFolder(config, ctx),
      test: () => testFolder(config),
      export: (files, ctx) => exportFiles(config, files, ctx, sidecarCopies),
      afterJob: sidecarCopies && ((ctx, results) => proveJob(config, ctx, results, sidecarCopies)),
    };
  },
};
