import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COPY_FOLDER, checkAppImageInstall, nodeInstallFiles, prepareAppImageInstall } from './update-install.ts';

// The real file system calls of the check and the copy that come before an AppImage update is installed. A new AppImage that is on the same file system as the old one is moved
// by a rename; one on another file system is first copied whole into a folder of its own next to the old AppImage. Real folders and real files, small ones.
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

describe('the check of the downloaded file, over real files', () => {
  it('on one file system the install moves the downloaded file itself, and nothing is copied', () => {
    const download = downloadIn(tmpdir());
    const appImage = oldAppImageIn(tmpdir());
    const plan = prepareAppImageInstall(nodeInstallFiles, appImage, { path: download, size: SIZE });
    expect(plan).toMatchObject({ ok: true, file: download });
    expect(existsSync(path.join(path.dirname(appImage), COPY_FOLDER))).toBe(false);
  });

  it('a file that is gone, one of another size and a folder are each refused, and the old file is untouched', () => {
    const download = downloadIn(tmpdir());
    const appImage = oldAppImageIn(tmpdir());
    expect(checkAppImageInstall(nodeInstallFiles, appImage, { path: download, size: SIZE + 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/not the size/) });
    expect(checkAppImageInstall(nodeInstallFiles, appImage, { path: path.dirname(download), size: undefined })).toMatchObject({ ok: false, reason: expect.stringMatching(/not a file/) });
    rmSync(download);
    expect(checkAppImageInstall(nodeInstallFiles, appImage, { path: download, size: SIZE })).toMatchObject({ ok: false, reason: expect.stringMatching(/is gone/) });
    expect(existsSync(appImage)).toBe(true);
  });

  it('reads the free room of a real folder, and nothing of a folder that is not there', () => {
    expect(nodeInstallFiles.freeBytes(tmpdir())).toBeGreaterThan(0);
    expect(nodeInstallFiles.freeBytes(path.join(tmpdir(), 'aim-no-such-folder'))).toBeUndefined();
  });

  it('makes a folder only once, copies a file whole and removes a folder with what is in it', () => {
    const folder = path.join(folderIn(tmpdir()), 'copy');
    nodeInstallFiles.makeFolder(folder);
    expect(() => nodeInstallFiles.makeFolder(folder)).toThrow(/EEXIST/);
    const download = downloadIn(tmpdir());
    nodeInstallFiles.copy(download, path.join(folder, 'AIM.AppImage'));
    expect(nodeInstallFiles.stat(path.join(folder, 'AIM.AppImage'))).toMatchObject({ size: SIZE, regular: true });
    nodeInstallFiles.remove(folder);
    expect(existsSync(folder)).toBe(false);
    expect(() => nodeInstallFiles.remove(folder)).not.toThrow();
  });
});

// Linux only: the mode bits (the copy runs as a program) and two real file systems (/dev/shm is a memory file system of its own beside the temp folder, in the lane container too).
describe.skipIf(process.platform !== 'linux')('the copy next to the old AppImage, over real files (Linux only: mode bits, and /dev/shm as a second file system)', () => {
  it('copies the new file whole into its own folder next to the old AppImage when it is on another file system, and renames when it is not', () => {
    const download = downloadIn(tmpdir());
    const appImage = oldAppImageIn('/dev/shm');
    const otherSystem = statSync(download).dev !== statSync(path.dirname(appImage)).dev;
    const plan = prepareAppImageInstall(nodeInstallFiles, appImage, { path: download, size: SIZE });
    if (!plan.ok) throw new Error(`not prepared: ${plan.detail}`);
    if (otherSystem) {
      const copy = path.join(path.dirname(appImage), COPY_FOLDER, 'AIM-1.20.5-x86_64.AppImage');
      expect(plan.file).toBe(copy);
      expect(statSync(copy).size).toBe(SIZE);
      expect(statSync(copy).mode & 0o111).not.toBe(0);
      expect(statSync(copy).dev).toBe(statSync(path.dirname(appImage)).dev);
      expect(existsSync(download)).toBe(true);
      plan.cleanup();
      expect(readdirSync(path.dirname(appImage))).toEqual([path.basename(appImage)]);
    } else {
      expect(plan.file).toBe(download);
    }
    expect(existsSync(appImage)).toBe(true);
  });

  it('a stale copy folder from an earlier try is removed first, not mixed in', () => {
    const download = downloadIn(tmpdir());
    const appImage = oldAppImageIn('/dev/shm');
    const stale = path.join(path.dirname(appImage), COPY_FOLDER);
    mkdirSync(stale);
    writeFileSync(path.join(stale, 'left-over'), 'x');
    const plan = prepareAppImageInstall(nodeInstallFiles, appImage, { path: download, size: SIZE });
    if (!plan.ok) throw new Error(`not prepared: ${plan.detail}`);
    expect(existsSync(path.join(stale, 'left-over'))).toBe(false);
    plan.cleanup();
  });
});
