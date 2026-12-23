import { describe, expect, it, vi } from 'vitest';
import { planBoot, readKnownFolders } from './boot.ts';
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
  /** Smoke mode is on: `smokeFailed` is given, and records what it was told. */
  smoke?: boolean;
  smokeThrows?: boolean;
  /** The native message box throws (no desktop to show it on). */
  showErrorThrows?: boolean;
  /** `app.exit` throws. */
  exitThrows?: boolean;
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
    showError: vi.fn((message: string) => {
      events.push(`box:${message}`);
      if (options.showErrorThrows === true) throw new Error('no desktop to show a box on');
    }),
    exit: vi.fn((code: number) => {
      events.push(`exit:${code}`);
      if (options.exitThrows === true) throw new Error('the app is already gone');
    }),
    waitForQuit: vi.fn(options.waitForQuit ?? (async () => 0)),
    runShell: vi.fn(() => {
      events.push('runShell');
      if (options.runShellThrows === true) throw new Error('the window could not be made');
    }),
    ...(options.smoke === true
      ? {
          smokeFailed: vi.fn((mode: string, message: string) => {
            events.push(`smoke:${mode}:${message}`);
            if (options.smokeThrows === true) throw new Error('stderr is closed');
          }),
        }
      : {}),
  };
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return { deps, events, settle };
}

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

describe('a normal launch on Linux', () => {
  it('makes the window\'s folder under the XDG data folder, tells Electron about it, and runs the shell', async () => {
    const t = setup({ input: LINUX });
    enter(t.deps);
    await t.settle();
    expect(t.events).toEqual(['folder:/home/José Müller/.local/share/AIM/window', 'setPath:userData', 'runShell']);
    expect(t.deps.showError).not.toHaveBeenCalled();
  });

  it('a --quit launch waits for the running app and exits with the answer, showing nothing', async () => {
    const t = setup({ input: { ...LINUX, argv: ['aim', '--quit'] }, waitForQuit: async () => 0 });
    enter(t.deps);
    await t.settle();
    expect(t.events.at(-1)).toBe('exit:0');
    expect(t.deps.showError).not.toHaveBeenCalled();
  });
});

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

  it.each([
    ['a plan that cannot be made (an unsupported system)', { ...WIN, platform: 'darwin' }, 'The AIM desktop app runs on Windows and Linux.'],
    ['no home folder', { ...WIN, env: {}, known: { pictures: '', home: '' } }, 'home folder'],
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

  it('a plan that cannot be made (no home folder on either system, an unsupported system) is exit 1 with no message box', () => {
    for (const input of [{ ...WIN, env: {}, known: { pictures: '', home: '' }, argv: ['AIM.exe', '--quit'] }, { ...WIN, platform: 'darwin', argv: ['/Applications/AIM', '--quit'] }, { ...LINUX, env: {}, known: { pictures: '', home: '' }, argv: ['/opt/AIM/aim', '--quit'] }]) {
      const t = setup({ input });
      enter(t.deps);
      expect(t.events).toEqual(['exit:1']);
      expect(t.deps.showError).not.toHaveBeenCalled();
    }
  });
});

/** Electron's `app.getPath` where the system cannot name a folder: it throws. */
const namesOnly =
  (named: Record<string, string>) =>
  (name: string): string => {
    const found = named[name];
    if (found === undefined) throw new Error(`Failed to get '${name}' path`);
    return found;
  };
const WIN_HOME = String.raw`C:\Users\José Müller`;
const noPictures = (input: BootInput): (() => BootPlan) => () => planBoot({ ...input, known: readKnownFolders(namesOnly({ home: input.known.home })) });
const noHome = (input: BootInput): (() => BootPlan) => () => planBoot({ ...input, known: readKnownFolders(namesOnly({ pictures: input.known.pictures })) });
const HOME_SENTENCE = "AIM cannot find the user's home folder to keep its data in (the system said: Failed to get 'home' path)";

describe('where the system cannot name the Pictures folder (the launch goes on as if the answer were empty)', () => {
  it('a normal launch makes its folder and runs the shell, with nothing shown and no exit', () => {
    const t = setup({ plan: noPictures(WIN) });
    enter(t.deps);
    expect(t.events).toEqual([`folder:${WIN_WINDOW_FOLDER}`, 'setPath:userData', 'runShell']);
    expect(t.deps.showError).not.toHaveBeenCalled();
    const plan = noPictures(WIN)();
    expect(plan.ok && plan.paths.importRoot).toBe(String.raw`${WIN_HOME}\Pictures\AIM`);
  });

  it('a --quit launch reaches its wait, answers 0 with nothing running, and shows nothing', async () => {
    const input = { ...WIN, argv: QUIT_ARGV };
    const t = setup({ input, plan: noPictures(input), smoke: true });
    enter(t.deps);
    await t.settle();
    expect(t.events).toEqual([`folder:${WIN_WINDOW_FOLDER}`, 'setPath:userData', 'exit:0']);
    expect(t.deps.waitForQuit).toHaveBeenCalledTimes(1);
    expect(t.deps.showError).not.toHaveBeenCalled();
    expect(t.deps.smokeFailed).not.toHaveBeenCalled();
  });
});

describe("where the system cannot name the home folder (the launch fails in AIM's own sentence)", () => {
  it('a normal launch shows the sentence in its box and exits 1', () => {
    const t = setup({ plan: noHome(WIN) });
    enter(t.deps);
    expect(t.events).toEqual([`box:${HOME_SENTENCE}`, 'exit:1']);
  });

  it('a --quit launch exits 1 and shows nothing', () => {
    const input = { ...WIN, argv: QUIT_ARGV };
    const t = setup({ input, plan: noHome(input) });
    enter(t.deps);
    expect(t.events).toEqual(['exit:1']);
    expect(t.deps.showError).not.toHaveBeenCalled();
  });
});

describe('smoke mode: a launch that cannot go on says why, once, before it ends', () => {
  it('a normal launch: the smoke line comes first, then the box, then the exit', () => {
    const t = setup({ plan: noHome(WIN), smoke: true });
    enter(t.deps);
    expect(t.events).toEqual([`smoke:run:${HOME_SENTENCE}`, `box:${HOME_SENTENCE}`, 'exit:1']);
  });

  it('a --quit launch: the smoke line, then the exit; no box', () => {
    const input = { ...WIN, argv: QUIT_ARGV };
    const t = setup({ input, plan: noHome(input), smoke: true });
    enter(t.deps);
    expect(t.events).toEqual([`smoke:quit:${HOME_SENTENCE}`, 'exit:1']);
    expect(t.deps.showError).not.toHaveBeenCalled();
  });

  it.each([
    ['the folder cannot be made', { makeFolderThrows: true }, 'AIM could not prepare the folder for its window: EACCES: permission denied'],
    ['Electron refuses the path', { setPathThrows: true }, 'AIM could not prepare the folder for its window: the directory does not exist'],
    ['the shell cannot be set up', { runShellThrows: true }, 'AIM could not start: the window could not be made'],
  ])('when %s: exactly one smoke line, with the same reason the box has', (_name, options, reason) => {
    const t = setup({ ...options, smoke: true });
    enter(t.deps);
    expect(t.deps.smokeFailed).toHaveBeenCalledTimes(1);
    expect(t.deps.smokeFailed).toHaveBeenCalledWith('run', reason);
    expect(t.events.filter((event) => event.startsWith('smoke:'))).toHaveLength(1);
    expect(t.events.at(-1)).toBe('exit:1');
  });

  it('a --quit launch whose folder cannot be made says so too, in its own mode', () => {
    const t = setup({ input: { ...WIN, argv: QUIT_ARGV }, makeFolderThrows: true, smoke: true });
    enter(t.deps);
    expect(t.deps.smokeFailed).toHaveBeenCalledWith('quit', 'AIM could not prepare the folder for its window: EACCES: permission denied');
  });

  it('a plan that throws and a system that is not supported are told too, in the mode of the command line', () => {
    const throwing = setup({
      input: { ...WIN, argv: QUIT_ARGV },
      smoke: true,
      plan: () => {
        throw new Error('no folder');
      },
    });
    enter(throwing.deps);
    expect(throwing.events).toEqual(['smoke:quit:no folder', 'exit:1']);
    const mac = setup({ input: { ...WIN, platform: 'darwin' }, smoke: true });
    enter(mac.deps);
    expect(mac.events[0]).toBe('smoke:run:The AIM desktop app runs on Windows and Linux.');
  });

  it('a smoke line that cannot be written never stops the box or the exit', () => {
    const t = setup({ plan: noHome(WIN), smoke: true, smokeThrows: true });
    enter(t.deps);
    expect(t.events.at(-2)).toMatch(/^box:/);
    expect(t.events.at(-1)).toBe('exit:1');
  });

  it('a box that cannot be shown never stops the exit with 1', () => {
    const t = setup({ plan: noHome(WIN), showErrorThrows: true });
    enter(t.deps);
    expect(t.events.at(-2)).toMatch(/^box:/);
    expect(t.events.at(-1)).toBe('exit:1');
  });

  it('an exit that throws does not throw out of enter, for a launch that cannot go on', () => {
    const t = setup({ plan: noHome(WIN), exitThrows: true });
    expect(() => enter(t.deps)).not.toThrow();
    expect(t.events.at(-1)).toBe('exit:1');
  });

  it('says nothing when the launch goes on, in either mode', async () => {
    const run = setup({ smoke: true });
    enter(run.deps);
    const quit = setup({ input: { ...WIN, argv: QUIT_ARGV }, smoke: true });
    enter(quit.deps);
    await quit.settle();
    expect(run.deps.smokeFailed).not.toHaveBeenCalled();
    expect(quit.deps.smokeFailed).not.toHaveBeenCalled();
  });

  it('with smoke mode off nothing more is done than before: a --quit launch shows nothing and a normal one shows its box', () => {
    const input = { ...WIN, argv: QUIT_ARGV };
    const quit = setup({ input, plan: noHome(input) });
    enter(quit.deps);
    expect(quit.events).toEqual(['exit:1']);
    const run = setup({ plan: noHome(WIN) });
    enter(run.deps);
    expect(run.events.map((event) => event.split(':')[0])).toEqual(['box', 'exit']);
  });
});

describe('a --quit launch whose wait itself fails (the last way it answers 1 at once)', () => {
  const failing = (smoke: boolean, how: 'rejects' | 'throws') =>
    setup({
      input: { ...WIN, argv: QUIT_ARGV },
      smoke,
      waitForQuit:
        how === 'rejects'
          ? () => Promise.reject(new Error('the lock could not be asked'))
          : () => {
              throw new Error('the lock could not be asked');
            },
    });

  it.each(['rejects', 'throws'] as const)('smoke mode on, the wait %s: the line says why, then the exit 1; nothing is shown', async (how) => {
    const t = failing(true, how);
    enter(t.deps);
    await t.settle();
    expect(t.events.slice(-2)).toEqual(['smoke:quit:the wait for a running AIM failed: the lock could not be asked', 'exit:1']);
    expect(t.deps.showError).not.toHaveBeenCalled();
    expect(t.deps.smokeFailed).toHaveBeenCalledTimes(1);
  });

  it('smoke mode off: exit 1 and nothing said, as before', async () => {
    const t = failing(false, 'rejects');
    enter(t.deps);
    await t.settle();
    expect(t.events.at(-1)).toBe('exit:1');
    expect(t.events.filter((event) => event.startsWith('smoke:') || event.startsWith('box:'))).toEqual([]);
  });

  it('a line that cannot be written never stops the exit 1', async () => {
    const t = setup({ input: { ...WIN, argv: QUIT_ARGV }, smoke: true, smokeThrows: true, waitForQuit: () => Promise.reject(new Error('x')) });
    enter(t.deps);
    await t.settle();
    expect(t.events.at(-1)).toBe('exit:1');
  });

  it('a wait that answers 1 (a running AIM that did not go away, or a look that kept failing) says so in smoke mode, before the exit 1', async () => {
    const t = setup({ input: { ...WIN, argv: QUIT_ARGV }, smoke: true, waitForQuit: async () => 1 });
    enter(t.deps);
    await t.settle();
    expect(t.events.slice(-2)).toEqual(['smoke:quit:a running AIM did not go away within the wait (or its look at the lock or the program list failed)', 'exit:1']);
    expect(t.deps.smokeFailed).toHaveBeenCalledTimes(1);
    expect(t.deps.showError).not.toHaveBeenCalled();
  });

  it('a wait that answers 1 says nothing without smoke mode, and one that answers 0 says nothing in smoke mode', async () => {
    const off = setup({ input: { ...WIN, argv: QUIT_ARGV }, waitForQuit: async () => 1 });
    enter(off.deps);
    await off.settle();
    expect(off.events.filter((event) => event.startsWith('smoke:') || event.startsWith('box:'))).toEqual([]);
    expect(off.events.at(-1)).toBe('exit:1');
    const zero = setup({ input: { ...WIN, argv: QUIT_ARGV }, smoke: true, waitForQuit: async () => 0 });
    enter(zero.deps);
    await zero.settle();
    expect(zero.deps.smokeFailed).not.toHaveBeenCalled();
    expect(zero.events.at(-1)).toBe('exit:0');
  });
});
