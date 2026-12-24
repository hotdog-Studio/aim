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
  /** The launch's environment (default: none of the update's variables). */
  env?: NodeJS.ProcessEnv;
  /** The program that is updating is alive until the injected clock reaches this many milliseconds (default: it is gone at once). */
  aliveUntil?: number;
  /** Looking at the program that is updating throws. */
  aliveThrows?: boolean;
}

function setup(options: Options = {}) {
  const input = options.input ?? WIN;
  const events: string[] = [];
  const env: NodeJS.ProcessEnv = options.env ?? {};
  /** The injected clock the restart wait is measured on: it moves only when the wait sleeps. */
  const clock = { at: 0 };
  const sleeps: number[] = [];
  const notes: string[] = [];
  const deps: EntryDeps = {
    argv: input.argv,
    env,
    pid: 7000,
    processAlive: vi.fn(() => {
      if (options.aliveThrows === true) throw new Error('no way to look');
      return clock.at < (options.aliveUntil ?? 0);
    }),
    sleep: vi.fn((ms: number) => {
      sleeps.push(ms);
      clock.at += ms;
      return Promise.resolve();
    }),
    now: () => clock.at,
    note: (line: string) => void notes.push(line),
    makePlan: vi.fn(options.plan ?? (() => planBoot(input))),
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
  return { deps, events, settle, env, sleeps, notes, clock };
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

describe('the launch an update makes after the old AIM stopped', () => {
  it('APPIMAGE_EXIT_AFTER_INSTALL ends the process at once with 0, before anything else is done: the updater runs the new AppImage once to finish its install, and it must not start a second AIM', async () => {
    const t = setup({ env: { APPIMAGE_EXIT_AFTER_INSTALL: 'true', AIM_UPDATE_RESTART_PID: '4242' }, aliveUntil: 60_000 });
    enter(t.deps);
    await t.settle();
    expect(t.events).toEqual(['exit:0']);
    expect(t.deps.makePlan).not.toHaveBeenCalled();
    expect(t.deps.runShell).not.toHaveBeenCalled();
    expect(t.deps.processAlive).not.toHaveBeenCalled();
    expect(t.sleeps).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  it.each(['false', '1', '', 'TRUE', ' true'])('APPIMAGE_EXIT_AFTER_INSTALL=%j is not the updater\'s word: the launch goes on', async (value) => {
    const t = setup({ env: { APPIMAGE_EXIT_AFTER_INSTALL: value } });
    enter(t.deps);
    await t.settle();
    expect(t.events).toEqual([`folder:${WIN_WINDOW_FOLDER}`, 'setPath:userData', 'runShell']);
  });

  it('an exit that throws does not throw out of enter', () => {
    const t = setup({ env: { APPIMAGE_EXIT_AFTER_INSTALL: 'true' }, exitThrows: true });
    expect(() => enter(t.deps)).not.toThrow();
    expect(t.events).toEqual(['exit:0']);
  });

  it('with no restart variable nothing waits: the launch is the same as ever, at once', () => {
    const t = setup();
    enter(t.deps);
    expect(t.events).toEqual([`folder:${WIN_WINDOW_FOLDER}`, 'setPath:userData', 'runShell']);
    expect(t.deps.processAlive).not.toHaveBeenCalled();
    expect(t.sleeps).toEqual([]);
  });

  it('a program that is gone already is not waited for: the variable is removed and the launch goes on', async () => {
    const t = setup({ env: { AIM_UPDATE_RESTART_PID: '4242' } });
    enter(t.deps);
    await t.settle();
    expect(t.deps.processAlive).toHaveBeenCalledWith(4242);
    expect(t.sleeps).toEqual([]);
    expect(t.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
    expect(t.events.at(-1)).toBe('runShell');
  });

  it('waits every 200 ms for a program that is still there, and starts when it is gone at one second', async () => {
    const t = setup({ env: { AIM_UPDATE_RESTART_PID: '4242' }, aliveUntil: 1000 });
    let variableAtStart: string | undefined = 'not looked at';
    vi.mocked(t.deps.runShell).mockImplementation(() => {
      variableAtStart = t.env.AIM_UPDATE_RESTART_PID;
      t.events.push('runShell');
    });
    enter(t.deps);
    expect(t.events).toEqual([]);
    await t.settle();
    expect(t.sleeps).toEqual([200, 200, 200, 200, 200]);
    expect(t.clock.at).toBe(1000);
    expect(t.events).toEqual([`folder:${WIN_WINDOW_FOLDER}`, 'setPath:userData', 'runShell']);
    // The variable is gone before the shell starts, so the server never inherits it.
    expect(variableAtStart).toBeUndefined();
    expect(t.notes).toEqual([expect.stringMatching(/^aim: update: waiting for the old AIM \(process 4242\)/), expect.stringMatching(/^aim: update: the old AIM is gone after 1000 ms/)]);
  });

  it('says the wait in whole milliseconds, rounded, on a clock with fractions (performance.now)', async () => {
    // Gone at once, on a clock that moves a fraction of a millisecond with each look: the line the platform build saw was "after 0.2786180000000513 ms".
    const once = setup({ env: { AIM_UPDATE_RESTART_PID: '4242' } });
    let looks = 0;
    once.deps.now = () => 12_345.678 + 0.2786180000000513 * looks++;
    enter(once.deps);
    await once.settle();
    expect(once.notes).toEqual(['aim: update: the old AIM is gone after 1 ms; starting']);
    // A wait of one second on a clock with fractions: a whole number, rounded.
    const later = setup({ env: { AIM_UPDATE_RESTART_PID: '4242' }, aliveUntil: 1000 });
    // The wait begins at 0.1 and ends at 1000.6: 1000.5 ms.
    let first = true;
    later.deps.now = () => {
      if (first) {
        first = false;
        return 0.1;
      }
      return later.clock.at + 0.6;
    };
    enter(later.deps);
    await later.settle();
    expect(later.notes.at(-1)).toBe('aim: update: the old AIM is gone after 1001 ms; starting');
    for (const line of [...once.notes, ...later.notes].filter((note) => note.includes('is gone after'))) expect(line).toMatch(/^aim: update: the old AIM is gone after \d+ ms; starting$/);
  });

  it('starts at thirty seconds when the program is never gone, and says so', async () => {
    const t = setup({ env: { AIM_UPDATE_RESTART_PID: '4242' }, aliveUntil: Number.MAX_SAFE_INTEGER });
    enter(t.deps);
    await t.settle();
    expect(t.clock.at).toBe(30_000);
    expect(t.sleeps).toHaveLength(150);
    expect(new Set(t.sleeps)).toEqual(new Set([200]));
    expect(t.events.at(-1)).toBe('runShell');
    expect(t.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
    expect(t.notes.at(-1)).toMatch(/^aim: update: the old AIM \(process 4242\) was still running after 30 s; starting anyway/);
  });

  it.each(['abc', '0', '-5', '1.5', '', '  ', '4242abc', '0x10'])('a variable that is not a process id (%j) is ignored and removed, and the launch goes on at once', async (value) => {
    const t = setup({ env: { AIM_UPDATE_RESTART_PID: value } });
    enter(t.deps);
    await t.settle();
    expect(t.deps.processAlive).not.toHaveBeenCalled();
    expect(t.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
    expect(t.events.at(-1)).toBe('runShell');
  });

  it('this process\'s own id is not waited for', async () => {
    const t = setup({ env: { AIM_UPDATE_RESTART_PID: '7000' }, aliveUntil: 60_000 });
    enter(t.deps);
    await t.settle();
    expect(t.sleeps).toEqual([]);
    expect(t.events.at(-1)).toBe('runShell');
  });

  it('a look at the program that throws does not hold the launch back', async () => {
    const t = setup({ env: { AIM_UPDATE_RESTART_PID: '4242' }, aliveThrows: true });
    enter(t.deps);
    await t.settle();
    expect(t.events.at(-1)).toBe('runShell');
    expect(t.env.AIM_UPDATE_RESTART_PID).toBeUndefined();
  });

  it('a --quit launch waits for the program too, and then waits for the running app as before', async () => {
    const t = setup({ input: { ...WIN, argv: QUIT_ARGV }, env: { AIM_UPDATE_RESTART_PID: '4242' }, aliveUntil: 400 });
    enter(t.deps);
    await t.settle();
    expect(t.sleeps).toEqual([200, 200]);
    expect(t.deps.waitForQuit).toHaveBeenCalledTimes(1);
    expect(t.events.at(-1)).toBe('exit:0');
  });

  it('makes the plan only after the wait', async () => {
    const t = setup({ env: { AIM_UPDATE_RESTART_PID: '4242' }, aliveUntil: 400 });
    enter(t.deps);
    expect(t.deps.makePlan).not.toHaveBeenCalled();
    await t.settle();
    expect(t.deps.makePlan).toHaveBeenCalledTimes(1);
  });
});

describe('the launch the installer makes after an update (--updated)', () => {
  const UPDATED_NOTE = 'aim: update: started by the installer after an update';
  const updatedArgv = (...rest: string[]): string[] => [String.raw`C:\AIM\AIM.exe`, ...rest];

  it('is a normal start, and says in the log that the installer started it after an update', () => {
    const t = setup({ input: { ...WIN, argv: updatedArgv('--updated') } });
    enter(t.deps);
    expect(t.events).toEqual([`folder:${WIN_WINDOW_FOLDER}`, 'setPath:userData', 'runShell']);
    expect(t.notes).toEqual([UPDATED_NOTE]);
    expect(t.deps.exit).not.toHaveBeenCalled();
  });

  it('says nothing without the flag, and nothing for text that only holds it or follows a --', () => {
    for (const argv of [updatedArgv(), updatedArgv('--hidden'), updatedArgv('--updated-by-hand'), updatedArgv('--', '--updated'), updatedArgv('updated')]) {
      const t = setup({ input: { ...WIN, argv } });
      enter(t.deps);
      expect(t.notes, argv.join(' ')).toEqual([]);
    }
  });

  it('reads the flag among the other arguments, and its line comes before the update\'s wait lines', async () => {
    const t = setup({ input: { ...WIN, argv: updatedArgv('--hidden', '--updated') }, env: { AIM_UPDATE_RESTART_PID: '4242' }, aliveUntil: 400 });
    enter(t.deps);
    await t.settle();
    expect(t.notes).toEqual([UPDATED_NOTE, expect.stringMatching(/^aim: update: waiting for the old AIM \(process 4242\)/), expect.stringMatching(/^aim: update: the old AIM is gone after 400 ms/)]);
    expect(t.events.at(-1)).toBe('runShell');
  });

  it('is said before the plan is made, so a plan that fails is still told', () => {
    const t = setup({ input: { ...WIN, argv: updatedArgv('--updated') }, plan: () => ({ ok: false, mode: 'run', message: 'no home folder' }) });
    enter(t.deps);
    expect(t.notes).toEqual([UPDATED_NOTE]);
    expect(t.events).toEqual(['box:no home folder', 'exit:1']);
  });
});
