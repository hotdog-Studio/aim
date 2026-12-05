// The shell and the settings the window's page shows (D153): every change of the settings document is pushed to the window, whoever made it (the tray, the page, the real
// start entry), and the page's "Open the log folder" opens the same folder as the tray's item. The shell, its window and its tray are the fakes of shell-harness.ts.
import { describe, expect, it } from 'vitest';
import { flush, harness, running } from '../test/shell-harness.ts';
import { DEFAULT_SETTINGS } from './settings.ts';

describe('the push of the settings to the window', () => {
  it("sends the new document when the tray's item changes a switch", async () => {
    const h = await running({ tray: true });
    h.window.settingsChanged.mockClear();
    await h.trayActions().setSwitch('openOnCard', false);
    expect(h.window.settingsChanged).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...DEFAULT_SETTINGS, openOnCard: false }));
  });

  it("sends the new document when the page's own call changes one, so a second pane open on the page follows", async () => {
    const h = await running({ tray: true });
    h.window.settingsChanged.mockClear();
    await h.pageSettings().update({ showWindowAtSignIn: true });
    expect(h.window.settingsChanged).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...DEFAULT_SETTINGS, showWindowAtSignIn: true }));
  });

  it('sends nothing for a read that finds the document as it was, and nothing for the first read of a start', async () => {
    const h = harness({ tray: true });
    void h.shell.start();
    await flush();
    expect(h.window.settingsChanged).not.toHaveBeenCalled();
    h.server.up();
    await flush();
    await h.pageSettings().read();
    await h.pageSettings().read();
    expect(h.window.settingsChanged).not.toHaveBeenCalled();
  });

  it('sends the state a read of the real start entry found, when Task Manager turned the switch off', async () => {
    const h = await running({ tray: true, saved: { ...DEFAULT_SETTINGS, startAtSignIn: true }, autostart: { entry: true } });
    h.window.settingsChanged.mockClear();
    h.entry.is = false;
    await h.pageSettings().read();
    expect(h.window.settingsChanged).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...DEFAULT_SETTINGS, startAtSignIn: false }));
  });

  it('sends a change of the file that is a change of any key, in the order they were made', async () => {
    const h = await running({ tray: true });
    h.window.settingsChanged.mockClear();
    await h.trayActions().setSwitch('startAtSignIn', true);
    await h.trayActions().setSwitch('showWindowAtSignIn', true);
    expect(h.window.settingsChanged.mock.calls.map(([settings]) => [settings.startAtSignIn, settings.showWindowAtSignIn])).toEqual([
      [true, false],
      [true, true],
    ]);
  });

  it('is not thrown into the shell when the window fails to take it', async () => {
    const h = await running({ tray: true });
    h.window.settingsChanged.mockImplementation(() => {
      throw new Error('the window is gone');
    });
    await expect(h.trayActions().setSwitch('openOnCard', false)).resolves.toBeUndefined();
    expect(h.file().openOnCard).toBe(false);
  });
});

describe("the settings document's sequence number", () => {
  it('grows with each change and is carried in every push and every answer of a settings call', async () => {
    const h = await running({ tray: true });
    const first = (await h.pageSettings().read()).revision;
    expect(first).toBeGreaterThan(0);
    h.window.settingsChanged.mockClear();
    await h.trayActions().setSwitch('openOnCard', false);
    const second = (await h.pageSettings().update({ showWindowAtSignIn: true })).revision;
    const pushes = h.window.settingsChanged.mock.calls.map(([settings]) => settings.revision);
    expect(pushes).toHaveLength(2);
    expect(pushes[0]).toBeGreaterThan(first);
    expect(pushes[1]).toBeGreaterThan(pushes[0] ?? 0);
    // The answer of a change is the document of the push that change made, with the same number.
    expect(second).toBe(pushes[1]);
    expect((await h.pageSettings().read()).revision).toBe(second);
  });

  it('does not grow for a read that finds the document as it was, so a read made now and a push already seen are one document', async () => {
    const h = await running({ tray: true });
    const a = await h.pageSettings().read();
    const b = await h.pageSettings().read();
    expect(b.revision).toBe(a.revision);
    await h.pageSettings().update({ openOnCard: true });
    expect((await h.pageSettings().read()).revision).toBe(a.revision);
  });

  it('is not stored: desktop.json holds no revision', async () => {
    const h = await running({ tray: true });
    await h.trayActions().setSwitch('openOnCard', false);
    expect(Object.keys(h.file())).not.toContain('revision');
  });
});

describe('"Open the log folder" for the page', () => {
  it("opens the folder of the log file with the file manager, as the tray's item does", async () => {
    const h = await running({ tray: true });
    await h.handlers().logFolder();
    const logFile = h.deps.paths.logFile;
    expect(h.openPath).toHaveBeenCalledExactlyOnceWith(logFile.slice(0, logFile.lastIndexOf('\\')));
  });

  it('is refused with the file manager\'s text when it could not open the folder (the tray only logs it)', async () => {
    const h = await running({ tray: true, openPathResult: 'no file manager' });
    await expect(h.handlers().logFolder()).rejects.toThrow('no file manager');
  });

  it('works in a shell that has no tray', async () => {
    const h = await running();
    await h.handlers().logFolder();
    expect(h.openPath).toHaveBeenCalledTimes(1);
  });
});
