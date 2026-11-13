import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, copyFile, link, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { currentPlatform } from '@aim/core/platform';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endTree } from '../sys.ts';
import { forgetTools, resolveTool } from '../tools.ts';
import { ResticConfigSchema, resticEnv, resticExporter } from './restic.ts';
import type { ResticConfig } from './restic.ts';

/**
 * The Restic exporter against the real restic, the release the Dockerfile pins (R598, R534). It runs where restic is
 * (preflight:linux installs the pinned release and fails loudly without it) and is skipped on a box without it: local
 * repositories in temp folders, nothing remote. What it proves that the unit tests cannot is restic's own words: the
 * `verbose_status` and `summary` lines of the pinned version, the exit codes of `cat config`, and that a second job
 * of the same card finds the first one's snapshot as its parent (`--host`, `--group-by host`, `--ignore-inode`).
 *
 * The suite runs restic from the absolute path the product's own lookup gives (`resolveTool`: the tools folder, what ships with AIM or
 * `corepack pnpm tools:fetch` put in the checkout, then PATH; `/usr/local/bin/restic` in the lane image, `restic.exe` in the fetched folder
 * on Windows), never a bare name (Sonar S4036); a box without restic skips it, and the lane's gates fail on such a box before any suite starts.
 */
const RESTIC_FOUND = await resolveTool('restic');
const HAS_RESTIC = RESTIC_FOUND?.runnable === true && RESTIC_FOUND.entry !== true;
const RESTIC_BIN = HAS_RESTIC ? RESTIC_FOUND.path : '';
const HAS_RCLONE = (await resolveTool('rclone')) !== undefined;

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const PASSWORD = 'lane password';
/** The release the Dockerfile pins: the one line the image, the lane and the smoke all read. */
const PINNED = /^ARG RESTIC_VERSION=(\d{1,3}\.\d{1,3}\.\d{1,3})$/m.exec(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'))?.[1];

let dir: string;
let configDir: string;
let counter = 0;
const contexts: TestExportContext[] = [];

/** Three photos of distinct contents in a fresh card folder. */
async function makeFiles(): Promise<MediaFile[]> {
  const card = await mkdtemp(path.join(dir, 'card-'));
  const files: MediaFile[] = [];
  for (const [i, name] of ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'].entries()) {
    const file = path.join(card, 'DCIM', '100MSDCF', name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.alloc(1000 * (i + 1), i + 1));
    await utimes(file, MTIME / 1000, MTIME / 1000);
    files.push({ path: file, relpath: `DCIM/100MSDCF/${name}`, size: 1000 * (i + 1), mtime: MTIME, kind: 'photo', fileRowId: i + 1 });
  }
  return files;
}

const configOf = (repository: string, extra: Partial<ResticConfig> = {}): ResticConfig => ResticConfigSchema.parse({ repository, password: PASSWORD, ...extra });
const newRepository = (): string => path.join(dir, `repo-${++counter}`);

async function exportJob(config: ResticConfig, files: MediaFile[], jobId = 1): Promise<FileResult[]> {
  const ctx = makeTestContext({ jobId });
  contexts.push(ctx);
  const results: FileResult[] = [];
  for await (const r of resticExporter.create('lane', config).export(files, ctx)) results.push(r);
  return results;
}

/** `restic <args>` on the repository, its stdout. */
async function restic(config: ResticConfig, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(RESTIC_BIN, args, { env: { ...process.env, ...resticEnv(config) } as NodeJS.ProcessEnv });
  return stdout;
}

interface Snapshot {
  id: string;
  hostname: string;
  tags: string[];
  paths: string[];
}
/**
 * `to` as another name for the program `from`, without copying it where it can be avoided: a symbolic link; on Windows without the symlink
 * privilege (EPERM) a hard link, which NTFS makes for any user on one volume; failing both, a copy (another volume).
 */
async function linkProgram(from: string, to: string): Promise<void> {
  try {
    await symlink(from, to);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
  try {
    await link(from, to);
  } catch {
    await copyFile(from, to);
  }
}

const snapshotsOf = async (config: ResticConfig): Promise<Snapshot[]> => JSON.parse(await restic(config, ['snapshots', '--json'])) as Snapshot[];
const statusesOf = (results: FileResult[]): string[] => results.map((r) => r.status);

describe.skipIf(!HAS_RESTIC)('the Restic exporter against the real restic', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-restic-lane-'));
    configDir = await mkdtemp(path.join(os.tmpdir(), 'aim-restic-lane-config-'));
    process.env.AIM_ALLOWED_ROOTS = dir;
    // restic's cache goes to <AIM_CONFIG_DIR>/restic-cache: a writable one, as in production.
    process.env.AIM_CONFIG_DIR = configDir;
  });

  afterAll(async () => {
    delete process.env.AIM_ALLOWED_ROOTS;
    delete process.env.AIM_CONFIG_DIR;
    await Promise.all([rm(dir, { recursive: true, force: true }), rm(configDir, { recursive: true, force: true }), ...contexts.map((c) => c.cleanup())]);
  });

  it('is the release the Dockerfile pins', async () => {
    expect(PINNED).toBeDefined();
    const { stdout } = await execFileAsync(RESTIC_BIN, ['version']);
    expect(stdout.startsWith(`restic ${PINNED} `)).toBe(true);
  });

  it('makes one snapshot of the job with every file done, then skips every file of the same job at a new snapshot', async () => {
    const config = configOf(newRepository(), { init_if_missing: true });
    const files = await makeFiles();
    expect(await resticExporter.create('lane', config).validate()).toEqual([]);
    const first = await exportJob(config, files);
    expect(statusesOf(first)).toEqual(['done', 'done', 'done']);
    expect(await snapshotsOf(config)).toHaveLength(1);
    const again = await exportJob(config, files);
    expect(statusesOf(again)).toEqual(['skipped', 'skipped', 'skipped']);
    const snapshots = await snapshotsOf(config);
    expect(snapshots).toHaveLength(2);
    expect(first[0]!.location).toBe(`${snapshots[0]!.id.slice(0, 8)}:${files[0]!.path}`);
    expect(again[0]!.location).toBe(`${snapshots[1]!.id.slice(0, 8)}:${files[0]!.path}`);
    await restic(config, ['check']);
  });

  it('tags the snapshot with the job and the card, under the card\'s host name', async () => {
    const config = configOf(newRepository(), { init_if_missing: true, tags: ['job-{job}', '{card}', 'extra'] });
    await exportJob(config, await makeFiles(), 42);
    const [snapshot] = await snapshotsOf(config);
    expect(snapshot!.hostname).toBe('fake-test');
    expect(snapshot!.tags).toHaveLength(3);
    expect(snapshot!.tags).toEqual(expect.arrayContaining(['TEST', 'extra', 'job-42']));
  });

  it('finds the card\'s earlier snapshot as the parent in a later job with other files, and settles a changed file as done', async () => {
    const config = configOf(newRepository(), { init_if_missing: true });
    const files = await makeFiles();
    expect(statusesOf(await exportJob(config, files.slice(0, 2)))).toEqual(['done', 'done']);
    expect(statusesOf(await exportJob(config, files, 2))).toEqual(['skipped', 'skipped', 'done']);
    await writeFile(files[1]!.path, Buffer.alloc(1234, 9));
    const changed: MediaFile[] = [{ ...files[1]!, size: 1234 }, files[2]!];
    expect(statusesOf(await exportJob(config, changed, 3))).toEqual(['done', 'skipped']);
  });

  it('fails a file that is not there as a read error and still snapshots the rest', async () => {
    const config = configOf(newRepository(), { init_if_missing: true });
    const files = await makeFiles();
    await rm(files[1]!.path);
    const results = await exportJob(config, files);
    expect(statusesOf(results)).toEqual(['done', 'failed', 'done']);
    expect(results[1]!.error).toBeTruthy();
  });

  // The real exit-3 path: stat succeeds on a mode-000 file, so the pre-check lets it through and restic itself reports it (an
  // `error` message with the item, then a summary). root reads it anyway, so the case needs the lane's unprivileged user.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('fails a file restic cannot read with its message and still makes the snapshot of the rest (POSIX only: mode 000 and not root)', async () => {
    const config = configOf(newRepository(), { init_if_missing: true });
    const files = await makeFiles();
    await chmod(files[1]!.path, 0o000);
    const results = await exportJob(config, files);
    await chmod(files[1]!.path, 0o644);
    expect(statusesOf(results)).toEqual(['done', 'failed', 'done']);
    expect(results[1]!.error).toMatch(new RegExp(`^${READ_ERROR_PREFIX}.*(?:permission denied|EACCES)`, 'i'));
    expect(results[1]!.error).not.toContain(PASSWORD);
    expect(await snapshotsOf(config)).toHaveLength(1);
    expect(results[0]!.location).toMatch(/^[0-9a-f]{8}:/);
  });

  // Task 198: paths into restic. On Windows the temp folder is already in 8.3 form (C:\Users\NAME~1\...), and these add what a card and a destination can
  // hold: letters outside ASCII, spaces, and a path past the 260 characters of MAX_PATH (restic and Node both reach it through the \\?\ form, and restic
  // prints it back in whichever form, which the verdicts are read through).
  it('backs up files whose paths hold non-ASCII letters and spaces or run past 260 characters, one verdict each, and finds them again', async () => {
    const card = await mkdtemp(path.join(dir, 'card-'));
    const deep = path.join(card, 'DCIM', 'Ünï cödé 日本 folder', ...Array.from({ length: 6 }, (_, i) => `${i}-${'long folder name '.repeat(3).trim()}`));
    expect(deep.length).toBeGreaterThan(260);
    await mkdir(deep, { recursive: true });
    const names = ['IMG 0001 é.JPG', 'ÜBER.JPG'];
    const files: MediaFile[] = [];
    for (const [i, name] of names.entries()) {
      const file = path.join(deep, name);
      await writeFile(file, Buffer.alloc(500 + i, i + 7));
      files.push({ path: file, relpath: `DCIM/${name}`, size: 500 + i, mtime: MTIME, kind: 'photo', fileRowId: i + 1 });
    }
    const config = configOf(newRepository(), { init_if_missing: true });
    expect(statusesOf(await exportJob(config, files, 1))).toEqual(['done', 'done']);
    expect(statusesOf(await exportJob(config, files, 2))).toEqual(['skipped', 'skipped']);
    expect(await snapshotsOf(config)).toHaveLength(2);
  });

  it('fails validate() and test() for a wrong password, and for a location with no repository', async () => {
    const repository = newRepository();
    const made = configOf(repository, { init_if_missing: true });
    expect(await resticExporter.create('lane', made).validate()).toEqual([]);
    const wrong = configOf(repository, { password: 'not the password' });
    expect(await resticExporter.create('lane', wrong).validate()).toEqual(['Wrong password for the repository']);
    expect(await resticExporter.create('lane', wrong).test!()).toEqual({ ok: false, message: 'Wrong password for the repository' });
    const empty = configOf(newRepository());
    const [problem] = await resticExporter.create('lane', empty).validate();
    expect(problem).toMatch(/^There is no repository at that location/);
  });

  it('creates the repository on an empty folder only with init_if_missing, and the Test says so', async () => {
    const repository = newRepository();
    await mkdir(repository, { recursive: true });
    const test = await resticExporter.create('lane', configOf(repository, { init_if_missing: true })).test!();
    expect(test).toEqual({ ok: true, message: 'There was no repository there, so a new one was created.' });
    expect(await resticExporter.create('lane', configOf(repository)).test!()).toEqual({ ok: true, message: 'Opened the repository.' });
  });

  // Design 5.4, "to verify" (Task 198): a restic that is killed mid-backup, by AIM's own tree killer and at once (what a cancel past its grace, or a
  // stop, does), cannot remove its lock. `restic backup --stdin` takes the repository lock before it reads a byte, so it is held waiting for input; AIM's
  // Restic exporter never uses --stdin, but a kill leaves the lock of any backup the same way. The lock is shared (`backup` is not exclusive), so
  // the next job needs no unlock: AIM runs no exclusive restic command (no forget, prune or check) and so leaves the stale lock to restic and the owner.
  it('leaves a stale lock when it is killed mid-backup through the tree killer, and the next job still backs up and skips as usual', async () => {
    const config = configOf(newRepository(), { init_if_missing: true });
    expect(await resticExporter.create('lane', config).validate()).toEqual([]);
    const locks = path.join(config.repository, 'locks');
    const locksNow = async (): Promise<string[]> => readdir(locks).catch(() => []);
    const child = spawn(RESTIC_BIN, ['backup', '--json', '--host', 'killed', '--stdin', '--stdin-filename', 'held.bin'], {
      env: { ...process.env, ...resticEnv(config) } as NodeJS.ProcessEnv,
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: process.platform !== 'win32', // a process group of its own, which the POSIX tree end signals
      windowsHide: true,
    });
    const exited = once(child, 'exit');
    try {
      // Waiting for the effect (the lock file), bounded: restic takes it within a second or so of starting.
      for (let waited = 0; (await locksNow()).length === 0; waited += 50) {
        if (waited > 20_000) throw new Error('restic took no lock within 20 s');
        await new Promise((resolve) => setTimeout(resolve, 50)); // NOSONAR S9382: polling for the lock file, one look after the other
      }
      expect(child.exitCode).toBeNull();
      await endTree(child.pid!, { platform: currentPlatform(), grace: false, fallback: (signal) => child.kill(signal) });
      await exited; // our own child's exit event: it is gone, by identity and not by its pid
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    expect(child.exitCode).not.toBe(0); // 1 on Windows, null with a signal elsewhere: never a clean end
    const stale = await locksNow();
    expect(stale).toHaveLength(1);
    const files = await makeFiles();
    expect(statusesOf(await exportJob(config, files, 1))).toEqual(['done', 'done', 'done']);
    expect(statusesOf(await exportJob(config, files, 2))).toEqual(['skipped', 'skipped', 'skipped']);
    // The job's own lock is gone and the killed one's is not: AIM does nothing about it, and nothing it runs needs it gone.
    expect(await locksNow()).toEqual(stale);
    expect(await snapshotsOf(config)).toHaveLength(2);
  });

  it('refuses a local repository outside the allowed roots without touching it', async () => {
    const outside = path.join(os.tmpdir(), `aim-restic-outside-${process.pid}`);
    expect(await resticExporter.create('lane', configOf(outside, { init_if_missing: true })).validate()).toEqual(['A local repository must be under AIM_ALLOWED_ROOTS']);
    expect(existsSync(outside)).toBe(false);
  });

  // Task 186: restic reads `-o` as a line of CSV and then splits `rclone.program` like a shell, so a tools-folder rclone in a folder with a
  // space must reach it quoted for both (the first version of this test failed on the CSV layer, as the real restic said). restic's
  // own PATH holds nothing but restic, so the only way it can start rclone is the option AIM passes.
  it.skipIf(!HAS_RCLONE)('backs up to an rclone: repository through the rclone in a tools folder whose path has a space', async () => {
    const real = (await resolveTool('rclone'))!.path;
    const tools = await mkdtemp(path.join(dir, 'my tools-'));
    // The extension is the program's own (`.exe` on Windows, where the lookup tries PATHEXT and a bare `rclone` is no program).
    const copy = path.join(tools, `rclone${path.extname(real)}`);
    // A link, not a copy of a 60 MB binary: the lane's disk is shared and busy, and the path restic is given is the link's, spaces and all.
    await linkProgram(real, copy);
    const onlyRestic = await mkdtemp(path.join(dir, 'path-'));
    await linkProgram(RESTIC_BIN, path.join(onlyRestic, path.basename(RESTIC_BIN)));
    await mkdir(path.join(configDir, 'rclone'), { recursive: true });
    await writeFile(path.join(configDir, 'rclone', 'rclone.conf'), '[loc]\ntype = local\n');
    const saved = { PATH: process.env.PATH, AIM_TOOLS_DIR: process.env.AIM_TOOLS_DIR };
    process.env.PATH = onlyRestic;
    process.env.AIM_TOOLS_DIR = tools;
    forgetTools();
    try {
      expect(await resolveTool('rclone')).toMatchObject({ path: copy, via: 'tools' });
      const repository = newRepository();
      const config = configOf(`rclone:loc:${repository}`, { init_if_missing: true });
      expect(await resticExporter.create('lane', config).validate()).toEqual([]);
      expect(statusesOf(await exportJob(config, await makeFiles()))).toEqual(['done', 'done', 'done']);
      // Read back as the local folder it is (restic run by hand has no rclone on its PATH).
      expect(await snapshotsOf(configOf(repository))).toHaveLength(1);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      forgetTools();
    }
  }, 90_000);
});
