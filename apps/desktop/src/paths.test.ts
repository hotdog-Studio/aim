import { defaultDirs } from '@aim/core/platform';
import { describe, expect, it } from 'vitest';
import { desktopPaths, isUnderOneDrive, pathOf } from './paths.ts';

const WIN_ENV = { LOCALAPPDATA: String.raw`C:\Users\anna\AppData\Local`, USERPROFILE: String.raw`C:\Users\anna` };
const WIN_KNOWN = { pictures: String.raw`C:\Users\anna\Pictures`, home: String.raw`C:\Users\anna` };

describe('desktopPaths: the folder table', () => {
  it('the data folder is local app data, the config folder is inside it, the import folder is Pictures\\AIM', () => {
    expect(desktopPaths('win32', WIN_ENV, WIN_KNOWN)).toEqual({
      dataDir: String.raw`C:\Users\anna\AppData\Local\AIM`,
      configDir: String.raw`C:\Users\anna\AppData\Local\AIM\config`,
      logFile: String.raw`C:\Users\anna\AppData\Local\AIM\logs\aim.log`,
      settingsFile: String.raw`C:\Users\anna\AppData\Local\AIM\desktop.json`,
      importRoot: String.raw`C:\Users\anna\Pictures\AIM`,
    });
  });

  it('without LOCALAPPDATA the folder is <USERPROFILE>\\AppData\\Local, as the core has it', () => {
    const paths = desktopPaths('win32', { USERPROFILE: String.raw`C:\Users\anna` }, WIN_KNOWN);
    expect(paths.configDir).toBe(String.raw`C:\Users\anna\AppData\Local\AIM\config`);
  });

  it('takes the home folder from the system when the environment names none, and refuses when there is none at all', () => {
    expect(desktopPaths('win32', {}, WIN_KNOWN).configDir).toBe(String.raw`C:\Users\anna\AppData\Local\AIM\config`);
    expect(() => desktopPaths('win32', {}, { pictures: '', home: '' })).toThrow(/home folder/);
  });

  it('does not read the config folder variable: the shell names the folder, serverEnv decides who wins', () => {
    expect(desktopPaths('win32', { ...WIN_ENV, AIM_CONFIG_DIR: String.raw`D:\elsewhere` }, WIN_KNOWN).configDir).toBe(String.raw`C:\Users\anna\AppData\Local\AIM\config`);
  });

  it('builds a user folder with a space and a non-ASCII letter without changing it', () => {
    const env = { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local`, USERPROFILE: String.raw`C:\Users\José Müller` };
    const known = { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` };
    const paths = desktopPaths('win32', env, known);
    expect(paths.configDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\config`);
    expect(paths.logFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\logs\aim.log`);
    expect(paths.settingsFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\desktop.json`);
    expect(paths.importRoot).toBe(String.raw`C:\Users\José Müller\Pictures\AIM`);
  });
});

describe('desktopPaths: the OneDrive rule', () => {
  const inOneDrive = { pictures: String.raw`C:\Users\anna\OneDrive\Pictures`, home: String.raw`C:\Users\anna` };

  it.each(['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'])('Pictures inside the folder %s names puts the import folder in the user folder', (name) => {
    const env = { ...WIN_ENV, [name]: String.raw`C:\Users\anna\OneDrive` };
    expect(desktopPaths('win32', env, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\AIM`);
    expect(isUnderOneDrive('win32', env, inOneDrive.pictures)).toBe(true);
  });

  it('a business OneDrive folder with a suffix, and a path in another case', () => {
    const env = { ...WIN_ENV, OneDriveCommercial: String.raw`C:\Users\anna\OneDrive - Contoso Ltd` };
    expect(desktopPaths('win32', env, { ...inOneDrive, pictures: String.raw`c:\users\ANNA\onedrive - contoso ltd\Pictures` }).importRoot).toBe(String.raw`C:\Users\anna\AIM`);
  });

  it('Pictures that is the OneDrive folder itself counts as inside it', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive\Pictures` };
    expect(isUnderOneDrive('win32', env, inOneDrive.pictures)).toBe(true);
  });

  it('a folder that only starts with the same letters is not inside it', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` };
    const pictures = String.raw`C:\Users\anna\OneDrive2\Pictures`;
    expect(isUnderOneDrive('win32', env, pictures)).toBe(false);
    expect(desktopPaths('win32', env, { ...inOneDrive, pictures }).importRoot).toBe(String.raw`C:\Users\anna\OneDrive2\Pictures\AIM`);
  });

  it('a trailing separator on either folder changes nothing', () => {
    const env = { ...WIN_ENV, OneDrive: 'C:\\Users\\anna\\OneDrive\\' };
    expect(isUnderOneDrive('win32', env, 'C:\\Users\\anna\\OneDrive\\Pictures\\')).toBe(true);
    expect(isUnderOneDrive('win32', { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` }, 'C:\\Users\\anna\\OneDrive\\')).toBe(true);
    expect(isUnderOneDrive('win32', env, 'C:\\Users\\anna\\Pictures\\')).toBe(false);
  });

  it('a folder inside OneDrive whose name starts with two dots is inside it, and a sibling is not', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` };
    expect(isUnderOneDrive('win32', env, String.raw`C:\Users\anna\OneDrive\..x\Pictures`)).toBe(true);
    expect(isUnderOneDrive('win32', env, String.raw`C:\Users\anna\..OneDrive\Pictures`)).toBe(false);
    expect(isUnderOneDrive('win32', env, String.raw`C:\Users\anna\Pictures`)).toBe(false);
  });

  it('Pictures outside OneDrive, no variable, and an empty variable all keep Pictures\\AIM', () => {
    expect(desktopPaths('win32', { ...WIN_ENV, OneDrive: String.raw`D:\Cloud\OneDrive` }, WIN_KNOWN).importRoot).toBe(String.raw`C:\Users\anna\Pictures\AIM`);
    expect(desktopPaths('win32', WIN_ENV, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\OneDrive\Pictures\AIM`);
    expect(desktopPaths('win32', { ...WIN_ENV, OneDrive: '', OneDriveConsumer: '  ' }, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\OneDrive\Pictures\AIM`);
  });

  it('a OneDrive folder on another drive does not capture Pictures on this one', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`D:\OneDrive` };
    expect(isUnderOneDrive('win32', env, String.raw`C:\OneDrive\Pictures`)).toBe(false);
  });

  it('is a Windows rule only: on Linux no folder counts as inside OneDrive', () => {
    expect(isUnderOneDrive('linux', { OneDrive: '/home/anna/OneDrive' }, '/home/anna/OneDrive/Pictures')).toBe(false);
  });
});

describe('pathOf', () => {
  it('is the Windows rules for win32 and the POSIX rules for linux, whatever machine this runs on', () => {
    expect(pathOf('win32').join('C:\\a', 'b')).toBe(String.raw`C:\a\b`);
    expect(pathOf('linux').join('/a', 'b')).toBe('/a/b');
    expect(pathOf('linux').dirname('/home/anna/.local/state/AIM/logs/aim.log')).toBe('/home/anna/.local/state/AIM/logs');
  });
});

describe('desktopPaths on Linux: the folder table', () => {
  const HOME = '/home/José Müller';
  const ENV = { HOME };
  const KNOWN = { pictures: '/home/José Müller/Bilder', home: HOME };

  it('the data folder is <home>/.local/share/AIM, the log is under the state folder, the import folder is Pictures/AIM', () => {
    expect(desktopPaths('linux', ENV, KNOWN)).toEqual({
      dataDir: '/home/José Müller/.local/share/AIM',
      configDir: '/home/José Müller/.local/share/AIM/config',
      logFile: '/home/José Müller/.local/state/AIM/logs/aim.log',
      settingsFile: '/home/José Müller/.local/share/AIM/desktop.json',
      importRoot: '/home/José Müller/Bilder/AIM',
    });
  });

  it('without a Pictures folder the import folder is <home>/Pictures/AIM', () => {
    expect(desktopPaths('linux', ENV, { pictures: '', home: HOME }).importRoot).toBe('/home/José Müller/Pictures/AIM');
  });

  it('XDG_DATA_HOME and XDG_STATE_HOME that are absolute name the data and the log folders', () => {
    const paths = desktopPaths('linux', { ...ENV, XDG_DATA_HOME: '/srv/data', XDG_STATE_HOME: '/srv/state' }, KNOWN);
    expect(paths.dataDir).toBe('/srv/data/AIM');
    expect(paths.configDir).toBe('/srv/data/AIM/config');
    expect(paths.settingsFile).toBe('/srv/data/AIM/desktop.json');
    expect(paths.logFile).toBe('/srv/state/AIM/logs/aim.log');
  });

  it('XDG_DATA_HOME and XDG_STATE_HOME that are relative or empty are ignored, as the specification says', () => {
    for (const bad of ['data', './data', '', '~/data']) {
      const paths = desktopPaths('linux', { ...ENV, XDG_DATA_HOME: bad, XDG_STATE_HOME: bad }, KNOWN);
      expect(paths.dataDir, bad).toBe('/home/José Müller/.local/share/AIM');
      expect(paths.logFile, bad).toBe('/home/José Müller/.local/state/AIM/logs/aim.log');
    }
  });

  it('takes the home folder from the system when HOME is not set or is not absolute, and refuses when there is none at all', () => {
    for (const home of [undefined, '', 'anna']) {
      expect(desktopPaths('linux', { HOME: home }, KNOWN).dataDir, String(home)).toBe('/home/José Müller/.local/share/AIM');
    }
    expect(() => desktopPaths('linux', {}, { pictures: '', home: '' })).toThrow(/home folder/);
    expect(() => desktopPaths('linux', { HOME: 'relative' }, { pictures: '', home: '' })).toThrow(/home folder/);
  });

  it('needs no home folder when both XDG folders are absolute and Pictures is named', () => {
    const paths = desktopPaths('linux', { XDG_DATA_HOME: '/srv/data', XDG_STATE_HOME: '/srv/state' }, { pictures: '/srv/pics', home: '' });
    expect(paths.configDir).toBe('/srv/data/AIM/config');
    expect(paths.importRoot).toBe('/srv/pics/AIM');
  });

  it('has no OneDrive rule: a Pictures folder under a folder called OneDrive is kept as it is, and the environment variable changes nothing', () => {
    const pictures = '/home/José Müller/OneDrive/Pictures';
    expect(desktopPaths('linux', { ...ENV, OneDrive: '/home/José Müller/OneDrive' }, { pictures, home: HOME }).importRoot).toBe('/home/José Müller/OneDrive/Pictures/AIM');
    expect(desktopPaths('linux', ENV, { pictures, home: HOME }).importRoot).toBe('/home/José Müller/OneDrive/Pictures/AIM');
  });

  it('does not read the config folder variable: the shell names the folder, serverEnv decides who wins', () => {
    expect(desktopPaths('linux', { ...ENV, AIM_CONFIG_DIR: '/elsewhere' }, KNOWN).configDir).toBe('/home/José Müller/.local/share/AIM/config');
  });
});

describe('desktopPaths and the core: one rule for the config folder', () => {
  const rows = [
    { platform: 'win32' as const, env: WIN_ENV, known: WIN_KNOWN },
    { platform: 'win32' as const, env: { USERPROFILE: String.raw`C:\Users\José Müller` }, known: { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` } },
    { platform: 'linux' as const, env: { HOME: '/home/José Müller' }, known: { pictures: '/home/José Müller/Bilder', home: '/home/José Müller' } },
    { platform: 'linux' as const, env: { HOME: '/home/anna', XDG_DATA_HOME: '/srv/data' }, known: { pictures: '', home: '/home/anna' } },
    { platform: 'linux' as const, env: { HOME: '/home/anna', XDG_DATA_HOME: 'relative' }, known: { pictures: '', home: '/home/anna' } },
    { platform: 'linux' as const, env: {}, known: { pictures: '', home: '/home/from-the-system' } },
  ];

  it.each(rows)('the same folder as the core gives with AIM_DESKTOP=1: $platform $env', ({ platform, env, known }) => {
    const core = defaultDirs(platform, { ...env, AIM_DESKTOP: '1' }, () => known.home);
    expect(desktopPaths(platform, env, known).configDir).toBe(core.configDir);
  });

  it('the default import folder is the core\'s when the system names no Pictures folder', () => {
    const known = { pictures: '', home: '/home/anna' };
    const core = defaultDirs('linux', { HOME: '/home/anna', AIM_DESKTOP: '1' });
    expect(desktopPaths('linux', { HOME: '/home/anna' }, known).importRoot).toBe(core.importRoot);
  });
});

