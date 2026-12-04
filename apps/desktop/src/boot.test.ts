import { describe, expect, it } from 'vitest';
import { planBoot, readKnownFolders } from './boot.ts';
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
const LINUX: BootInput = {
  platform: 'linux',
  env: { HOME: '/home/anna' },
  known: { pictures: '/home/anna/Pictures', home: '/home/anna' },
  packaged: true,
  resourcesPath: '/opt/AIM/resources',
  appPath: '/opt/AIM/resources/app.asar',
  moduleDir: '/opt/AIM/resources/app.asar/dist',
  argv: ['/opt/AIM/aim'],
};

describe('planBoot: the mode of the launch', () => {
  it('is run for a launch without --quit, and quit for one with it, in any position, on a plan that works', () => {
    expect(planBoot(WIN).mode).toBe('run');
    expect(planBoot({ ...WIN, argv: ['AIM.exe', '--quit'] }).mode).toBe('quit');
    expect(planBoot({ ...LINUX, argv: ['/opt/AIM/aim', '--no-sandbox', '--quit'] }).mode).toBe('quit');
    expect(planBoot({ ...LINUX, argv: ['/opt/AIM/aim', '--', '--quit'] }).mode).toBe('run');
  });

  it('is there on a plan that does not work too, so a --quit launch can still end with its exit code', () => {
    const noHome = planBoot({ ...LINUX, env: {}, known: { pictures: '', home: '' }, argv: ['/opt/AIM/aim', '--quit'] });
    expect(noHome.ok).toBe(false);
    expect(noHome.mode).toBe('quit');
    const mac = planBoot({ ...LINUX, platform: 'darwin' });
    expect(mac.ok).toBe(false);
    expect(mac.mode).toBe('run');
  });
});

describe('planBoot: the icons (the tray, design 6.6)', () => {
  it('packaged: the icons are in resources/icons beside the server folder', () => {
    const win = planBoot(WIN);
    const linux = planBoot(LINUX);
    expect(win.ok && win.iconsDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons`);
    expect(linux.ok && linux.iconsDir).toBe('/opt/AIM/resources/icons');
  });

  it('unpackaged: the icons the build wrote into apps/desktop/build/icons', () => {
    const plan = planBoot({ ...LINUX, packaged: false, appPath: '/work/aim/apps/desktop' });
    expect(plan.ok && plan.iconsDir).toBe('/work/aim/apps/desktop/build/icons');
  });
});

describe('planBoot', () => {
  it('Windows: the window\'s own storage is a folder beside config, the settings file and the logs, in local app data (design 6.3)', () => {
    const plan = planBoot(WIN);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.paths.dataDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM`);
    expect(plan.electronPaths).toEqual({ userData: String.raw`C:\Users\José Müller\AppData\Local\AIM\window` });
    expect(plan.paths.configDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\AIM\config`);
    expect(plan.aimDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim`);
    expect(plan.importFolderNote).toBeNull();
  });

  it('Linux: Electron\'s own folder stays (no user data folder is set)', () => {
    const plan = planBoot(LINUX);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.electronPaths).toEqual({});
    expect(plan.paths.dataDir).toBe('/home/anna/.local/share/aim');
    expect(plan.aimDir).toBe('/opt/AIM/resources/aim');
    expect(plan.importFolderNote).toBeNull();
  });

  it('finds the preload and the pages beside the built main file, and the developer tools only unpackaged (the three things that decide whether the window works)', () => {
    const win = planBoot(WIN);
    const linux = planBoot(LINUX);
    expect(win.ok && win.preloadFile).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\app.asar\dist\preload.cjs`);
    expect(win.ok && win.staticDir).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\app.asar\static`);
    expect(linux.ok && linux.preloadFile).toBe('/opt/AIM/resources/app.asar/dist/preload.cjs');
    expect(linux.ok && linux.staticDir).toBe('/opt/AIM/resources/app.asar/static');
    expect(win.ok && win.devTools).toBe(false);
    const dev = planBoot({ ...LINUX, packaged: false, appPath: '/repo/apps/desktop', moduleDir: '/repo/apps/desktop/dist' });
    expect(dev.ok && dev.devTools).toBe(true);
    expect(dev.ok && dev.preloadFile).toBe('/repo/apps/desktop/dist/preload.cjs');
    expect(dev.ok && dev.staticDir).toBe('/repo/apps/desktop/static');
  });

  it('says whether the app is packaged: the start entry is written only by a packaged app (design 6.6)', () => {
    const win = planBoot(WIN);
    const dev = planBoot({ ...LINUX, packaged: false, appPath: '/repo/apps/desktop' });
    expect(win.ok && win.packaged).toBe(true);
    expect(dev.ok && dev.packaged).toBe(false);
  });

  it('an unpackaged run uses the build folder of the repository, dist/aim, found from apps/desktop', () => {
    const win = planBoot({ ...WIN, packaged: false, appPath: String.raw`C:\Repo\A.I.M\apps\desktop` });
    const linux = planBoot({ ...LINUX, packaged: false, appPath: '/repo/apps/desktop' });
    expect(win.ok && win.aimDir).toBe(String.raw`C:\Repo\A.I.M\dist\aim`);
    expect(linux.ok && linux.aimDir).toBe('/repo/dist/aim');
  });

  it('carries the sentence about the import folder when Pictures is inside OneDrive (D119), on Windows only', () => {
    const inOneDrive = planBoot({
      ...WIN,
      env: { ...WIN.env, OneDrive: String.raw`C:\Users\José Müller\OneDrive` },
      known: { pictures: String.raw`C:\Users\José Müller\OneDrive\Pictures`, home: String.raw`C:\Users\José Müller` },
    });
    expect(inOneDrive.ok && inOneDrive.importFolderNote).toBe(IMPORT_FOLDER_NOTE);
    expect(inOneDrive.ok && inOneDrive.paths.importRoot).toBe(String.raw`C:\Users\José Müller\AIM`);
    const linux = planBoot({ ...LINUX, env: { ...LINUX.env, OneDrive: '/home/anna' } });
    expect(linux.ok && linux.importFolderNote).toBeNull();
  });

  it('falls back to Pictures in the home folder when the system names none', () => {
    const plan = planBoot({ ...LINUX, known: { pictures: '', home: '/home/anna' } });
    expect(plan.ok && plan.paths.importRoot).toBe('/home/anna/Pictures/AIM');
  });

  it('says so, in a sentence, on a system that has no desktop app (there is no Mac app, D101)', () => {
    for (const platform of ['darwin', 'freebsd']) {
      const plan = planBoot({ ...LINUX, platform });
      expect(plan.ok).toBe(false);
      expect(!plan.ok && plan.message).toBe(`AIM's desktop app runs on Windows and Linux, not on ${platform}.`);
    }
  });

  it('says what is wrong, in a sentence, when there is no home folder to build the data folder from', () => {
    const plan = planBoot({ ...LINUX, env: {}, known: { pictures: '', home: '' } });
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.message).toContain('home folder');
  });
});

describe('planBoot: the folders and files the environment may name', () => {
  const NAMES = ['AIM_CONFIG_DIR', 'AIM_IMPORT_ROOT', 'AIM_LOG_FILE', 'AIM_BUNDLED_TOOLS_DIR', 'AIM_HELPER_PATH'] as const;

  it.each(NAMES)('%s that is not a full path ends the launch with a sentence that names it, in either mode', (name) => {
    for (const base of [WIN, LINUX]) {
      const plan = planBoot({ ...base, env: { ...base.env, [name]: 'testcfg' } });
      expect(plan.ok).toBe(false);
      expect(!plan.ok && plan.message).toContain(`${name} must be a full path`);
      expect(plan.mode).toBe('run');
    }
  });

  it.each(NAMES)('a --quit launch with %s that is not a full path is not refused: it looks for the running AIM at the defaults, so the installer can still stop it', (name) => {
    for (const base of [WIN, LINUX]) {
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
    expect(planBoot({ ...LINUX, env: { ...LINUX.env, [name]: '/mine/x' } }).ok).toBe(true);
    expect(planBoot({ ...WIN, env: { ...WIN.env, [name]: '  ' } }).ok).toBe(true);
    expect(planBoot({ ...LINUX, env: { ...LINUX.env, [name]: '' } }).ok).toBe(true);
  });

  it('a Windows path is no full path on Linux, and a path without a drive is none on Windows when it is not rooted', () => {
    expect(planBoot({ ...LINUX, env: { ...LINUX.env, AIM_CONFIG_DIR: String.raw`C:\mine` } }).ok).toBe(false);
    expect(planBoot({ ...WIN, env: { ...WIN.env, AIM_CONFIG_DIR: 'mine/config' } }).ok).toBe(false);
  });

  it('the log file the plan carries is the one the environment names (the failed page and the tray read it, and the server writes it), else the default', () => {
    const plan = planBoot({ ...LINUX, env: { ...LINUX.env, AIM_LOG_FILE: '/var/log/aim/x.log' } });
    expect(plan.ok && plan.paths.logFile).toBe('/var/log/aim/x.log');
    const usual = planBoot(LINUX);
    expect(usual.ok && usual.paths.logFile).toBe('/home/anna/.local/share/aim/logs/aim.log');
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

  it('the same on Linux: <home>/Pictures/AIM', () => {
    const plan = planBoot({ ...LINUX, known: readKnownFolders(electronPaths({ home: '/home/anna' })) });
    expect(plan.ok && plan.paths.importRoot).toBe('/home/anna/Pictures/AIM');
  });

  it('a profile inside OneDrive still gets the note about a synced folder when Pictures could not be named (the folder it falls back to is the one that is judged)', () => {
    const known = readKnownFolders(electronPaths({ home: String.raw`C:\Users\José Müller` }));
    const plan = planBoot({ ...WIN, env: { ...WIN.env, OneDrive: String.raw`C:\Users\José Müller` }, known });
    expect(plan.ok && plan.importFolderNote).toBe(IMPORT_FOLDER_NOTE);
    expect(plan.ok && plan.paths.importRoot).toBe(String.raw`C:\Users\José Müller\AIM`);
  });

  it('a home folder the system cannot name stops the launch, in AIM\'s own sentence that names the cause', () => {
    expect(() => readKnownFolders(electronPaths({ pictures: '/home/anna/Pictures' }))).toThrow(
      "AIM cannot find the user's home folder to keep its data in (the system said: Failed to get 'home' path)",
    );
    expect(() => readKnownFolders(electronPaths({}))).toThrow("AIM cannot find the user's home folder to keep its data in");
  });

  it('the sentence is the one the plan gives when neither the environment nor the system has a home folder', () => {
    const noHome = planBoot({ ...LINUX, env: {}, known: { pictures: '', home: '' } });
    expect(noHome.ok).toBe(false);
    expect(() => readKnownFolders(electronPaths({}))).toThrow(!noHome.ok ? noHome.message : 'the plan had a home folder');
  });
});

describe('planBoot: the home folder is carried in the plan (it is read, and checked, once)', () => {
  it('names the home folder the system gave, on both systems', () => {
    const win = planBoot(WIN);
    const linux = planBoot(LINUX);
    expect(win.ok && win.home).toBe(String.raw`C:\Users\José Müller`);
    expect(linux.ok && linux.home).toBe('/home/anna');
  });
});
