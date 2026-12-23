import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { linuxAutostart } from './autostart-linux.ts';
import { desktopEntryText, nodeEntryFs, nodeEntrySyncFs } from './desktop-file.ts';

const APP_IMAGE = '/home/anna/Apps/AIM-1.20.1-linux-x86_64.AppImage';
const OLD_APP_IMAGE = '/home/anna/Apps/AIM-1.20.0-linux-x86_64.AppImage';
const entry = (appImage: string): string => desktopEntryText({ appImage, autostart: true });

// The real file system in a temporary folder. The entry file is named with forward slashes, which both systems accept, because the entry's places are Linux paths.
const folders: string[] = [];
const temporary = (): string => {
  const folder = mkdtempSync(`${tmpdir()}/aim-autostart-`).replaceAll('\\', '/');
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('the autostart entry on the real file system', () => {
  it('on writes the folder and the exact text and off removes the file', async () => {
    const file = `${temporary()}/home/.config/autostart/io.github.hotdog-studio.aim.desktop`;
    const control = linuxAutostart({ file, appImage: APP_IMAGE, fs: nodeEntryFs, syncFs: nodeEntrySyncFs });
    await expect(control.read()).resolves.toBe(false);
    await control.apply(true);
    expect(readFileSync(file, 'utf8')).toBe(entry(APP_IMAGE));
    await expect(control.read()).resolves.toBe(true);
    await control.apply(false);
    await expect(control.read()).resolves.toBe(false);
    await expect(control.apply(false)).resolves.toBeUndefined();
  });

  it('an entry naming an older file is replaced, in a folder that already holds other autostart files', async () => {
    const folder = `${temporary()}/autostart`;
    const file = `${folder}/io.github.hotdog-studio.aim.desktop`;
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, entry(OLD_APP_IMAGE));
    writeFileSync(`${folder}/other.desktop`, 'x');
    const control = linuxAutostart({ file, appImage: APP_IMAGE, fs: nodeEntryFs, syncFs: nodeEntrySyncFs });
    await expect(control.sync()).resolves.toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(entry(APP_IMAGE));
    expect(readFileSync(`${folder}/other.desktop`, 'utf8')).toBe('x');
  });

  it('an update that renames the AppImage re-points the entry at once, and a switched-off entry is left as it is', () => {
    const folder = `${temporary()}/autostart`;
    const file = `${folder}/io.github.hotdog-studio.aim.desktop`;
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, entry(OLD_APP_IMAGE));
    const control = linuxAutostart({ file, appImage: OLD_APP_IMAGE, fs: nodeEntryFs, syncFs: nodeEntrySyncFs });
    control.repoint?.(APP_IMAGE);
    expect(readFileSync(file, 'utf8')).toBe(entry(APP_IMAGE));
    const off = `${entry(OLD_APP_IMAGE)}Hidden=true\n`;
    writeFileSync(file, off);
    control.repoint?.(APP_IMAGE);
    expect(readFileSync(file, 'utf8')).toBe(off);
  });

  it('an entry the desktop switched off is left as it is, and switching on makes a fresh one', async () => {
    const folder = `${temporary()}/autostart`;
    const file = `${folder}/io.github.hotdog-studio.aim.desktop`;
    mkdirSync(folder, { recursive: true });
    const off = `${entry(APP_IMAGE)}Hidden=true\n`;
    writeFileSync(file, off);
    const control = linuxAutostart({ file, appImage: APP_IMAGE, fs: nodeEntryFs, syncFs: nodeEntrySyncFs });
    await expect(control.sync()).resolves.toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(off);
    await control.apply(true);
    expect(readFileSync(file, 'utf8')).toBe(entry(APP_IMAGE));
  });

  it('a file that is not there reads as none and any other failure as a failure', async () => {
    const folder = temporary();
    await expect(nodeEntryFs.read(`${folder}/nothing.desktop`)).resolves.toBeUndefined();
    await expect(nodeEntryFs.read(folder)).rejects.toThrow();
    await expect(nodeEntryFs.remove(`${folder}/nothing.desktop`)).resolves.toBeUndefined();
  });

  it('makes a folder that is already there without a failure', async () => {
    const folder = `${temporary()}/applications`;
    await nodeEntryFs.makeFolder(folder);
    await expect(nodeEntryFs.makeFolder(folder)).resolves.toBeUndefined();
    await nodeEntryFs.write(`${folder}/a.desktop`, 'x');
    await expect(nodeEntryFs.read(`${folder}/a.desktop`)).resolves.toBe('x');
  });
});
