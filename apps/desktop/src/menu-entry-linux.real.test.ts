import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopEntryText, nodeEntryFs, nodeEntrySyncFs } from './desktop-file.ts';
import { ICON_SIZES, createMenuEntry, iconFile, menuEntryFile } from './menu-entry-linux.ts';

// The applications-menu entry on the real file system in a temporary folder: the home has a space and a letter outside ASCII, the AppImage sits under it, and the
// shipped icons are real files. The program that refreshes the menu database is not run here.
const folders: string[] = [];
const temporary = (): string => {
  const folder = mkdtempSync(`${tmpdir()}/aim-menu-entry-`).replaceAll('\\', '/');
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function setUp() {
  const root = temporary();
  const home = `${root}/José Müller`;
  const appImage = `${home}/AIM apps/AIM-1.20.1-linux-x86_64.AppImage`;
  const iconsDir = `${root}/resources/icons/linux`;
  mkdirSync(iconsDir, { recursive: true });
  for (const size of ICON_SIZES) writeFileSync(`${iconsDir}/${size}x${size}.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, size & 0xff, 0xff]));
  const env = { HOME: home };
  const log = vi.fn();
  const control = createMenuEntry({ env, home, appImage, iconsDir, fs: nodeEntryFs, syncFs: nodeEntrySyncFs, run: () => Promise.resolve(''), find: () => Promise.resolve(undefined), log });
  return { home, env, appImage, iconsDir, control, log };
}

describe('the menu entry on the real file system', () => {
  it('on writes the entry and the seven icons, whole, under the data home', async () => {
    const { control, env, home, appImage, iconsDir } = setUp();
    await control.set(true);
    expect(readFileSync(menuEntryFile(env, home), 'utf8')).toBe(desktopEntryText({ appImage, autostart: false }));
    for (const size of ICON_SIZES) expect(readFileSync(iconFile(env, home, size)).equals(readFileSync(`${iconsDir}/${size}x${size}.png`))).toBe(true);
    expect(readdirSync(`${home}/.local/share/applications`)).toEqual(['io.github.hotdog-studio.aim.desktop']);
  });

  it('off removes the entry and the icons and leaves the other files of the folders', async () => {
    const { control, env, home } = setUp();
    await control.set(true);
    writeFileSync(`${home}/.local/share/applications/other.desktop`, 'x');
    await control.set(false);
    expect(readdirSync(`${home}/.local/share/applications`)).toEqual(['other.desktop']);
    expect(() => readFileSync(iconFile(env, home, 48))).toThrow();
  });

  it('a start after the AppImage moved points the entry at the new file, and a start after the entry was deleted does not make it again', async () => {
    const { control, env, home, appImage, iconsDir, log } = setUp();
    await expect(control.reconcile({ menuEntry: true, menuEntryWritten: false })).resolves.toMatchObject({ kind: 'own', settings: { menuEntry: true, menuEntryWritten: true } });
    const moved = `${home}/Downloads/AIM-1.20.2-linux-x86_64.AppImage`;
    const next = createMenuEntry({ env, home, appImage: moved, iconsDir, fs: nodeEntryFs, syncFs: nodeEntrySyncFs, run: () => Promise.resolve(''), find: () => Promise.resolve(undefined), log });
    await next.reconcile({ menuEntry: true, menuEntryWritten: true });
    expect(readFileSync(menuEntryFile(env, home), 'utf8')).toBe(desktopEntryText({ appImage: moved, autostart: false }));
    expect(readFileSync(menuEntryFile(env, home), 'utf8')).not.toContain(appImage);
    rmSync(menuEntryFile(env, home));
    await expect(next.reconcile({ menuEntry: true, menuEntryWritten: true })).resolves.toMatchObject({ settings: { menuEntry: false, menuEntryWritten: true } });
    expect(() => readFileSync(menuEntryFile(env, home))).toThrow();
  });

  it('an update that renames the AppImage re-points the entry at once, and an entry that is gone stays gone', async () => {
    const { control, env, home, appImage } = setUp();
    await control.set(true);
    const renamed = `${home}/AIM apps/AIM-1.20.4-linux-x86_64.AppImage`;
    control.repoint(renamed);
    expect(readFileSync(menuEntryFile(env, home), 'utf8')).toBe(desktopEntryText({ appImage: renamed, autostart: false }));
    expect(readFileSync(menuEntryFile(env, home), 'utf8')).not.toContain(appImage);
    rmSync(menuEntryFile(env, home));
    control.repoint(renamed);
    expect(() => readFileSync(menuEntryFile(env, home))).toThrow();
  });

  it('another program\'s entry for the same AppImage makes it elsewhere, and AIM then removes its own', async () => {
    const { control, env, home, appImage } = setUp();
    await control.set(true);
    writeFileSync(`${home}/.local/share/applications/appimagelauncher.desktop`, `[Desktop Entry]\nType=Application\nName=AIM\nExec="${appImage}" %U\n`);
    await expect(control.kind()).resolves.toBe('elsewhere');
    await expect(control.reconcile({ menuEntry: true, menuEntryWritten: true })).resolves.toMatchObject({ kind: 'elsewhere', settings: { menuEntry: true, menuEntryWritten: false } });
    expect(readdirSync(`${home}/.local/share/applications`)).toEqual(['appimagelauncher.desktop']);
    expect(() => readFileSync(iconFile(env, home, 16))).toThrow();
  });

  it('an unwritable data home: the error reaches the caller and nothing is left', async () => {
    const { control, home } = setUp();
    // A file where the data home's folder should be: no folder can be made below it.
    mkdirSync(`${home}/.local`, { recursive: true });
    writeFileSync(`${home}/.local/share`, 'a file, not a folder');
    await expect(control.set(true)).rejects.toThrow();
    expect(readFileSync(`${home}/.local/share`, 'utf8')).toBe('a file, not a folder');
  });
});
