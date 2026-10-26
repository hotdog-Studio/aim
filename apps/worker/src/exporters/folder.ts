import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { FolderLayoutSchema, resolvePath, validateLayout } from '@aim/core/layout';
import { formatBytes } from '@aim/core/notifications';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { ExportContext, ExporterType, FileResult, MediaFile, TestResult } from '@aim/core/plugins';
import { hashFile, hashingCopy, isSourceError, markSourceError } from '../hash.ts';
import type { CopyHashes, CopyOptions } from '../hash.ts';
import { errorMessage } from '../plugins/registry.ts';

export const FolderConfigSchema = FolderLayoutSchema.extend({
  root: z.string().default('/import').meta({ widget: 'dir' }),
  videos_root: z.string().optional().meta({ widget: 'dir' }),
  create_root: z.boolean().default(true),
  require_mountpoint: z.boolean().default(false),
  min_free_gb: z.number().min(0).default(0),
  collision: z.enum(['suffix', 'skip', 'overwrite']).default('suffix'),
  verify: z.enum(['off', 'stream', 'reread']).default('stream'),
  write_manifest: z.boolean().default(false),
});
export type FolderConfig = z.infer<typeof FolderConfigSchema>;

const MANIFEST = '.aim-manifest.xxh128';
/** Where the name starts on a manifest line: 32 hex digits and two spaces. */
const MANIFEST_NAME_AT = 34;
const GB = 1e9;

export async function freeBytes(p: string): Promise<number> {
  const s = await fs.promises.statfs(p);
  return s.bsize * s.bavail;
}

/** True when `p` sits on a different device than its parent, or is a filesystem root. */
export async function isMountpoint(p: string): Promise<boolean> {
  const full = path.resolve(p);
  const parent = path.dirname(full);
  if (parent === full) return true;
  const [self, above] = await Promise.all([fs.promises.stat(full), fs.promises.stat(parent)]);
  return self.dev !== above.dev;
}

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

const videosRootOf = (cfg: FolderConfig): string | undefined =>
  cfg.videos_root === undefined || cfg.videos_root.trim() === '' ? undefined : cfg.videos_root;

function rootsOf(cfg: FolderConfig): string[] {
  const videos = videosRootOf(cfg);
  return videos === undefined || videos === cfg.root ? [cfg.root] : [cfg.root, videos];
}

/** Why `root` cannot take files, or undefined. A missing root is created when `create_root` is on. */
async function rootProblem(root: string, cfg: FolderConfig): Promise<string | undefined> {
  try {
    const st = await statOrUndefined(root);
    if (st === undefined) {
      if (!cfg.create_root) return `Root does not exist: ${root}`;
      await fs.promises.mkdir(root, { recursive: true });
    } else if (!st.isDirectory()) {
      return `Root is not a directory: ${root}`;
    }
    if (cfg.require_mountpoint && !(await isMountpoint(root))) return `Root is not a mountpoint: ${root}`;
    return undefined;
  } catch (err) {
    return `Cannot use root ${root}: ${errorMessage(err)}`;
  }
}

async function spaceProblem(root: string, need: number): Promise<string | undefined> {
  try {
    const free = await freeBytes(root);
    return free < need ? `Not enough free space: need ${formatBytes(need)}, ${formatBytes(free)} free` : undefined;
  } catch (err) {
    return `Cannot read the free space of ${root}: ${errorMessage(err)}`;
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
    return `Cannot write to ${root}: ${errorMessage(err)}`;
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
    return { ok: false, message: `Cannot read the free space of ${root}: ${errorMessage(err)}` };
  }
}

async function testFolder(cfg: FolderConfig): Promise<TestResult> {
  const outcomes = await Promise.all(rootsOf(cfg).map((root) => testRoot(root, cfg)));
  const free: string[] = [];
  for (const outcome of outcomes) {
    if (!outcome.ok) return { ok: false, message: outcome.message };
    free.push(outcome.free);
  }
  const videos = free[1] === undefined ? '' : ` (videos: ${free[1]} free)`;
  return { ok: true, message: `Writable, ${free[0]} free${videos}` };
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
  await fs.promises.writeFile(manifest, kept.map((l) => `${l}\n`).join('') + line);
}

const stemOf = (name: string): string => name.slice(0, name.length - path.extname(name).length);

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

/** What is at a candidate destination: nothing, the same file, or something else (a collision). */
type Probe = { state: 'free' } | { state: 'same'; verified: boolean } | { state: 'different' };

type Target =
  | { kind: 'copy'; dest: string; replacing: boolean }
  | { kind: 'present'; dest: string; verified: boolean }
  | { kind: 'occupied'; dest: string };

/** One `export()` call: remembers the destinations this job produced and which roots were checked. */
class FolderExport {
  private readonly claimed = new Set<string>();
  private readonly rootChecks = new Map<string, Promise<string | undefined>>();
  private readonly cfg: FolderConfig;
  private readonly ctx: ExportContext;

  constructor(cfg: FolderConfig, ctx: ExportContext) {
    this.cfg = cfg;
    this.ctx = ctx;
  }

  /** Never throws: any per-file error becomes a `failed` result; a source read error says so. */
  async exportFile(file: MediaFile): Promise<FileResult> {
    try {
      return await this.place(file);
    } catch (err) {
      const message = errorMessage(err);
      return { file, status: 'failed', error: isSourceError(err) ? READ_ERROR_PREFIX + message : message };
    }
  }

  private async place(file: MediaFile): Promise<FileResult> {
    const { root, dest } = this.destination(file);
    const problem = await this.checkRoot(root);
    if (problem !== undefined) return { file, status: 'failed', error: problem };
    const target = await this.target(file, dest);
    switch (target.kind) {
      case 'occupied':
        this.ctx.log('info', `${file.relpath}: ${target.dest} already holds a different file; skipped`);
        return { file, status: 'skipped', location: target.dest };
      case 'present':
        this.claimed.add(target.dest);
        file.path = target.dest;
        return { file, status: 'skipped', location: target.dest, verified: target.verified };
      case 'copy':
        return this.copy(file, target.dest, target.replacing);
    }
  }

  /** Native destination path: the layout is rendered under '/' and joined onto the configured root. */
  private destination(file: MediaFile): { root: string; dest: string } {
    const root = file.kind === 'video' ? (videosRootOf(this.cfg) ?? this.cfg.root) : this.cfg.root;
    const rel = resolvePath('/', this.cfg, this.ctx.tokenContext(file), path.posix.extname(file.relpath));
    return { root, dest: path.resolve(root, rel.slice(1)) };
  }

  private checkRoot(root: string): Promise<string | undefined> {
    let check = this.rootChecks.get(root);
    if (check === undefined) {
      check = rootProblem(root, this.cfg);
      this.rootChecks.set(root, check);
    }
    return check;
  }

  /** `collision` governs only files that were on disk before this job; a path this job produced always takes `_n`. */
  private async target(file: MediaFile, dest: string): Promise<Target> {
    if (this.claimed.has(dest)) return this.firstFreeSuffix(file, dest);
    const found = await this.probe(file, dest);
    if (found.state === 'free') return { kind: 'copy', dest, replacing: false };
    if (found.state === 'same') return { kind: 'present', dest, verified: found.verified };
    if (this.cfg.collision === 'skip') return { kind: 'occupied', dest };
    if (this.cfg.collision === 'overwrite') return { kind: 'copy', dest, replacing: true };
    return this.firstFreeSuffix(file, dest);
  }

  /** `_n`, `_n+1`, …: the first name that is free, or that already holds this very file. */
  private async firstFreeSuffix(file: MediaFile, dest: string, n = 1): Promise<Target> {
    const candidate = withSuffix(dest, n);
    const found = await this.probe(file, candidate);
    if (found.state === 'free') return { kind: 'copy', dest: candidate, replacing: false };
    if (found.state === 'same') return { kind: 'present', dest: candidate, verified: found.verified };
    return this.firstFreeSuffix(file, dest, n + 1);
  }

  /**
   * A path this job already produced is always a collision. An existing file of the same
   * size is the same file by size alone when `verify` is off, otherwise only if the hashes match.
   */
  private async probe(file: MediaFile, candidate: string): Promise<Probe> {
    if (this.claimed.has(candidate)) return { state: 'different' };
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

  private async copy(file: MediaFile, dest: string, replacing: boolean): Promise<FileResult> {
    const src = file.path;
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const hashes = await this.copyVerified(file, src, dest);
    fillHashes(file, hashes);
    this.claimed.add(dest);
    file.path = dest;
    await this.copySidecars(file, src, dest);
    if (this.cfg.write_manifest) await this.writeManifest(dest, hashes.xxh128, replacing);
    return { file, status: 'done', location: dest, verified: this.cfg.verify !== 'off' };
  }

  /** A copy that fails verification never reaches `dest`; it is retried once. */
  private async copyVerified(file: MediaFile, src: string, dest: string): Promise<CopyHashes> {
    const verify = this.verifier(file.checksum);
    const first = await this.copyOnce(file, src, dest, verify, 1);
    if (first !== undefined) return first;
    // The retry re-sends bytes the job already counted, so it reports no progress.
    const second = await this.copyOnce(file, src, dest, verify, 2);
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

  /** The copy's hashes, or undefined when it failed verification (its `.part` already removed). */
  private async copyOnce(
    file: MediaFile,
    src: string,
    dest: string,
    verify: CopyOptions['verify'],
    attempt: 1 | 2,
  ): Promise<CopyHashes | undefined> {
    try {
      return await hashingCopy(src, dest, {
        sha1: this.ctx.wantSha1,
        mtime: file.mtime,
        onBytes: attempt === 1 ? (n) => this.ctx.progress(n, file.relpath) : undefined,
        verify,
      });
    } catch (err) {
      if (!(err instanceof ChecksumMismatchError)) throw err;
      this.ctx.log('warn', `Checksum mismatch copying ${file.relpath} to ${dest} (attempt ${attempt} of 2)`);
      return undefined;
    }
  }

  /** Sidecars are auxiliary: a failed copy is logged and never fails the file. */
  private async copySidecars(file: MediaFile, src: string, dest: string): Promise<void> {
    if (!this.cfg.sidecars) return;
    const stem = stemOf(path.basename(dest));
    await Promise.all((file.sidecars ?? []).map((relpath) => this.copySidecar(relpath, src, dest, stem)));
  }

  /**
   * A sidecar shares its media file's stem, so it is found beside `src` under `src`'s stem
   * (on the card, or after an earlier exporter renamed the copy) with the sidecar's own
   * extension, and lands beside `dest` under `dest`'s stem.
   */
  private async copySidecar(relpath: string, src: string, dest: string, stem: string): Promise<void> {
    const ext = path.posix.extname(relpath);
    const from = path.join(path.dirname(src), stemOf(path.basename(src)) + ext);
    const to = path.join(path.dirname(dest), stem + ext);
    try {
      const st = await fs.promises.stat(from);
      await hashingCopy(from, to, { mtime: st.mtimeMs });
    } catch (err) {
      this.ctx.log('warn', `Sidecar ${relpath} not copied: ${errorMessage(err)}`);
    }
  }

  private async writeManifest(dest: string, xxh128: string, replacing: boolean): Promise<void> {
    try {
      await addManifestLine(dest, xxh128, replacing);
    } catch (err) {
      this.ctx.log('warn', `Manifest not updated for ${dest}: ${errorMessage(err)}`);
    }
  }
}

async function* exportFiles(cfg: FolderConfig, files: MediaFile[], ctx: ExportContext): AsyncGenerator<FileResult> {
  const run = new FolderExport(cfg, ctx);
  for (const file of files) {
    if (ctx.cancelled()) return;
    // One file at a time, on purpose: suffixes follow file order and cancel lands between files.
    // An async generator awaits a yielded promise before handing the value out.
    yield run.exportFile(file);
  }
}

export const folderExporter: ExporterType<typeof FolderConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'folder',
  displayName: 'Folder',
  config: FolderConfigSchema,
  producesLocalCopy: true,
  supportsTest: true,
  create: (_instanceId, config) => ({
    validate: (ctx) => validateFolder(config, ctx),
    test: () => testFolder(config),
    export: (files, ctx) => exportFiles(config, files, ctx),
  }),
};
