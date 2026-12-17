// The Stopping window while AIM finishes a file (D154, D155) and what the tray says: the shell with the supervisor's `finishing` lines, Quit now from the window, and the stop of
// a launch that asked for it. The shell, its server, window and tray are the fakes of shell-harness.ts.
import { describe, expect, it, vi } from 'vitest';
import type { StatusLine } from './status-lines.ts';
import { flush, running } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';

type Finishing = Extract<StatusLine, { type: 'finishing' }>;
const finishing = (patch: Partial<Finishing> = {}): StatusLine => ({ type: 'finishing', file: 'BIG_0001.MOV', bytesDone: 3_200_000_000, bytesTotal: 8_000_000_000, files: 1, ...patch });

/** A running shell that was asked to stop (the window's close, with no tray). */
async function stopping(options: Options = {}) {
  const h = await running(options);
  h.shell.requestStop();
  await flush();
  return h;
}

const views = (h: Awaited<ReturnType<typeof stopping>>) => h.window.showStopping.mock.calls.map(([view]) => view);

describe('the progress the Stopping window shows (D155)', () => {
  it('names the file AIM is finishing and how far it is, without loading a page: the window is given a newer view each time', async () => {
    const h = await stopping();
    const loads = h.window.showStatus.mock.calls.length;
    h.say(finishing());
    h.say(finishing({ bytesDone: 4_000_000_000 }));
    expect(views(h).map((view) => [view.n, view.progress])).toEqual([
      [1, 'Finishing BIG_0001.MOV (3.2 GB of 8 GB)'],
      [2, 'Finishing BIG_0001.MOV (4 GB of 8 GB)'],
    ]);
    expect(h.window.showStatus.mock.calls).toHaveLength(loads);
  });

  it('holds the newest view for a page that asks when it loads (a view pushed before it listened is not lost)', async () => {
    const h = await stopping();
    expect(h.handlers().stopping.view()).toBeUndefined();
    h.say(finishing());
    expect(h.handlers().stopping.view()).toMatchObject({ n: 1, quit: { state: 'offered', label: 'Quit now' } });
  });

  it('is shown for a stop nobody asked for as well (a signal, the worker\'s end): the page is the Stopping page then too', async () => {
    const h = await running();
    h.say({ type: 'stopping' });
    h.say(finishing());
    expect(views(h)).toHaveLength(1);
    expect(h.shell.state()).toBe('running');
    expect(h.handlers().stopping.quitNow()).toBe(true);
    expect(h.server.quitNow).toHaveBeenCalledTimes(1);
  });

  it('is not shown while AIM runs: a finishing line before any stop is no news to the window', async () => {
    const h = await running();
    h.say(finishing());
    expect(views(h)).toEqual([]);
    expect(h.handlers().stopping.view()).toBeUndefined();
  });
});

describe('Quit now from the window (D155)', () => {
  it('writes the line to the supervisor once, and the window then says AIM is stopping now', async () => {
    const h = await stopping();
    h.say(finishing());
    expect(h.handlers().stopping.quitNow()).toBe(true);
    expect(h.handlers().stopping.quitNow()).toBe(false);
    expect(h.server.quitNow).toHaveBeenCalledTimes(1);
    expect(views(h).at(-1)).toMatchObject({ quit: { state: 'asked' } });
    // Only the supervisor's own end quits the app: Quit now ends the wait for the file, not the shell's.
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('is refused while no file is being finished, while AIM runs, and once the supervisor has ended', async () => {
    const stoppedNothing = await stopping();
    expect(stoppedNothing.handlers().stopping.quitNow()).toBe(false);
    const runningOnly = await running();
    runningOnly.say(finishing());
    expect(runningOnly.handlers().stopping.quitNow()).toBe(false);
    const ended = await stopping();
    ended.say(finishing());
    ended.server.exit(0);
    await flush();
    expect(ended.handlers().stopping.quitNow()).toBe(false);
    for (const h of [stoppedNothing, runningOnly, ended]) expect(h.server.quitNow).not.toHaveBeenCalled();
  });

  it('does not change what the tray\'s Quit does: that is the orderly stop, and Quit now is the window\'s button alone', async () => {
    const h = await running({ tray: true });
    await h.trayActions().quit();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.server.quitNow).not.toHaveBeenCalled();
  });
});

describe('the tray while a file is being finished', () => {
  it('says in the menu that AIM is finishing a file, and how many, and builds the menu again only when that changes', async () => {
    const h = await stopping({ tray: true });
    const refreshes = () => h.events.filter((event) => event === 'trayRefresh').length;
    expect(h.trayView().status).toBe('Stopping…');
    const before = refreshes();
    h.say(finishing());
    expect(h.trayView().status).toBe('Finishing a file…');
    expect(refreshes()).toBe(before + 1);
    h.say(finishing({ bytesDone: 5_000_000_000 }));
    expect(refreshes()).toBe(before + 1);
    h.say(finishing({ files: 2 }));
    expect(h.trayView().status).toBe('Finishing 2 files…');
    expect(refreshes()).toBe(before + 2);
  });

  it('says it for a stop nobody asked for as well', async () => {
    const h = await running({ tray: true });
    h.say({ type: 'stopping' });
    h.say(finishing());
    expect(h.trayView().status).toBe('Finishing a file…');
  });
});

describe('a launch that asked for the stop (`AIM.exe --quit`, the installer)', () => {
  it('brings the window to the front when a file is first reported as being finished, so the person sees why the installer waits', async () => {
    const h = await running();
    const reveals = () => h.events.filter((event) => event === 'reveal').length;
    h.shell.secondInstance(['AIM.exe', '--quit']);
    await flush();
    expect(h.shell.state()).toBe('stopping');
    expect(reveals()).toBe(0);
    h.say(finishing());
    h.say(finishing());
    expect(reveals()).toBe(1);
  });

  it('brings it forward once for the whole wait, however often the installer\'s quit asks again around the reports', async () => {
    const h = await running();
    const reveals = () => h.events.filter((event) => event === 'reveal').length;
    for (let ask = 0; ask < 4; ask++) {
      h.shell.secondInstance(['AIM.exe', '--quit']);
      await flush();
      h.say(finishing({ bytesDone: 1_000_000_000 * (ask + 1) }));
    }
    expect(reveals()).toBe(1);
  });

  it('does not bring it forward for the silent installer\'s quit (`--quit --bounded`), which nobody watches', async () => {
    const h = await running();
    h.shell.secondInstance(['AIM.exe', '--quit', '--bounded']);
    await flush();
    expect(h.shell.state()).toBe('stopping');
    h.say(finishing());
    h.say(finishing());
    expect(h.events.filter((event) => event === 'reveal')).toHaveLength(0);
  });

  it('leaves the window where it is when nobody asked it to come forward: the tray\'s Quit, the window\'s close, a signal', async () => {
    const h = await stopping();
    h.say(finishing());
    expect(h.events.filter((event) => event === 'reveal')).toHaveLength(0);
  });
});

describe('the mark `AIM.exe --quit` reads to know that AIM is finishing a file (D156)', () => {
  it('is written each time the supervisor says a file is being finished, and removed when the shell ends', async () => {
    const h = await stopping();
    expect(h.deps.touchFinishing).not.toHaveBeenCalled();
    h.say(finishing());
    h.say(finishing({ bytesDone: 4_000_000_000 }));
    await flush();
    expect(h.deps.touchFinishing).toHaveBeenCalledTimes(2);
    const clears = vi.mocked(h.deps.clearFinishing).mock.calls.length;
    h.server.exit(0);
    await flush();
    expect(h.shell.state()).toBe('ended');
    expect(h.deps.clearFinishing).toHaveBeenCalledTimes(clears + 1);
  });

  it('is removed at the start too, so a mark a killed AIM left is not read by the next one\'s installer', async () => {
    const h = await running();
    expect(h.deps.clearFinishing).toHaveBeenCalled();
  });

  it('that cannot be written is logged once, and the stop goes on', async () => {
    const h = await stopping();
    vi.mocked(h.deps.touchFinishing).mockRejectedValue(new Error('the folder is read-only'));
    h.say(finishing());
    h.say(finishing());
    await flush();
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('stopping');
  });
});
