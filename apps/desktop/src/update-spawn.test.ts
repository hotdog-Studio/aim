import { describe, expect, it, vi } from 'vitest';
import { O_CLOEXEC, flagsOf, inheritedDescriptors, startWithoutInherited, stdioWithout } from './update-spawn.ts';
import type { CleanStartDeps, DescriptorTable } from './update-spawn.ts';

/** A descriptor table: each open descriptor with its flags (undefined: it closed between the listing and the look). */
function table(entries: Record<string, number | undefined>, extra: readonly string[] = []): DescriptorTable {
  return { list: () => [...Object.keys(entries), ...extra], flags: (fd) => entries[String(fd)] };
}

/** What a shell launched by the AppImage's runtime holds: 0-2, a cloexec socket of Electron's, the runtime's keepalive read end (4) and its mount folder at 1023 (no cloexec). */
const SHELL = table({ 0: 0o2, 1: 0o1, 2: 0o2, 3: O_CLOEXEC | 0o2, 4: 0o0, 19: undefined, 1023: 0o100000 }, ['.', 'x']);

/** electron-updater's `spawnLog` as 6.8.11 has it: `spawn(cmd, args, { stdio, env, detached: true })`, with stdio "ignore" when none is given. */
function fakeUpdater(order: string[]) {
  const spawns: { cmd: string; args: string[]; options: { stdio: unknown; env: unknown; detached: boolean } }[] = [];
  const updater = {
    spawnLog(cmd: string, args: string[] = [], env: unknown = undefined, stdio: unknown = 'ignore'): Promise<boolean> {
      order.push('spawn');
      spawns.push({ cmd, args, options: { stdio, env, detached: true } });
      return Promise.resolve(true);
    },
  };
  return { updater, spawns };
}

function deps(order: string[], over: Partial<CleanStartDeps> = {}) {
  const lines: string[] = [];
  const made: CleanStartDeps = {
    table: SHELL,
    openDevNull: () => {
      order.push('open');
      return 77;
    },
    close: (fd) => order.push(`close ${fd}`),
    note: (line) => lines.push(line),
    ...over,
  };
  return { deps: made, lines };
}

const ENV = { APPIMAGE_SILENT_INSTALL: 'true', AIM_UPDATE_RESTART_PID: '4242', APPIMAGE: '/home/a/AIM-1.20.4-linux-x86_64.AppImage' };
const NEW_FILE = '/home/a/AIM-1.20.5-linux-x86_64.AppImage';

describe('the descriptors a new program would inherit', () => {
  it('reads the flags of an fdinfo text, in octal', () => {
    expect(flagsOf('pos:\t0\nflags:\t02100002\nmnt_id:\t15\nino:\t42\n')).toBe(0o2100002);
    expect(flagsOf('pos:\t0\nflags:\t0100000\n')).toBe(0o100000);
    expect(flagsOf('pos:\t0\n')).toBeUndefined();
  });

  it('takes the open ones above 2 without close-on-exec, lowest first, and leaves the close-on-exec ones, 0-2, closed ones and names that are no number', () => {
    expect(O_CLOEXEC).toBe(0o2000000);
    expect(inheritedDescriptors(SHELL)).toEqual([4, 1023]);
  });

  it('has none when the table cannot be read (no /proc)', () => {
    expect(
      inheritedDescriptors({
        list: () => {
          throw new Error('ENOENT: /proc/self/fd');
        },
        flags: () => 0,
      }),
    ).toEqual([]);
  });

  it('gives 0-2 as "ignore" (electron-updater\'s own: /dev/null), /dev/null in each inherited place, and "ignore" everywhere else', () => {
    const stdio = stdioWithout([4, 1023], 77);
    expect(stdio).toHaveLength(1024);
    expect(stdio.slice(0, 6)).toEqual(['ignore', 'ignore', 'ignore', 'ignore', 77, 'ignore']);
    expect(stdio[1023]).toBe(77);
    expect(stdio.filter((entry) => entry === 77)).toHaveLength(2);
    expect(stdioWithout([], 77)).toEqual(['ignore', 'ignore', 'ignore']);
  });
});

describe('the start of the new AppImage', () => {
  it('starts the same program with the same arguments and environment, detached, with /dev/null in place of the inherited descriptors, and closes its /dev/null after', async () => {
    const order: string[] = [];
    const { updater, spawns } = fakeUpdater(order);
    const { deps: made, lines } = deps(order);
    expect(startWithoutInherited(updater, made)).toBe(updater);
    await expect(updater.spawnLog(NEW_FILE, [], ENV)).resolves.toBe(true);
    expect(spawns).toHaveLength(1);
    expect(spawns[0].cmd).toBe(NEW_FILE);
    expect(spawns[0].args).toEqual([]);
    expect(spawns[0].options.env).toBe(ENV);
    expect(spawns[0].options.detached).toBe(true);
    expect(spawns[0].options.stdio).toEqual(stdioWithout([4, 1023], 77));
    expect(order).toEqual(['open', 'spawn', 'close 77']);
    expect(lines).toEqual(["aim: update: the new AppImage gets /dev/null in place of this AIM's descriptors 4, 1023, so it does not keep this AppImage mounted"]);
  });

  it('changes nothing when nothing would be inherited (an AppImage run with extract-and-run has no keepalive pipe)', async () => {
    const order: string[] = [];
    const { updater, spawns } = fakeUpdater(order);
    const { deps: made, lines } = deps(order, { table: table({ 0: 0, 1: 0, 2: 0, 3: O_CLOEXEC }) });
    startWithoutInherited(updater, made);
    await updater.spawnLog(NEW_FILE, [], ENV);
    expect(spawns[0].options.stdio).toBe('ignore');
    expect(order).toEqual(['spawn']);
    expect(lines).toEqual([]);
  });

  it('leaves a start that names its own stdio as it is', async () => {
    const order: string[] = [];
    const { updater, spawns } = fakeUpdater(order);
    startWithoutInherited(updater, deps(order).deps);
    await updater.spawnLog('/x', ['a'], ENV, 'inherit');
    expect(spawns[0].options.stdio).toBe('inherit');
    expect(order).toEqual(['spawn']);
  });

  it('says so and starts as before when /dev/null cannot be opened', async () => {
    const order: string[] = [];
    const { updater, spawns } = fakeUpdater(order);
    const { deps: made, lines } = deps(order, {
      openDevNull: () => {
        throw new Error('EMFILE: too many open files');
      },
    });
    startWithoutInherited(updater, made);
    await expect(updater.spawnLog(NEW_FILE, [], ENV)).resolves.toBe(true);
    expect(spawns[0].options.stdio).toBe('ignore');
    expect(lines).toEqual(['aim: update: /dev/null could not be opened, so the new AppImage inherits descriptors 4, 1023: EMFILE: too many open files']);
  });

  it('still starts the program when its /dev/null will not close', async () => {
    const order: string[] = [];
    const { updater, spawns } = fakeUpdater(order);
    const close = vi.fn(() => {
      throw new Error('EBADF');
    });
    startWithoutInherited(updater, deps(order, { close }).deps);
    await expect(updater.spawnLog(NEW_FILE, [], ENV)).resolves.toBe(true);
    expect(spawns).toHaveLength(1);
    expect(close).toHaveBeenCalledExactlyOnceWith(77);
  });

  describe('a clean start that does not start', () => {
    /** An updater whose first start fails the way `failWith` says (rejects, or throws at once) and whose later ones start. */
    function failingFirst(order: string[], how: 'rejects' | 'throws', second: 'starts' | Error = 'starts') {
      const stdios: unknown[] = [];
      const error = new Error('spawn E2BIG');
      const updater = {
        spawnLog(cmd: string, args: string[] = [], env: unknown = undefined, stdio: unknown = 'ignore'): Promise<boolean> {
          order.push('spawn');
          stdios.push(stdio);
          expect([args, env]).toEqual([[], ENV]);
          if (stdios.length === 1) {
            if (how === 'throws') throw error;
            return Promise.reject(error);
          }
          return second === 'starts' ? Promise.resolve(cmd !== '') : Promise.reject(second);
        },
      };
      return { updater, stdios, error };
    }

    it.each(['rejects', 'throws'] as const)('when the first start %s, the new AppImage is started once more the plain way, with the caller\'s own stdio, and /dev/null is closed', async (how) => {
      const order: string[] = [];
      const { updater, stdios } = failingFirst(order, how);
      const { deps: made, lines } = deps(order);
      startWithoutInherited(updater, made);
      await expect(updater.spawnLog(NEW_FILE, [], ENV)).resolves.toBe(true);
      expect(stdios).toEqual([stdioWithout([4, 1023], 77), 'ignore']);
      expect(order).toEqual(['open', 'spawn', 'close 77', 'spawn']);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe('aim: update: the clean start failed (spawn E2BIG): starting the new AppImage the plain way');
    });

    it('a plain start that fails too is passed on unchanged, and nothing is tried a third time', async () => {
      const order: string[] = [];
      const refused = new Error('spawn EACCES');
      const { updater, stdios } = failingFirst(order, 'rejects', refused);
      startWithoutInherited(updater, deps(order).deps);
      await expect(updater.spawnLog(NEW_FILE, [], ENV)).rejects.toBe(refused);
      expect(stdios).toHaveLength(2);
    });

    it('a clean start that works is not started twice', async () => {
      const order: string[] = [];
      const { updater, spawns } = fakeUpdater(order);
      startWithoutInherited(updater, deps(order).deps);
      await updater.spawnLog(NEW_FILE, [], ENV);
      expect(spawns).toHaveLength(1);
    });
  });

  it('reads the table at the start, not when the updater is made (descriptors change while AIM runs)', async () => {
    const order: string[] = [];
    const { updater, spawns } = fakeUpdater(order);
    const list = vi.fn(() => ['0', '1', '2', '5']);
    startWithoutInherited(updater, deps(order, { table: { list, flags: () => 0 } }).deps);
    expect(list).not.toHaveBeenCalled();
    await updater.spawnLog(NEW_FILE, [], ENV);
    expect(list).toHaveBeenCalledTimes(1);
    expect(spawns[0].options.stdio).toEqual(['ignore', 'ignore', 'ignore', 'ignore', 'ignore', 77]);
  });
});
