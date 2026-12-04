import { defaultDirs } from '@aim/core/platform';
import { describe, expect, it } from 'vitest';
import { desktopPaths, isUnderOneDrive } from './paths.ts';

const WIN_ENV = { LOCALAPPDATA: String.raw`C:\Users\anna\AppData\Local`, USERPROFILE: String.raw`C:\Users\anna` };
const WIN_KNOWN = { pictures: String.raw`C:\Users\anna\Pictures`, home: String.raw`C:\Users\anna` };

describe('desktopPaths: the folder table (design 6.3)', () => {
  it('the data folder is local app data, the config folder is inside it, the import folder is Pictures\\AIM', () => {
    expect(desktopPaths(WIN_ENV, WIN_KNOWN)).toEqual({
      dataDir: String.raw`C:\Users\anna\AppData\Local\AIM`,
      configDir: String.raw`C:\Users\anna\AppData\Local\AIM\config`,
      logFile: String.raw`C:\Users\anna\AppData\Local\AIM\logs\aim.log`,
      settingsFile: String.raw`C:\Users\anna\AppData\Local\AIM\desktop.json`,
      importRoot: String.raw`C:\Users\anna\Pictures\AIM`,
    });
  });

  it('without LOCALAPPDATA the folder is <USERPROFILE>\\AppData\\Local, as the core has it', () => {
    const paths = desktopPaths({ USERPROFILE: String.raw`C:\Users\anna` }, WIN_KNOWN);
    expect(paths.configDir).toBe(String.raw`C:\Users\anna\AppData\Local\AIM\config`);
  });

  it('takes the home folder from the system when the environment names none, and refuses when there is none at all', () => {
    expect(desktopPaths({}, WIN_KNOWN).configDir).toBe(String.raw`C:\Users\anna\AppData\Local\AIM\config`);
    expect(() => desktopPaths({}, { pictures: '', home: '' })).toThrow(/home folder/);
  });

  it('does not read the config folder variable: the shell names the folder, serverEnv decides who wins', () => {
    expect(desktopPaths({ ...WIN_ENV, AIM_CONFIG_DIR: String.raw`D:\elsewhere` }, WIN_KNOWN).configDir).toBe(String.raw`C:\Users\anna\AppData\Local\AIM\config`);
  });

  it('builds a user folder with a space and a non-ASCII letter without changing it (review focus 2)', () => {
    const env = { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local`, USERPROFILE: String.raw`C:\Users\José Müller` };
    const known = { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` };
    const paths = desktopPaths(env, known);
    expect(paths.configDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\config`);
    expect(paths.logFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\logs\aim.log`);
    expect(paths.settingsFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\desktop.json`);
    expect(paths.importRoot).toBe(String.raw`C:\Users\José Müller\Pictures\AIM`);
  });
});

describe('desktopPaths: the OneDrive rule (D119)', () => {
  const inOneDrive = { pictures: String.raw`C:\Users\anna\OneDrive\Pictures`, home: String.raw`C:\Users\anna` };

  it.each(['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'])('Pictures inside the folder %s names puts the import folder in the user folder', (name) => {
    const env = { ...WIN_ENV, [name]: String.raw`C:\Users\anna\OneDrive` };
    expect(desktopPaths(env, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\AIM`);
    expect(isUnderOneDrive(env, inOneDrive.pictures)).toBe(true);
  });

  it('a business OneDrive folder with a suffix, and a path in another case', () => {
    const env = { ...WIN_ENV, OneDriveCommercial: String.raw`C:\Users\anna\OneDrive - Contoso Ltd` };
    expect(desktopPaths(env, { ...inOneDrive, pictures: String.raw`c:\users\ANNA\onedrive - contoso ltd\Pictures` }).importRoot).toBe(String.raw`C:\Users\anna\AIM`);
  });

  it('Pictures that is the OneDrive folder itself counts as inside it', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive\Pictures` };
    expect(isUnderOneDrive(env, inOneDrive.pictures)).toBe(true);
  });

  it('a folder that only starts with the same letters is not inside it', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` };
    const pictures = String.raw`C:\Users\anna\OneDrive2\Pictures`;
    expect(isUnderOneDrive(env, pictures)).toBe(false);
    expect(desktopPaths(env, { ...inOneDrive, pictures }).importRoot).toBe(String.raw`C:\Users\anna\OneDrive2\Pictures\AIM`);
  });

  it('a trailing separator on either folder changes nothing', () => {
    const env = { ...WIN_ENV, OneDrive: 'C:\\Users\\anna\\OneDrive\\' };
    expect(isUnderOneDrive(env, 'C:\\Users\\anna\\OneDrive\\Pictures\\')).toBe(true);
    expect(isUnderOneDrive({ ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` }, 'C:\\Users\\anna\\OneDrive\\')).toBe(true);
    expect(isUnderOneDrive(env, 'C:\\Users\\anna\\Pictures\\')).toBe(false);
  });

  it('a folder inside OneDrive whose name starts with two dots is inside it, and a sibling is not', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`C:\Users\anna\OneDrive` };
    expect(isUnderOneDrive(env, String.raw`C:\Users\anna\OneDrive\..x\Pictures`)).toBe(true);
    expect(isUnderOneDrive(env, String.raw`C:\Users\anna\..OneDrive\Pictures`)).toBe(false);
    expect(isUnderOneDrive(env, String.raw`C:\Users\anna\Pictures`)).toBe(false);
  });

  it('Pictures outside OneDrive, no variable, and an empty variable all keep Pictures\\AIM', () => {
    expect(desktopPaths({ ...WIN_ENV, OneDrive: String.raw`D:\Cloud\OneDrive` }, WIN_KNOWN).importRoot).toBe(String.raw`C:\Users\anna\Pictures\AIM`);
    expect(desktopPaths(WIN_ENV, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\OneDrive\Pictures\AIM`);
    expect(desktopPaths({ ...WIN_ENV, OneDrive: '', OneDriveConsumer: '  ' }, inOneDrive).importRoot).toBe(String.raw`C:\Users\anna\OneDrive\Pictures\AIM`);
  });

  it('a OneDrive folder on another drive does not capture Pictures on this one', () => {
    const env = { ...WIN_ENV, OneDrive: String.raw`D:\OneDrive` };
    expect(isUnderOneDrive(env, String.raw`C:\OneDrive\Pictures`)).toBe(false);
  });
});

describe('desktopPaths and the core: one rule for the config folder (ruling of Task 217)', () => {
  const rows = [
    { platform: 'win32' as const, env: WIN_ENV, known: WIN_KNOWN },
    { platform: 'win32' as const, env: { USERPROFILE: String.raw`C:\Users\José Müller` }, known: { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` } },
  ];

  it.each(rows)('the same folder as the core gives with AIM_DESKTOP=1: $platform $env', ({ platform, env, known }) => {
    const core = defaultDirs(platform, { ...env, AIM_DESKTOP: '1' });
    expect(desktopPaths(env, known).configDir).toBe(core.configDir);
  });
});
