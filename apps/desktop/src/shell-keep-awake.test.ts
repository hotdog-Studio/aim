// The computer stays awake while an import runs: the shell holds one request to the system while the page says an import runs and the switch is on, and lets it go when the page
// says none runs, when the switch is turned off, when a new document begins in the window and has said nothing yet, when the state leaves running, and at quit. A page that is lost
// keeps its line until its reload's navigation commits (that is a new document, which forgets it), and the page that is loaded then says its first one. The shell, its server and
// window are the fakes of shell-harness.ts; the power service is a recorder that counts the requests held.
import { describe, expect, it } from 'vitest';
import { PAGE_RELOAD_MAX } from './page-loss.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { flush, running } from '../test/shell-harness.ts';

const ON_LINE = 'keep awake: on while an import runs';
const OFF_LINE = 'keep awake: off';

type Running = Awaited<ReturnType<typeof running>>;
const keepAwakeLines = (h: Running): string[] => h.note.mock.calls.map(([line]) => line).filter((line) => line.startsWith('keep awake: '));

describe('the computer stays awake while an import runs', () => {
  it('holds one request while the page says an import runs, and lets it go when it says none', async () => {
    const h = await running();
    expect(h.awake.held()).toBe(0);
    h.shell.setActivity('Importing 1 of 5');
    expect(h.awake.held()).toBe(1);
    h.shell.setActivity('Importing 2 of 5');
    h.shell.setActivity('2 imports running');
    expect(h.awake.start).toHaveBeenCalledTimes(1);
    expect(h.awake.held()).toBe(1);
    h.shell.setActivity('');
    expect(h.awake.held()).toBe(0);
    expect(h.awake.stop).toHaveBeenCalledTimes(1);
    expect(keepAwakeLines(h)).toEqual([ON_LINE, OFF_LINE]);
  });

  it('holds nothing while no import runs: a start of the app, a page that says nothing, a text that is only blanks', async () => {
    const h = await running();
    h.shell.setActivity('');
    h.shell.setActivity('   ');
    expect(h.awake.start).not.toHaveBeenCalled();
  });

  it('holds nothing when the switch is off', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, keepAwake: false } });
    h.shell.setActivity('Importing 1 of 5');
    expect(h.awake.start).not.toHaveBeenCalled();
    expect(h.awake.held()).toBe(0);
  });

  it('holds from the first import when the file has no such switch (the default is on)', async () => {
    const h = await running();
    expect(h.file().keepAwake).toBe(true);
    h.shell.setActivity('Importing');
    expect(h.awake.held()).toBe(1);
  });

  it('lets go at once when the switch is turned off during an import, and holds again when it is turned on while the import still runs', async () => {
    const h = await running();
    h.shell.setActivity('Importing 1 of 5');
    expect(h.awake.held()).toBe(1);
    await h.pageSettings().update({ keepAwake: false });
    expect(h.awake.held()).toBe(0);
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(0);
    await h.pageSettings().update({ keepAwake: true });
    expect(h.awake.held()).toBe(1);
    expect(h.awake.start).toHaveBeenCalledTimes(2);
  });

  it('holds nothing when the switch is turned on and no import runs', async () => {
    const h = await running({ saved: { ...DEFAULT_SETTINGS, keepAwake: false } });
    await h.pageSettings().update({ keepAwake: true });
    expect(h.awake.start).not.toHaveBeenCalled();
  });

  it('keeps the hold, the tray line and the unread picture when the page is lost during an import: the import goes on, and the line stays until the reload\'s navigation commits', async () => {
    const h = await running({ tray: true });
    h.handlers().page.setUnread(3);
    h.shell.setActivity('Importing 1 of 5');
    expect(h.awake.held()).toBe(1);
    h.handlers().pageLost();
    await flush();
    expect(h.shell.state()).toBe('running');
    expect(h.awake.held()).toBe(1);
    expect(h.awake.stop).not.toHaveBeenCalled();
    expect(h.trayView().status).toBe('Importing 1 of 5');
    expect(h.trayView().unread).toBe(true);
  });

  it('lets go when the page that is loaded again says its first line is empty, and holds again for a line that says an import runs', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 1 of 5');
    h.handlers().pageLost();
    await flush();
    expect(h.awake.held()).toBe(1);
    h.shell.setActivity('');
    expect(h.awake.held()).toBe(0);
    expect(h.trayView().status).toBe('Idle');
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(1);
  });

  it('holds on through the loss of a page, up to the navigation of its reload, and renews at the first line of the page that is loaded when an import still runs', async () => {
    const h = await running();
    h.shell.setActivity('Importing 1 of 5');
    h.handlers().pageLost();
    await flush();
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(1);
    expect(h.awake.start).toHaveBeenCalledTimes(1);
  });

  it('plays the real order of a loss: the lost page keeps the hold, the reload\'s navigation lets it go, and the first line of the page that is loaded holds again', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 1 of 5');
    h.handlers().pageLost();
    await flush();
    expect(h.awake.held()).toBe(1);
    h.handlers().pageNavigated();
    expect(h.awake.held()).toBe(0);
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(1);
    expect(h.awake.start).toHaveBeenCalledTimes(2);
  });

  it('lets go when the shell gives up on a page that cannot be brought back: the state is failed and forgets the activity', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 1 of 5');
    for (let loss = 0; loss < PAGE_RELOAD_MAX; loss++) h.handlers().pageLost();
    await flush();
    expect(h.awake.held()).toBe(1);
    h.handlers().pageLost();
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.awake.held()).toBe(0);
    expect(h.awake.stop).toHaveBeenCalledTimes(1);
  });

  it('lets go when the window starts a new document that says nothing (a page outside the app\'s own layout), keeps the unread picture, and holds again for a page that speaks', async () => {
    const h = await running({ tray: true });
    h.handlers().page.setUnread(3);
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(1);
    h.handlers().pageNavigated();
    expect(h.awake.held()).toBe(0);
    expect(h.trayView().status).toBe('Idle');
    expect(h.trayView().unread).toBe(true);
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(1);
  });

  it('holds nothing and changes nothing for a new document when no import runs', async () => {
    const h = await running({ tray: true });
    h.handlers().pageNavigated();
    expect(h.awake.start).not.toHaveBeenCalled();
    expect(h.awake.stop).not.toHaveBeenCalled();
  });

  it('lets go at quit by a call of its own, after the call the change of state makes: two let-go calls are made once the app has ended', async () => {
    const h = await running();
    h.shell.setActivity('Importing 1 of 5');
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.shell.state()).toBe('ended');
    expect(h.awake.releasedIn.filter((state) => state === 'ended')).toHaveLength(2);
    expect(h.awake.held()).toBe(0);
  });

  it('lets go of a page that is reloaded and says an empty first line, and holds for one that says an import runs', async () => {
    const h = await running();
    h.shell.setActivity('Importing 1 of 5');
    // A reload by the user sends no loss: the new page's first line is what the shell hears.
    h.shell.setActivity('');
    expect(h.awake.held()).toBe(0);
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(1);
  });

  it('lets go when AIM begins to stop, and takes no request for a line that comes while it stops', async () => {
    const h = await running();
    h.shell.setActivity('Importing 1 of 5');
    h.shell.requestStop();
    expect(h.awake.held()).toBe(0);
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(0);
    expect(h.awake.start).toHaveBeenCalledTimes(1);
  });

  it('holds nothing at quit: the app ends with no request left', async () => {
    const h = await running();
    h.shell.setActivity('Importing 1 of 5');
    h.shell.requestStop();
    h.server.exit(0);
    await flush();
    expect(h.quits()).toBe(1);
    expect(h.awake.held()).toBe(0);
    expect(h.awake.stop).toHaveBeenCalledTimes(1);
  });

  it('lets go when the server ends on its own during an import', async () => {
    const h = await running();
    h.shell.setActivity('Importing 1 of 5');
    h.server.exit(1);
    await flush();
    expect(h.shell.state()).toBe('failed');
    expect(h.awake.held()).toBe(0);
  });

  it('is not undone by a window that is hidden in the tray: the page still says the import runs', async () => {
    const h = await running({ tray: true });
    h.shell.setActivity('Importing 1 of 5');
    h.handlers().mayClose();
    await flush();
    expect(h.shell.windowHidden()).toBe(true);
    h.shell.setActivity('Importing 2 of 5');
    expect(h.awake.held()).toBe(1);
  });
});
