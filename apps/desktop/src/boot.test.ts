import { describe, expect, it } from 'vitest';
import { UNSUPPORTED_SYSTEM_MESSAGE, planBoot, readKnownFolders } from './boot.ts';
import type { BootInput } from './boot.ts';
import { IMPORT_FOLDER_NOTE } from './texts.ts';

const WIN: BootInput = {
  platform: 'win32',
  env: { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local`, USERPROFILE: String.raw`C:\Users\José Müller` },
  known: { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` },
  packaged: true,
  resourcesPath: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources`,
  appPath: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\app.asar`,
  moduleDir: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\app.asar\dist`,
  argv: [String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\AIM.exe`],
};
describe('planBoot: the mode of the launch', () => {
  it('is run for a launch without --quit, and quit for one with it, in any position, on a plan that works', () => {
    expect(planBoot(WIN).mode).toBe('run');
    expect(planBoot({ ...WIN, argv: ['AIM.exe', '--quit'] }).mode).toBe('quit');
    expect(planBoot({ ...WIN, argv: ['AIM.exe', '--no-sandbox', '--quit'] }).mode).toBe('quit');
    expect(planBoot({ ...WIN, argv: ['AIM.exe', '--', '--quit'] }).mode).toBe('run');
  });

  it('is there on a plan that does not work too, so a --quit launch can still end with its exit code', () => {
    const noHome = planBoot({ ...WIN, env: {}, known: { pictures: '', home: '' }, argv: ['AIM.exe', '--quit'] });
    expect(noHome.ok).toBe(false);
    expect(noHome.mode).toBe('quit');
    const mac = planBoot({ ...WIN, platform: 'darwin' });
    expect(mac.ok).toBe(false);
    expect(mac.mode).toBe('run');
  });
});

describe('planBoot: the icons (the tray)', () => {
  it('packaged: the icons are in resources/icons beside the server folder', () => {
    const win = planBoot(WIN);
    expect(win.ok && win.iconsDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons`);
  });

  it('unpackaged: the icons the build wrote into apps/desktop/build/icons', () => {
    const plan = planBoot({ ...WIN, packaged: false, appPath: String.raw`C:\work\aim\apps\desktop` });
    expect(plan.ok && plan.iconsDir).toBe(String.raw`C:\work\aim\apps\desktop\build\icons`);
  });
});

describe('planBoot', () => {
  it('the window\'s own storage is a folder beside config, the settings file and the logs, in local app data', () => {
    const plan = planBoot(WIN);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.paths.dataDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM`);
    expect(plan.electronPaths).toEqual({ userData: String.raw`C:\Users\José Müller\AppData\Local\AIM\window` });
    expect(plan.paths.configDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\config`);
    expect(plan.aimDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim`);
    expect(plan.importFolderNote).toBeNull();
  });

  it('finds the preload and the pages beside the built main file, and the developer tools only unpackaged (the three things that decide whether the window works)', () => {
    const win = planBoot(WIN);
    expect(win.ok && win.preloadFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\app.asar\dist\preload.cjs`);
    // Packaged, the pages are read from the unpacked folder (`asarUnpack`): with the file: protocol's extra privileges off, a page is not read from inside the archive.
    expect(win.ok && win.staticDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\app.asar.unpacked\static`);
    expect(win.ok && win.devTools).toBe(false);
    const dev = planBoot({ ...WIN, packaged: false, appPath: String.raw`C:\repo\apps\desktop`, moduleDir: String.raw`C:\repo\apps\desktop\dist` });
    expect(dev.ok && dev.devTools).toBe(true);
    expect(dev.ok && dev.preloadFile).toBe(String.raw`C:\repo\apps\desktop\dist\preload.cjs`);
    expect(dev.ok && dev.staticDir).toBe(String.raw`C:\repo\apps\desktop\static`);
  });

  it('says whether the app is packaged: the start entry is written only by a packaged app', () => {
    const win = planBoot(WIN);
    const dev = planBoot({ ...WIN, packaged: false, appPath: String.raw`C:\repo\apps\desktop` });
    expect(win.ok && win.packaged).toBe(true);
    expect(dev.ok && dev.packaged).toBe(false);
  });

  it('an unpackaged run uses the build folder of the repository, dist/aim, found from apps/desktop', () => {
    const win = planBoot({ ...WIN, packaged: false, appPath: String.raw`C:\Repo\A.I.M\apps\desktop` });
    expect(win.ok && win.aimDir).toBe(String.raw`C:\Repo\A.I.M\dist\aim`);
  });

  it('carries the sentence about the import folder when Pictures is inside OneDrive', () => {
    const inOneDrive = planBoot({
      ...WIN,
      env: { ...WIN.env, OneDrive: String.raw`C:\Users\José Müller\OneDrive` },
      known: { pictures: String.raw`C:\Users\José Müller\OneDrive\Pictures`, home: String.raw`C:\Users\José Müller` },
    });
    expect(inOneDrive.ok && inOneDrive.importFolderNote).toBe(IMPORT_FOLDER_NOTE);
    expect(inOneDrive.ok && inOneDrive.paths.importRoot).toBe(String.raw`C:\Users\José Müller\AIM`);
  });

  it('falls back to Pictures in the home folder when the system names none', () => {
    const plan = planBoot({ ...WIN, known: { pictures: '', home: String.raw`C:\Users\anna` } });
    expect(plan.ok && plan.paths.importRoot).toBe(String.raw`C:\Users\anna\Pictures\AIM`);
  });

  it('refuses at once, in one plain sentence, on every system but Windows and Linux', () => {
    for (const platform of ['darwin', 'freebsd', 'aix', 'sunos', 'android']) {
      const plan = planBoot({ ...WIN, platform });
      expect(plan.ok).toBe(false);
      expect(!plan.ok && plan.message).toBe('The AIM desktop app runs on Windows and Linux.');
      expect(!plan.ok && plan.message).toBe(UNSUPPORTED_SYSTEM_MESSAGE);
    }
  });

  it('refuses a --quit launch on such a system the same way, so the launch can end with its exit code', () => {
    const plan = planBoot({ ...WIN, platform: 'darwin', argv: ['aim', '--quit'] });
    expect(plan.ok).toBe(false);
    expect(plan.mode).toBe('quit');
  });

  it('says what is wrong, in a sentence, when there is no home folder to build the data folder from', () => {
    const plan = planBoot({ ...WIN, env: {}, known: { pictures: '', home: '' } });
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.message).toContain('home folder');
  });
});

describe('planBoot: the folders and files the environment may name', () => {
  const NAMES = ['AIM_CONFIG_DIR', 'AIM_IMPORT_ROOT', 'AIM_LOG_FILE', 'AIM_BUNDLED_TOOLS_DIR', 'AIM_HELPER_PATH'] as const;

  it.each(NAMES)('%s that is not a full path ends a normal launch with a sentence that names it', (name) => {
    for (const base of [WIN]) {
      const plan = planBoot({ ...base, env: { ...base.env, [name]: 'testcfg' } });
      expect(plan.ok).toBe(false);
      expect(!plan.ok && plan.message).toContain(`${name} must be a full path`);
      expect(plan.mode).toBe('run');
    }
  });

  it.each(NAMES)('a --quit launch with %s that is not a full path is not refused: it looks for the running AIM at the defaults, so the installer can still stop it', (name) => {
    for (const base of [WIN]) {
      const quit = [...base.argv, '--quit'];
      const plain = planBoot({ ...base, argv: quit });
      const plan = planBoot({ ...base, argv: quit, env: { ...base.env, [name]: 'testcfg' } });
      expect(plan.ok).toBe(true);
      expect(plan.mode).toBe('quit');
      expect(plan.ok && plain.ok ? plan.paths : undefined).toEqual(plain.ok ? plain.paths : 'no plan');
    }
  });

  it.each(NAMES)('%s that is a full path of the platform, blank, or not set is no reason not to start', (name) => {
    expect(planBoot({ ...WIN, env: { ...WIN.env, [name]: String.raw`D:\mine\x` } }).ok).toBe(true);
    expect(planBoot({ ...WIN, env: { ...WIN.env, [name]: '  ' } }).ok).toBe(true);
    expect(planBoot({ ...WIN, env: { ...WIN.env, [name]: '' } }).ok).toBe(true);
  });

  it('a path without a drive is no full path when it is not rooted', () => {
    expect(planBoot({ ...WIN, env: { ...WIN.env, AIM_CONFIG_DIR: 'mine/config' } }).ok).toBe(false);
  });

  it('the log file the plan carries is the one the environment names (the failed page and the tray read it, and the server writes it), else the default', () => {
    const plan = planBoot({ ...WIN, env: { ...WIN.env, AIM_LOG_FILE: String.raw`D:\logs\aim\x.log` } });
    expect(plan.ok && plan.paths.logFile).toBe(String.raw`D:\logs\aim\x.log`);
    const usual = planBoot(WIN);
    expect(usual.ok && usual.paths.logFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\logs\aim.log`);
  });
});

const LINUX: BootInput = {
  platform: 'linux',
  env: { HOME: '/home/José Müller' },
  known: { pictures: '/home/José Müller/Bilder', home: '/home/José Müller' },
  packaged: true,
  resourcesPath: '/tmp/.mount_AIM123/resources',
  appPath: '/tmp/.mount_AIM123/resources/app.asar',
  moduleDir: '/tmp/.mount_AIM123/resources/app.asar/dist',
  argv: ['/tmp/.mount_AIM123/aim'],
};

describe('planBoot on Linux', () => {
  it('plans: the folders are the XDG ones, the window storage is a folder of the data folder, the paths are POSIX', () => {
    const plan = planBoot(LINUX);
    expect(plan).toEqual({
      ok: true,
      mode: 'run',
      platform: 'linux',
      paths: {
        dataDir: '/home/José Müller/.local/share/AIM',
        configDir: '/home/José Müller/.local/share/AIM/config',
        logFile: '/home/José Müller/.local/state/AIM/logs/aim.log',
        settingsFile: '/home/José Müller/.local/share/AIM/desktop.json',
        importRoot: '/home/José Müller/Bilder/AIM',
      },
      electronPaths: { userData: '/home/José Müller/.local/share/AIM/window' },
      preloadFile: '/tmp/.mount_AIM123/resources/app.asar/dist/preload.cjs',
      staticDir: '/tmp/.mount_AIM123/resources/app.asar.unpacked/static',
      iconsDir: '/tmp/.mount_AIM123/resources/icons',
      packaged: true,
      devTools: false,
      aimDir: '/tmp/.mount_AIM123/resources/aim',
      importFolderNote: null,
    });
  });

  it('an unpackaged run finds the icons and the build folder from apps/desktop', () => {
    const plan = planBoot({ ...LINUX, packaged: false, appPath: '/work/aim/apps/desktop', moduleDir: '/work/aim/apps/desktop/dist' });
    expect(plan.ok && plan.iconsDir).toBe('/work/aim/apps/desktop/build/icons');
    expect(plan.ok && plan.aimDir).toBe('/work/aim/dist/aim');
    expect(plan.ok && plan.staticDir).toBe('/work/aim/apps/desktop/static');
    expect(plan.ok && plan.devTools).toBe(true);
  });

  it('keeps a Pictures folder under a folder called OneDrive as it is, and carries no note about it', () => {
    const plan = planBoot({ ...LINUX, env: { ...LINUX.env, OneDrive: '/home/José Müller/OneDrive' }, known: { pictures: '/home/José Müller/OneDrive/Pictures', home: '/home/José Müller' } });
    expect(plan.ok && plan.paths.importRoot).toBe('/home/José Müller/OneDrive/Pictures/AIM');
    expect(plan.ok && plan.importFolderNote).toBeNull();
  });

  it('falls back to Pictures in the home folder when the system names none', () => {
    const plan = planBoot({ ...LINUX, known: { pictures: '', home: '/home/anna' }, env: { HOME: '/home/anna' } });
    expect(plan.ok && plan.paths.importRoot).toBe('/home/anna/Pictures/AIM');
  });

  it('says what is wrong, in a sentence, when there is no home folder to build the data folder from', () => {
    const plan = planBoot({ ...LINUX, env: {}, known: { pictures: '', home: '' } });
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.message).toContain('home folder');
  });

  it('is a --quit launch too, with the same plan', () => {
    const plan = planBoot({ ...LINUX, argv: ['aim', '--quit'] });
    expect(plan.ok).toBe(true);
    expect(plan.mode).toBe('quit');
  });

  it('XDG_DATA_HOME that is absolute moves the data folder, and the window storage with it', () => {
    const plan = planBoot({ ...LINUX, env: { ...LINUX.env, XDG_DATA_HOME: '/srv/data' } });
    expect(plan.ok && plan.electronPaths.userData).toBe('/srv/data/AIM/window');
  });
});

describe('planBoot on Linux: the folders and files the environment may name', () => {
  const NAMES = ['AIM_CONFIG_DIR', 'AIM_IMPORT_ROOT', 'AIM_LOG_FILE', 'AIM_BUNDLED_TOOLS_DIR', 'AIM_HELPER_PATH'] as const;

  it('AIM_CONFIG_DIR=/srv/aim is accepted, and rel/dir is refused with the sentence that names it', () => {
    expect(planBoot({ ...LINUX, env: { ...LINUX.env, AIM_CONFIG_DIR: '/srv/aim' } }).ok).toBe(true);
    const plan = planBoot({ ...LINUX, env: { ...LINUX.env, AIM_CONFIG_DIR: 'rel/dir' } });
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.message).toContain('AIM_CONFIG_DIR must be a full path');
  });

  it.each(NAMES)('%s that is a Windows path or a server path is no full path on Linux', (name) => {
    for (const value of [String.raw`C:\mine\x`, '//server/share', '~/x']) {
      const plan = planBoot({ ...LINUX, env: { ...LINUX.env, [name]: value } });
      expect(plan.ok, value).toBe(false);
    }
  });

  it.each(NAMES)('a --quit launch with %s that is not a full path is not refused, and its plan is the one without it', (name) => {
    const quit = [...LINUX.argv, '--quit'];
    const plain = planBoot({ ...LINUX, argv: quit });
    const plan = planBoot({ ...LINUX, argv: quit, env: { ...LINUX.env, [name]: 'rel/dir' } });
    expect(plan.ok).toBe(true);
    expect(plan.ok && plain.ok ? plan.paths : undefined).toEqual(plain.ok ? plain.paths : 'no plan');
  });

  it('the log file the plan carries is the one the environment names, else the default', () => {
    const plan = planBoot({ ...LINUX, env: { ...LINUX.env, AIM_LOG_FILE: '/var/log/aim/x.log' } });
    expect(plan.ok && plan.paths.logFile).toBe('/var/log/aim/x.log');
  });
});

/** Electron's `app.getPath` on a machine where the system cannot name a folder: it throws (its typings: "On failure, an `Error` is thrown."). */
const electronPaths =
  (named: Record<string, string>) =>
  (name: string): string => {
    const found = named[name];
    if (found === undefined) throw new Error(`Failed to get '${name}' path`);
    return found;
  };

describe('readKnownFolders: a Pictures folder the system cannot name is not a reason not to start', () => {
  it('hands on what the system names, asking for exactly the two folders', () => {
    const asked: string[] = [];
    const known = readKnownFolders((name) => {
      asked.push(name);
      return `/named/${name}`;
    });
    expect(known).toEqual({ pictures: '/named/pictures', home: '/named/home' });
    expect([...asked].sort((a, b) => a.localeCompare(b))).toEqual(['home', 'pictures']);
  });

  it('Pictures that the system cannot name is an empty answer, which is the rule that already gives <home>/Pictures: Windows shape', () => {
    const known = readKnownFolders(electronPaths({ home: String.raw`C:\Users\José Müller` }));
    expect(known).toEqual({ pictures: '', home: String.raw`C:\Users\José Müller` });
    const plan = planBoot({ ...WIN, known });
    expect(plan.ok && plan.paths.importRoot).toBe(String.raw`C:\Users\José Müller\Pictures\AIM`);
    expect(plan.ok && plan.importFolderNote).toBeNull();
  });

  it('a profile inside OneDrive still gets the note about a synced folder when Pictures could not be named (the folder it falls back to is the one that is judged)', () => {
    const known = readKnownFolders(electronPaths({ home: String.raw`C:\Users\José Müller` }));
    const plan = planBoot({ ...WIN, env: { ...WIN.env, OneDrive: String.raw`C:\Users\José Müller` }, known });
    expect(plan.ok && plan.importFolderNote).toBe(IMPORT_FOLDER_NOTE);
    expect(plan.ok && plan.paths.importRoot).toBe(String.raw`C:\Users\José Müller\AIM`);
  });

  it('a home folder the system cannot name stops the launch, in AIM\'s own sentence that names the cause', () => {
    expect(() => readKnownFolders(electronPaths({ pictures: String.raw`C:\Users\anna\Pictures` }))).toThrow(
      "AIM cannot find the user's home folder to keep its data in (the system said: Failed to get 'home' path)",
    );
    expect(() => readKnownFolders(electronPaths({}))).toThrow("AIM cannot find the user's home folder to keep its data in");
  });

  it('the sentence is the one the plan gives when neither the environment nor the system has a home folder', () => {
    const noHome = planBoot({ ...WIN, env: {}, known: { pictures: '', home: '' } });
    expect(noHome.ok).toBe(false);
    expect(() => readKnownFolders(electronPaths({}))).toThrow(!noHome.ok ? noHome.message : 'the plan had a home folder');
  });
});
