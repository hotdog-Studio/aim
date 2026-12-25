// The shell and the updater: when the updater is told the app runs, how a restart to update goes through the same question as Quit, and what each way of stopping
// does when the server has stopped (install and start the new program, install only, or quit as always). The shell, its server, window and tray are the fakes of
// shell-harness.ts; the updater itself is tested in updates.test.ts.
import { describe, expect, it } from 'vitest';
import { INSTALL_QUIT_WAIT_MS } from './shell.ts';
import { flush, harness, running } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';

const INSTALLS: Options = { update: { installs: true } };

type Running = Awaited<ReturnType<typeof running>>;

/** A running shell that is given the updater's calls, and a tray when it is asked for. */
const updating = (options: Options = {}) => running({ ...INSTALLS, ...options });

describe('telling the updater the app runs', () => {
  it('is done once, when the app is loaded and the shell is running', async () => {
    const h = await updating();
    expect(h.onRunning).toHaveBeenCalledTimes(1);
    expect(h.shell.state()).toBe('running');
    expect(h.events.indexOf('loadApp')).toBeLessThan(h.events.indexOf('onRunning'));
  });

  it('is not done for a start that failed', async () => {
    const h = harness({ ...INSTALLS, proof: 'impostor' });
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.onRunning).not.toHaveBeenCalled();
  });

  it('is not done before the server is up', async () => {
    const h = harness(INSTALLS);
    void h.shell.start();
    await flush();
    expect(h.onRunning).not.toHaveBeenCalled();
  });

  it('is survived when the updater throws: the shell runs', async () => {
    const h = harness(INSTALLS);
    h.onRunning.mockImplementation(() => {
      throw new Error('the updater could not start');
    });
    const started = h.shell.start();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(h.shell.state()).toBe('running');
  });
});

describe('restart to update', () => {
  it('with nothing running asks nothing, shows the stopping page, asks the stop once and installs only after the server has exited, starting the new program', async () => {
    const h = await updating();
    await h.shell.restartToUpdate();
    expect(h.window.askToQuit).not.toHaveBeenCalled();
    expect(h.shell.state()).toBe('stopping');
    expect(h.window.reveal).toHaveBeenCalled();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.installUpdate).not.toHaveBeenCalled();
    expect(h.quits()).toBe(0);
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).toHaveBeenCalledExactlyOnceWith(true);
    expect(h.events.indexOf('install:true')).toBeGreaterThan(h.events.indexOf('distrust'));
    expect(h.shell.state()).toBe('ended');
  });

  it('never installs while the server runs: asking again, or waiting, installs nothing', async () => {
    const h = await updating();
    await h.shell.restartToUpdate();
    await h.shell.restartToUpdate();
    await flush();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.installUpdate).not.toHaveBeenCalled();
  });

  it('with an import running asks first, on the shown window, and stops and installs when the answer is yes', async () => {
    const h = await updating({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    const restarting = h.shell.restartToUpdate();
    await flush();
    expect(h.openQuestions()).toBe(1);
    expect(h.server.stop).not.toHaveBeenCalled();
    h.answer(true);
    await restarting;
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.installUpdate).not.toHaveBeenCalled();
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('with an import running and the answer Cancel changes nothing: still running, nothing stopped, nothing installed', async () => {
    const h = await updating({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    const restarting = h.shell.restartToUpdate();
    await flush();
    h.answer(false);
    await restarting;
    expect(h.shell.state()).toBe('running');
    expect(h.server.stop).not.toHaveBeenCalled();
    expect(h.installUpdate).not.toHaveBeenCalled();
  });

  it('with a question that cannot be shown stops anyway after the next ask, as Quit does', async () => {
    const h = await updating({ tray: true });
    h.shell.setActivity('Importing 41 of 120');
    const first = h.shell.restartToUpdate();
    await flush();
    h.failQuestion(new Error('no dialog'));
    await first;
    expect(h.shell.state()).toBe('running');
    await h.shell.restartToUpdate();
    expect(h.shell.state()).toBe('stopping');
  });

  it('after the app has ended asks nothing and stops nothing', async () => {
    const h = await updating();
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    await h.shell.restartToUpdate();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });
});

describe('what the stop was for decides what happens when the server has stopped', () => {
  const asks: Array<{ name: string; options?: Options; ask: (h: Running) => unknown; install: boolean | undefined }> = [
    { name: 'a restart to update', ask: (h) => h.shell.restartToUpdate(), install: true },
    { name: "the tray's Quit", options: { tray: true }, ask: (h) => h.trayActions().quit(), install: false },
    { name: 'closing the window, where that quits AIM', ask: (h) => h.handlers().mayClose(), install: false },
    { name: "the person's Quit, asked of the shell itself", ask: (h) => h.shell.quit(), install: false },
    { name: "a second launch with --quit (the installer's own step: never an install)", ask: (h) => h.shell.secondInstance(['AIM.exe', '--quit']), install: undefined },
    { name: 'a second launch with --quit --bounded (the silent installer)', ask: (h) => h.shell.secondInstance(['AIM.exe', '--quit', '--bounded']), install: undefined },
    { name: 'the session ending', ask: (h) => h.handlers().sessionEnded(), install: undefined },
    { name: 'the system asking whether the session may end', ask: (h) => h.handlers().holdSessionEnd(['shutdown']), install: undefined },
    { name: "Electron's own quit (before-quit)", ask: (h) => h.shell.mayQuit(), install: undefined },
    { name: 'the last window closing', ask: (h) => h.shell.windowsClosed(), install: undefined },
    { name: 'a signal (a stop with no reason)', ask: (h) => h.shell.requestStop(), install: undefined },
  ];

  it.each(asks)('$name', async ({ options, ask, install }) => {
    const h = await updating(options);
    await ask(h);
    await flush();
    expect(h.installUpdate).not.toHaveBeenCalled();
    h.server.exit(0);
    await flush();
    if (install === undefined) {
      expect(h.installUpdate).not.toHaveBeenCalled();
      expect(h.quits()).toBe(1);
    } else {
      expect(h.installUpdate).toHaveBeenCalledExactlyOnceWith(install);
      // The updater quits the app itself.
      expect(h.quits()).toBe(0);
    }
    expect(h.shell.state()).toBe('ended');
  });

  it('a session that ends while a restart to update waits for the server installs nothing: the system is going down', async () => {
    const h = await updating();
    await h.shell.restartToUpdate();
    h.handlers().sessionEnded();
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });

  it('a signal while a restart to update waits for the server installs nothing', async () => {
    const h = await updating();
    await h.shell.restartToUpdate();
    h.shell.requestStop('other');
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });

  it('a Quit while a restart to update waits for the server installs without starting the new program: the person said quit', async () => {
    const h = await updating({ tray: true });
    await h.shell.restartToUpdate();
    await h.trayActions().quit();
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('a restart to update asked while a Quit waits does not turn the quit into a restart', async () => {
    const h = await updating({ tray: true });
    await h.trayActions().quit();
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('a stop that began with no reason is not turned into an install by a later restart', async () => {
    const h = await updating();
    h.shell.requestStop();
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).not.toHaveBeenCalled();
    expect(h.quits()).toBe(1);
  });
});

describe('the install and the quit', () => {
  it('leaves the quit to the updater when it took over: no quit of the shell, none of the end, and no second stop at the updater\'s own quit', async () => {
    const h = await updating();
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(0);
    // The updater's quit on the next tick: Electron's before-quit goes to the shell, which lets it through and asks nothing.
    expect(h.shell.mayQuit()).toBe(true);
    expect(h.server.stop).toHaveBeenCalledTimes(1);
  });

  it('quits as always when the install says nothing was installed', async () => {
    const h = await updating({ update: { installs: false } });
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(1);
    expect(h.sleeps).toEqual([]);
  });

  it('quits as always, and logs it, when the install throws', async () => {
    const h = await updating({ update: { installs: 'throws' } });
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'spawn EACCES' }));
  });

  it('quits as always when the shell has no updater to ask', async () => {
    const h = await running({ tray: true });
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });

  it('quits after ten seconds, and says why, when the updater took over and the app is still there (the install did not go ahead)', async () => {
    const h = await updating();
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(0);
    expect(INSTALL_QUIT_WAIT_MS).toBe(10_000);
    expect(h.sleeps.map((pause) => pause.ms)).toEqual([INSTALL_QUIT_WAIT_MS]);
    await h.tick(INSTALL_QUIT_WAIT_MS);
    expect(h.quits()).toBe(1);
    expect(h.note).toHaveBeenCalledWith(expect.stringMatching(/^aim: update: .*still running after .*10 s/));
  });

  it('waits for an install that answers with a promise (an update still being put next to the AppImage), and leaves the quit to the updater when it took over', async () => {
    const h = await updating({ update: { installs: 'later' } });
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.installUpdate).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(0);
    expect(h.sleeps).toEqual([]);
    h.settleInstall();
    await flush();
    expect(h.quits()).toBe(0);
    expect(h.sleeps.map((pause) => pause.ms)).toEqual([INSTALL_QUIT_WAIT_MS]);
  });

  it('quits as always when the awaited install says nothing was installed', async () => {
    const h = await updating({ update: { installs: 'later-false' } });
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(0);
    h.settleInstall();
    await flush();
    expect(h.quits()).toBe(1);
    expect(h.sleeps).toEqual([]);
  });

  it('quits as always, and logs it, when the awaited install rejects', async () => {
    const h = await updating({ update: { installs: 'later-rejects' } });
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    h.settleInstall();
    await flush();
    expect(h.quits()).toBe(1);
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'the copy failed' }));
  });

  it('a stop does not ask the server again once the install has begun', async () => {
    const h = await updating();
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    h.shell.requestStop();
    expect(h.server.stop).toHaveBeenCalledTimes(1);
    expect(h.installUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('the end of the shell', () => {
  it('tells the updater once, after the install was asked', async () => {
    const h = await updating();
    await h.shell.restartToUpdate();
    h.server.exit(0);
    await flush();
    expect(h.onEnded).toHaveBeenCalledTimes(1);
    expect(h.events.indexOf('onEnded')).toBeGreaterThan(h.events.indexOf('install:true'));
  });

  it('tells the updater also when the app quits as always', async () => {
    const h = await updating();
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.onEnded).toHaveBeenCalledTimes(1);
    expect(h.quits()).toBe(1);
  });

  it('is not made to fail by an updater that throws at the end', async () => {
    const h = await updating();
    h.onEnded.mockImplementation(() => {
      throw new Error('cannot dispose');
    });
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
  });
});
