// The one place the shell's settings file is changed (design 6.2, 6.6). Plain logic: the file's read and write come in as parameters, and nothing
// here loads Electron.
//
// Four things change `desktop.json` in the shell's process: the page's `setSettings`, the tray's two check items, the tray hint and the
// ports a start chooses. Each is a read, a merge and a write of the WHOLE document, so two of them at once would lose one change. Every one
// goes through `update`, which runs them one after another on one chain: the second reads only after the first has been written.
// The store also remembers the document it last read or wrote (what the tray's check marks show) and tells what acts on the settings
// (`saved`, Task 226's start-at-sign-in) after every write that worked.
import type { DesktopSettings } from './settings.ts';

export interface SettingsStoreDeps {
  /** The file's read; throws when it cannot be read (`readSettings`). */
  read: () => Promise<DesktopSettings>;
  /** The file's write of a whole document. */
  write: (settings: DesktopSettings) => Promise<void>;
  /** The remembered document changed (it was read or written): `next` is it, `previous` the one before, none the first time. */
  adopted?: (next: DesktopSettings, previous: DesktopSettings | undefined) => void;
  /** A write worked: `next` is the document written and `previous` the one remembered before it. May return a promise; a throw or a rejection is logged. */
  saved?: (next: DesktopSettings, previous: DesktopSettings | undefined) => void | Promise<void>;
  /** Where a failing listener or hook is reported. */
  log: (error: unknown) => void;
}

export interface SettingsStore {
  /** The file's document after every change asked before this read; remembered. Throws when it cannot be read, and remembers nothing then. */
  read: () => Promise<DesktopSettings>;
  /** Reads the file, puts `patch` over it, writes it back, one change after another; answers with the document written. A failure is thrown to this caller only. */
  update: (patch: Partial<DesktopSettings>) => Promise<DesktopSettings>;
  /** The document last read or written, if any. */
  current: () => DesktopSettings | undefined;
}

export function createSettingsStore(deps: SettingsStoreDeps): SettingsStore {
  let last: DesktopSettings | undefined;
  /** The end of the changes asked so far; it never rejects, so a failed change does not stop the next. */
  let chain: Promise<unknown> = Promise.resolve();

  /** Runs a listener or a hook: whatever it does wrong is logged and never reaches the caller. */
  const guarded = (action: () => void | Promise<void>): void => {
    try {
      void Promise.resolve(action()).catch((error: unknown) => deps.log(error));
    } catch (error) {
      deps.log(error);
    }
  };

  function adopt(next: DesktopSettings): DesktopSettings | undefined {
    const previous = last;
    last = next;
    guarded(() => deps.adopted?.(next, previous));
    return previous;
  }

  /** Puts `step` at the end of the chain: it starts when every step asked before it has ended, whether those worked or not. */
  function inOrder<T>(step: () => Promise<T>): Promise<T> {
    const change = chain.then(step);
    chain = change.catch(() => undefined);
    return change;
  }

  /** A read is a step of the chain like a change: one that was opened before a write cannot end after it and put the older document over it. */
  function read(): Promise<DesktopSettings> {
    return inOrder(async () => {
      const settings = await deps.read();
      adopt(settings);
      return settings;
    });
  }

  function update(patch: Partial<DesktopSettings>): Promise<DesktopSettings> {
    return inOrder(async () => {
      const next: DesktopSettings = { ...(await deps.read()), ...patch };
      await deps.write(next);
      const previous = adopt(next);
      guarded(() => deps.saved?.(next, previous));
      return next;
    });
  }

  return { read, update, current: () => last };
}
