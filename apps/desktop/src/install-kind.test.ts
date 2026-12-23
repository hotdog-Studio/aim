import { describe, expect, it } from 'vitest';
import { installKindOf } from './install-kind.ts';
import type { InstallKind } from './install-kind.ts';

const WIN_PROGRAM = String.raw`C:\Users\anna\AppData\Local\Programs\AIM\AIM.exe`;
const WIN_UNINSTALLER = String.raw`C:\Users\anna\AppData\Local\Programs\AIM\Uninstall AIM.exe`;
const APPIMAGE = '/home/anna/Applications/AIM-1.20.4-x86_64.AppImage';

/** `exists` that knows only the files it is given. */
const filesThat = (...files: string[]) => (file: string): boolean => files.includes(file);

describe('which kind of install this is', () => {
  const rows: Array<{ title: string; given: Parameters<typeof installKindOf>[0]; kind: InstallKind }> = [
    { title: 'Windows, packaged, with the uninstaller beside the program: the installer', given: { platform: 'win32', packaged: true, execPath: WIN_PROGRAM, appImage: undefined, exists: filesThat(WIN_UNINSTALLER) }, kind: 'installer' },
    { title: 'Windows, packaged, with no uninstaller: the zip', given: { platform: 'win32', packaged: true, execPath: WIN_PROGRAM, appImage: undefined, exists: filesThat() }, kind: 'zip' },
    { title: 'Windows, packaged, with an uninstaller in some other folder: the zip', given: { platform: 'win32', packaged: true, execPath: WIN_PROGRAM, appImage: undefined, exists: filesThat(String.raw`C:\Other\Uninstall AIM.exe`) }, kind: 'zip' },
    { title: 'Windows, not packaged: unpacked, whatever is beside the program', given: { platform: 'win32', packaged: false, execPath: WIN_PROGRAM, appImage: undefined, exists: filesThat(WIN_UNINSTALLER) }, kind: 'unpacked' },
    { title: 'Linux, packaged, with an AppImage file: the AppImage', given: { platform: 'linux', packaged: true, execPath: '/tmp/.mount_AIMa1b2c3/aim', appImage: APPIMAGE, exists: filesThat() }, kind: 'appimage' },
    { title: 'Linux, packaged, with no AppImage: unpacked', given: { platform: 'linux', packaged: true, execPath: '/opt/aim/aim', appImage: undefined, exists: filesThat() }, kind: 'unpacked' },
    { title: 'Linux, packaged, with a blank AppImage variable: unpacked', given: { platform: 'linux', packaged: true, execPath: '/opt/aim/aim', appImage: '', exists: filesThat() }, kind: 'unpacked' },
    { title: 'Linux, not packaged, even with an AppImage variable: unpacked', given: { platform: 'linux', packaged: false, execPath: '/clone/node_modules/electron/dist/electron', appImage: APPIMAGE, exists: filesThat() }, kind: 'unpacked' },
    { title: 'Linux never looks for an uninstaller', given: { platform: 'linux', packaged: true, execPath: '/opt/aim/aim', appImage: undefined, exists: () => true }, kind: 'unpacked' },
  ];

  it.each(rows)('$title', ({ given, kind }) => {
    expect(installKindOf(given)).toBe(kind);
  });

  it('asks only for the file named Uninstall AIM.exe in the folder of the program', () => {
    const asked: string[] = [];
    installKindOf({
      platform: 'win32',
      packaged: true,
      execPath: WIN_PROGRAM,
      appImage: undefined,
      exists: (file) => {
        asked.push(file);
        return false;
      },
    });
    expect(asked).toEqual([WIN_UNINSTALLER]);
  });

  it('reads a program path with forward slashes on Windows', () => {
    expect(installKindOf({ platform: 'win32', packaged: true, execPath: 'C:/Apps/AIM/AIM.exe', appImage: undefined, exists: filesThat(String.raw`C:\Apps\AIM\Uninstall AIM.exe`) })).toBe('installer');
  });
});
