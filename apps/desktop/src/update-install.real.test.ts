import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COPY_FOLDER, nodeInstallFiles, stageAppImage, stagedIntact } from './update-install.ts';

// The real file system calls of the staging that comes before an AppImage update is installed: the new file is put in a folder of its own next to the old AppImage, by a rename
// when that is one mount, else by a whole copy. Real folders and real files, small ones.
const SIZE = 2_000_000;
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A new folder under `parent`, removed after the case. */
function folderIn(parent: string): string {
  const made = mkdtempSync(path.join(parent, 'aim-update-install-'));
  folders.push(made);
  return made;
}

/** A downloaded update file of `SIZE` bytes in a new folder under `parent`: its path. */
function downloadIn(parent: string): string {
  const file = path.join(folderIn(parent), 'AIM-1.20.5-x86_64.AppImage');
  writeFileSync(file, Buffer.alloc(SIZE, 7), { mode: 0o755 });
  return file;
}

/** An old AppImage in a new folder under `parent`: its path. */
function oldAppImageIn(parent: string): string {
  const file = path.join(folderIn(parent), 'AIM-1.20.4-x86_64.AppImage');
  writeFileSync(file, 'old', { mode: 0o755 });
  return file;
}

describe('the refusals of the staging, and the real calls it makes', () => {
  it('a file that is gone, one of another size and a folder are each refused, and nothing is touched', async () => {
    const download = downloadIn(tmpdir());
    const appImage = oldAppImageIn(tmpdir());
    expect(await stageAppImage(nodeInstallFiles, appImage, { path: download, size: SIZE + 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/not the size/) });
    expect(await stageAppImage(nodeInstallFiles, appImage, { path: path.dirname(download), size: undefined })).toMatchObject({ ok: false, reason: expect.stringMatching(/not a file/) });
    expect(existsSync(download)).toBe(true);
    rmSync(download);
    expect(await stageAppImage(nodeInstallFiles, appImage, { path: download, size: SIZE })).toMatchObject({ ok: false, reason: expect.stringMatching(/is gone/) });
    expect(readdirSync(path.dirname(appImage))).toEqual([path.basename(appImage)]);
  });

  it('reads the free room of a real folder, and nothing of a folder that is not there', async () => {
    expect(nodeInstallFiles.freeBytes(tmpdir())).toBeGreaterThan(0);
    expect(nodeInstallFiles.freeBytes(path.join(tmpdir(), 'aim-no-such-folder'))).toBeUndefined();
  });

  it('makes a folder only once, renames and copies a file whole, and removes a folder with what is in it', async () => {
    const folder = path.join(folderIn(tmpdir()), 'copy');
    nodeInstallFiles.makeFolder(folder);
    expect(() => nodeInstallFiles.makeFolder(folder)).toThrow(/EEXIST/);
    const download = downloadIn(tmpdir());
    await nodeInstallFiles.copy(download, path.join(folder, 'AIM.AppImage'));
    expect(nodeInstallFiles.stat(path.join(folder, 'AIM.AppImage'))).toMatchObject({ size: SIZE, regular: true });
    await nodeInstallFiles.move(path.join(folder, 'AIM.AppImage'), path.join(folder, 'Moved.AppImage'));
    expect(nodeInstallFiles.stat(path.join(folder, 'AIM.AppImage'))).toBeUndefined();
    expect(nodeInstallFiles.stat(path.join(folder, 'Moved.AppImage'))).toMatchObject({ size: SIZE });
    nodeInstallFiles.remove(folder);
    expect(existsSync(folder)).toBe(false);
    expect(() => nodeInstallFiles.remove(folder)).not.toThrow();
  });
});

// Linux only: the mode bits (the copy runs as a program) and two real file systems (/dev/shm is a memory file system of its own beside the temp folder, in the lane container too).
describe.skipIf(process.platform !== 'linux')('the staging next to the old AppImage, over real files (Linux only: mode bits, and /dev/shm as a second file system)', () => {
  it('on one mount the file is renamed into the staging folder next to the old AppImage: nothing is copied, the cache no longer has it, and the cleanup removes the folder', async () => {
    const download = downloadIn(tmpdir());
    const appImage = oldAppImageIn(tmpdir());
    const plan = await stageAppImage(nodeInstallFiles, appImage, { path: download, size: SIZE });
    if (!plan.ok) throw new Error(`not staged: ${plan.detail}`);
    const staged = path.join(path.dirname(appImage), COPY_FOLDER, 'AIM-1.20.5-x86_64.AppImage');
    expect(plan.file).toBe(staged);
    expect(statSync(staged).size).toBe(SIZE);
    expect(existsSync(download)).toBe(false);
    expect(existsSync(appImage)).toBe(true);
    expect(stagedIntact(nodeInstallFiles, plan)).toBe(true);
    plan.cleanup();
    expect(readdirSync(path.dirname(appImage))).toEqual([path.basename(appImage)]);
    expect(stagedIntact(nodeInstallFiles, plan)).toBe(false);
  });

  it('copies the new file whole into the staging folder when the rename cannot cross to the old AppImage\'s file system, and renames it when it can', async () => {
    const download = downloadIn(tmpdir());
    const appImage = oldAppImageIn('/dev/shm');
    const otherSystem = statSync(download).dev !== statSync(path.dirname(appImage)).dev;
    const plan = await stageAppImage(nodeInstallFiles, appImage, { path: download, size: SIZE });
    if (!plan.ok) throw new Error(`not staged: ${plan.detail}`);
    const staged = path.join(path.dirname(appImage), COPY_FOLDER, 'AIM-1.20.5-x86_64.AppImage');
    expect(plan.file).toBe(staged);
    expect(statSync(staged).size).toBe(SIZE);
    expect(statSync(staged).mode & 0o111).not.toBe(0);
    expect(statSync(staged).dev).toBe(statSync(path.dirname(appImage)).dev);
    // Another file system: the cache keeps its file (it was copied); the same one: it was renamed away.
    expect(existsSync(download)).toBe(otherSystem);
    plan.cleanup();
    expect(readdirSync(path.dirname(appImage))).toEqual([path.basename(appImage)]);
    expect(existsSync(appImage)).toBe(true);
  });

  it('a stale staging folder from an earlier try is removed first, not mixed in', async () => {
    const download = downloadIn(tmpdir());
    const appImage = oldAppImageIn('/dev/shm');
    const stale = path.join(path.dirname(appImage), COPY_FOLDER);
    mkdirSync(stale);
    writeFileSync(path.join(stale, 'left-over'), 'x');
    const plan = await stageAppImage(nodeInstallFiles, appImage, { path: download, size: SIZE });
    if (!plan.ok) throw new Error(`not staged: ${plan.detail}`);
    expect(existsSync(path.join(stale, 'left-over'))).toBe(false);
    plan.cleanup();
  });
});
