import { describe, expect, it, vi } from 'vitest';
import { planBoot } from './boot.ts';
import type { BootInput, BootPlan } from './boot.ts';
import { enter } from './entry.ts';
import type { EntryDeps } from './entry.ts';

const WIN: BootInput = {
  platform: 'win32',
  env: { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local`, USERPROFILE: String.raw`C:\Users\José Müller` },
  known: { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` },
  packaged: true,
  resourcesPath: String.raw`C:\AIM\resources`,
  appPath: String.raw`C:\AIM\resources\app.asar`,
  moduleDir: String.raw`C:\AIM\resources\app.asar\dist`,
  argv: [String.raw`C:\AIM\AIM.exe`],
};
const QUIT_ARGV = [String.raw`C:\AIM\AIM.exe`, '--quit'];
const WIN_WINDOW_FOLDER = String.raw`C:\Users\José Müller\AppData\Local\AIM\window`;

interface Options {
  input?: BootInput;
  plan?: () => BootPlan;
  makeFolderThrows?: boolean;
  setPathThrows?: boolean;
  waitForQuit?: () => Promise<number>;
  runShellThrows?: boolean;
}

function setup(options: Options = {}) {
  const input = options.input ?? WIN;
  const events: string[] = [];
  const deps: EntryDeps = {
    argv: input.argv,
    makePlan: options.plan ?? (() => planBoot(input)),
    makeFolder: vi.fn((folder: string) => {
      events.push(`folder:${folder}`);
      if (options.makeFolderThrows === true) throw new Error('EACCES: permission denied');
    }),
    setPath: vi.fn((name: string) => {
      events.push(`setPath:${name}`);
      if (options.setPathThrows === true) throw new Error('the directory does not exist');
    }),
    showError: vi.fn((message: string) => events.push(`box:${message}`)),
    exit: vi.fn((code: number) => events.push(`exit:${code}`)),
    waitForQuit: vi.fn(options.waitForQuit ?? (async () => 0)),
    runShell: vi.fn(() => {
      events.push('runShell');
      if (options.runShellThrows === true) throw new Error('the window could not be made');
    }),
  };
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return { deps, events, settle };
}

describe('a normal launch', () => {
  it('makes the window\'s folder, then tells Electron about it, then runs the shell; nothing is shown and nothing exits', async () => {
    const t = setup();
    enter(t.deps);
    await t.settle();
    expect(t.events).toEqual([`folder:${WIN_WINDOW_FOLDER}`, 'setPath:userData', 'runShell']);
    expect(t.deps.setPath).toHaveBeenCalledWith('userData', WIN_WINDOW_FOLDER);
    expect(t.deps.makeFolder).toHaveBeenCalledWith(WIN_WINDOW_FOLDER);
    expect(t.deps.waitForQuit).not.toHaveBeenCalled();
  });

  it('on Linux Electron\'s own folder stays: nothing is made, nothing is set, the shell runs', () => {
    const t = setup({ input: { ...WIN, platform: 'linux', env: { HOME: '/home/anna' }, known: { pictures: '/home/anna/Pictures', home: '/home/anna' }, moduleDir: '/opt/AIM/dist', resourcesPath: '/opt/AIM/resources', appPath: '/opt/AIM/app', argv: ['/opt/AIM/aim'] } });
    enter(t.deps);
    expect(t.events).toEqual(['runShell']);
  });

  it.each([
    ['a plan that cannot be made (an unsupported system)', { ...WIN, platform: 'darwin' }, 'AIM\'s desktop app runs on Windows and Linux, not on darwin.'],
    ['no home folder', { ...WIN, platform: 'linux', env: {}, known: { pictures: '', home: '' }, argv: ['/opt/AIM/aim'] }, 'home folder'],
  ])('%s: a message box says why, and the app exits with 1; the shell never runs', (_name, input, text) => {
    const t = setup({ input });
    enter(t.deps);
    expect(t.deps.showError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(t.deps.showError).mock.calls[0]?.[0]).toContain(text);
    expect(t.events.at(-1)).toBe('exit:1');
    expect(t.deps.runShell).not.toHaveBeenCalled();
  });

  it('a plan that throws is the same: the box and exit 1', () => {
    const t = setup({
      plan: () => {
        throw new Error('no pictures folder');
      },
    });
    enter(t.deps);
    expect(t.events).toEqual(['box:no pictures folder', 'exit:1']);
  });

  it.each([
    ['the folder cannot be made', { makeFolderThrows: true }, 'EACCES: permission denied'],
    ['Electron refuses the path', { setPathThrows: true }, 'the directory does not exist'],
  ])('when %s, a message box says so, the app exits with 1 and the shell never runs', (_name, options, reason) => {
    const t = setup(options);
    enter(t.deps);
    expect(t.deps.showError).toHaveBeenCalledWith(expect.stringContaining(reason));
    expect(t.events.at(-1)).toBe('exit:1');
    expect(t.deps.runShell).not.toHaveBeenCalled();
    expect(t.events.filter((event) => event.startsWith('exit'))).toHaveLength(1);
  });

  it('a shell that cannot be set up is the box and exit 1', () => {
    const t = setup({ runShellThrows: true });
    enter(t.deps);
    expect(t.deps.showError).toHaveBeenCalledWith(expect.stringContaining('the window could not be made'));
    expect(t.events.at(-1)).toBe('exit:1');
  });
});

describe('AIM.exe --quit: nothing is ever shown, and the process always ends with 0 or 1 (the installer\'s contract)', () => {
  const quitSetup = (options: Options = {}) => setup({ input: { ...WIN, argv: QUIT_ARGV }, ...options });

  it('makes the folder, sets the path (so the lock is the app\'s), waits, and exits with the code of the wait', async () => {
    for (const code of [0, 1]) {
      const t = quitSetup({ waitForQuit: async () => code });
      enter(t.deps);
      await t.settle();
      expect(t.events).toEqual([`folder:${WIN_WINDOW_FOLDER}`, 'setPath:userData', `exit:${code}`]);
      expect(t.deps.runShell).not.toHaveBeenCalled();
      expect(t.deps.showError).not.toHaveBeenCalled();
    }
  });

  it('hands the plan to the wait, so it knows the config folder to look at', async () => {
    const t = quitSetup();
    enter(t.deps);
    await t.settle();
    expect(t.deps.waitForQuit).toHaveBeenCalledTimes(1);
    const planned = planBoot({ ...WIN, argv: QUIT_ARGV });
    expect(planned.ok).toBe(true);
    expect(vi.mocked(t.deps.waitForQuit).mock.calls[0]?.[0]).toEqual(planned);
  });

  it('exits 1 for any answer that is not 0 (the contract has two values)', async () => {
    for (const code of [2, -1, 137, Number.NaN]) {
      const t = quitSetup({ waitForQuit: async () => code });
      enter(t.deps);
      await t.settle();
      expect(t.events.at(-1), String(code)).toBe('exit:1');
    }
  });

  it.each([
    ['the wait rejects', { waitForQuit: () => Promise.reject(new Error('the lock could not be asked')) }],
    [
      'the wait throws',
      {
        waitForQuit: () => {
          throw new Error('the lock could not be asked');
        },
      },
    ],
    ['the folder cannot be made', { makeFolderThrows: true }],
    ['Electron refuses the path', { setPathThrows: true }],
    [
      'the plan throws',
      {
        plan: () => {
          throw new Error('no folder');
        },
      },
    ],
  ])('when %s, it exits 1 and shows nothing', async (_name, options) => {
    const t = quitSetup(options);
    enter(t.deps);
    await t.settle();
    expect(t.events.at(-1)).toBe('exit:1');
    expect(t.events.filter((event) => event.startsWith('exit'))).toHaveLength(1);
    expect(t.deps.showError).not.toHaveBeenCalled();
    expect(t.deps.runShell).not.toHaveBeenCalled();
  });

  it('a plan that cannot be made (no home folder, an unsupported system) is exit 1 with no message box', () => {
    for (const input of [{ ...WIN, platform: 'linux', env: {}, known: { pictures: '', home: '' }, argv: ['/opt/AIM/aim', '--quit'] }, { ...WIN, platform: 'darwin', argv: ['/Applications/AIM', '--quit'] }]) {
      const t = setup({ input });
      enter(t.deps);
      expect(t.events).toEqual(['exit:1']);
      expect(t.deps.showError).not.toHaveBeenCalled();
    }
  });
});
