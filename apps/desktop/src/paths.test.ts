import { defaultDirs } from '@aim/core/platform';
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { desktopPaths, isUnderOneDrive, pathOf } from './paths.ts';

const WIN_ENV = { LOCALAPPDATA: String.raw`C:\Users\anna\AppData\Local`, USERPROFILE: String.raw`C:\Users\anna` };
const WIN_KNOWN = { pictures: String.raw`C:\Users\anna\Pictures`, home: String.raw`C:\Users\anna` };
const LINUX_ENV = { HOME: '/home/anna' };
const LINUX_KNOWN = { pictures: '/home/anna/Pictures', home: '/home/anna' };

describe('desktopPaths: the folder table (design 6.3)', () => {
  it('Windows: the data folder is local app data, the config folder is inside it, the import folder is Pictures\\AIM', () => {
    expect(desktopPaths('win32', WIN_ENV, WIN_KNOWN)).toEqual({
      dataDir: String.raw`C:\Users\anna\AppData\Local\AIM`,
      configDir: String.raw`C:\Users\anna\AppData\Local\AIM\config`,
      logFile: String.raw`C:\Users\anna\AppData\Local\AIM\logs\aim.log`,
      settingsFile: String.raw`C:\Users\anna\AppData\Local\AIM\desktop.json`,
      importRoot: String.raw`C:\Users\anna\Pictures\AIM`,
    });
  });

  it('Linux: ~/.local/share/aim, the config folder inside it, Pictures/AIM where the desktop says Pictures is', () => {
    expect(desktopPaths('linux', LINUX_ENV, LINUX_KNOWN)).toEqual({
      dataDir: '/home/anna/.local/share/aim',
      configDir: '/home/anna/.local/share/aim/config',
      logFile: '/home/anna/.local/share/aim/logs/aim.log',
      settingsFile: '/home/anna/.local/share/aim/desktop.json',
      importRoot: '/home/anna/Pictures/AIM',
    });
    expect(desktopPaths('linux', LINUX_ENV, { ...LINUX_KNOWN, pictures: '/home/anna/Bilder' }).importRoot).toBe('/home/anna/Bilder/AIM');
  });

  it('Linux: an absolute XDG_DATA_HOME is the data folder; a relative one is ignored, as the core ignores it', () => {
    expect(desktopPaths('linux', { ...LINUX_ENV, XDG_DATA_HOME: '/data/xdg' }, LINUX_KNOWN).dataDir).toBe('/data/xdg/aim');
    expect(desktopPaths('linux', { ...LINUX_ENV, XDG_DATA_HOME: 'relative/xdg' }, LINUX_KNOWN).dataDir).toBe('/home/anna/.local/share/aim');
  });

  it('Windows: without LOCALAPPDATA the folder is <USERPROFILE>\\AppData\\Local, as the core has it', () => {
    const paths = desktopPaths('win32', { USERPROFILE: String.raw`C:\Users\anna` }, WIN_KNOWN);
    expect(paths.configDir).toBe(String.raw`C:\Users\anna\AppData\Local\AIM\config`);
  });

  it('takes the home folder from the system when the environment names none, and refuses when there is none at all', () => {
    expect(desktopPaths('linux', {}, LINUX_KNOWN).configDir).toBe('/home/anna/.local/share/aim/config');
    expect(desktopPaths('win32', {}, WIN_KNOWN).configDir).toBe(String.raw`C:\Users\anna\AppData\Local\AIM\config`);
    expect(() => desktopPaths('linux', {}, { pictures: '', home: '' })).toThrow(/home folder/);
  });

  it('does not read the config folder variable: the shell names the folder, serverEnv decides who wins', () => {
    expect(desktopPaths('linux', { ...LINUX_ENV, AIM_CONFIG_DIR: '/elsewhere' }, LINUX_KNOWN).configDir).toBe('/home/anna/.local/share/aim/config');
  });

  it('builds a user folder with a space and a non-ASCII letter without changing it (review focus 2)', () => {
    const env = { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local`, USERPROFILE: String.raw`C:\Users\José Müller` };
    const known = { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` };
    const paths = desktopPaths('win32', env, known);
    expect(paths.configDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\config`);
    expect(paths.logFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\logs\aim.log`);
    expect(paths.settingsFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\desktop.json`);
    expect(paths.importRoot).toBe(String.raw`C:\Users\José Müller\Pictures\AIM`);
    const linux = desktopPaths('linux', { HOME: '/home/josé müller' }, { pictures: '/home/josé müller/Bilder', home: '/home/josé müller' });
    expect(linux.configDir).toBe('/home/josé müller/.local/share/aim/config');
    expect(linux.importRoot).toBe('/home/josé müller/Bilder/AIM');
  });
});

describe('desktopPaths: the OneDrive rule (D119)', () => {
  const inOneDrive = { pictures: String.raw`C:\Users\anna\OneDrive\Pictures`, home: String.raw`C:\Users\anna` };

  it.each(['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'])('Windows: Pictures inside the folder %s names puts the import folder in the user folder', (name) => {
    const env = { ...WIN_ENV, [name]: String.raw`C:\Users\anna\OneDrive` };
    expect(desktopPaths('win32', env, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\AIM`);
    expect(isUnderOneDrive('win32', env, inOneDrive.pictures)).toBe(true);
  });

  it('Windows: a business OneDrive folder with a suffix, and a path in another case', () => {
    const env = { ...WIN_ENV, OneDriveCommercial: String.raw`C:\Users\anna\OneDrive - Contoso Ltd` };
    expect(desktopPaths('win32', env, { ...inOneDrive, pictures: String.raw`c:\users\ANNA\onedrive - contoso ltd\Pictures` }).importRoot).toBe(String.raw`C:\Users\anna\AIM`);
  });

  it('Windows: Pictures that is the OneDrive folder itself counts as inside it', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive\Pictures` };
    expect(isUnderOneDrive('win32', env, inOneDrive.pictures)).toBe(true);
  });

  it('Windows: a folder that only starts with the same letters is not inside it', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` };
    const pictures = String.raw`C:\Users\anna\OneDrive2\Pictures`;
    expect(isUnderOneDrive('win32', env, pictures)).toBe(false);
    expect(desktopPaths('win32', env, { ...inOneDrive, pictures }).importRoot).toBe(String.raw`C:\Users\anna\OneDrive2\Pictures\AIM`);
  });

  it('Windows: a trailing separator on either folder changes nothing', () => {
    const env = { ...WIN_ENV, OneDrive: 'C:\\Users\\anna\\OneDrive\\' };
    expect(isUnderOneDrive('win32', env, 'C:\\Users\\anna\\OneDrive\\Pictures\\')).toBe(true);
    expect(isUnderOneDrive('win32', { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` }, 'C:\\Users\\anna\\OneDrive\\')).toBe(true);
    expect(isUnderOneDrive('win32', env, 'C:\\Users\\anna\\Pictures\\')).toBe(false);
  });

  it('Windows: a folder inside OneDrive whose name starts with two dots is inside it, and a sibling is not', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` };
    expect(isUnderOneDrive('win32', env, String.raw`C:\Users\anna\OneDrive\..x\Pictures`)).toBe(true);
    expect(isUnderOneDrive('win32', env, String.raw`C:\Users\anna\..OneDrive\Pictures`)).toBe(false);
    expect(isUnderOneDrive('win32', env, String.raw`C:\Users\anna\Pictures`)).toBe(false);
  });

  it('Windows: Pictures outside OneDrive, no variable, and an empty variable all keep Pictures\\AIM', () => {
    expect(desktopPaths('win32', { ...WIN_ENV, OneDrive: String.raw`D:\Cloud\OneDrive` }, WIN_KNOWN).importRoot).toBe(String.raw`C:\Users\anna\Pictures\AIM`);
    expect(desktopPaths('win32', WIN_ENV, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\OneDrive\Pictures\AIM`);
    expect(desktopPaths('win32', { ...WIN_ENV, OneDrive: '', OneDriveConsumer: '  ' }, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\OneDrive\Pictures\AIM`);
  });

  it('Windows: a OneDrive folder on another drive does not capture Pictures on this one', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`D:\OneDrive` };
    expect(isUnderOneDrive('win32', env, String.raw`C:\OneDrive\Pictures`)).toBe(false);
  });

  it('Linux has no such rule, whatever the variables say', () => {
    const env = { ...LINUX_ENV, OneDrive: '/home/anna/OneDrive' };
    expect(isUnderOneDrive('linux', env, '/home/anna/OneDrive/Pictures')).toBe(false);
    expect(desktopPaths('linux', env, { pictures: '/home/anna/OneDrive/Pictures', home: '/home/anna' }).importRoot).toBe('/home/anna/OneDrive/Pictures/AIM');
  });
});

describe('desktopPaths and the core: one rule for the config folder (ruling of Task 217)', () => {
  const rows = [
    { platform: 'win32' as const, env: WIN_ENV, known: WIN_KNOWN },
    { platform: 'win32' as const, env: { USERPROFILE: String.raw`C:\Users\José Müller` }, known: { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` } },
    { platform: 'linux' as const, env: LINUX_ENV, known: LINUX_KNOWN },
    { platform: 'linux' as const, env: { ...LINUX_ENV, XDG_DATA_HOME: '/srv/xdg' }, known: LINUX_KNOWN },
    { platform: 'linux' as const, env: { ...LINUX_ENV, XDG_DATA_HOME: 'not/absolute' }, known: LINUX_KNOWN },
    { platform: 'linux' as const, env: { HOME: '/home/josé müller', XDG_DATA_HOME: '' }, known: { pictures: '/home/josé müller/Pictures', home: '/home/josé müller' } },
  ];

  it.each(rows)('the same folder as the core gives with AIM_DESKTOP=1: $platform $env', ({ platform, env, known }) => {
    const core = defaultDirs(platform, { ...env, AIM_DESKTOP: '1' });
    expect(desktopPaths(platform, env, known).configDir).toBe(core.configDir);
  });
});

describe('pathOf: the one place a platform picks its path module', () => {
  it('is path.win32 for Windows and path.posix for Linux, on any machine', () => {
    expect(pathOf('win32')).toBe(path.win32);
    expect(pathOf('linux')).toBe(path.posix);
  });
});
