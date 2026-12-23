// The shell's side of the updater's state: the one place that listens to it. A change builds the tray's menu again when the menu changed, is pushed to the window's page, and (when an
// update is ready) is said once in a notification. The page's three calls and the tray's two items start the updater's steps from here, and never wait for them. Plain logic: the
// updater, the window, the tray and the notifier come in as parameters, and nothing here loads Electron.
import { attempt } from './attempt.ts';
import { NO_UPDATES } from './ipc.ts';
import type { UpdatesAccess } from './ipc.ts';
import type { ShellDeps, ShellUpdates, ShellWindow } from './shell-types.ts';
import { updateItemText, updateReadyBody, updateReadyTitle } from './texts.ts';
import { canCheckForUpdates } from './tray.ts';
import type { TrayHandle } from './tray.ts';
import type { UpdateState } from './updates.ts';

export interface UpdateSideDeps {
  /** The updater. Absent: the state is `off`, nothing is started and nothing is listened to. */
  updates: ShellUpdates | undefined;
  window: () => ShellWindow | undefined;
  /** The tray, when the system gave one: where Windows' balloon goes. */
  tray: () => TrayHandle | undefined;
  /** Builds the tray's menu again. */
  refreshTray: () => void;
  /** The switch "Install updates automatically" as it is now: what a notification says happens next. */
  autoUpdate: () => boolean;
  notify: ShellDeps['notify'];
  /** What a click on the notification does: shows the window at the Settings pane. */
  openPane: () => void;
  log: (error: unknown) => void;
}

export interface UpdateSide {
  /** What the tray and the page's calls use: the state, and the steps. With no updater the state is `off`, and a step does nothing. */
  access: UpdatesAccess;
  /** The updater's state now. */
  state: () => UpdateState;
  /** Lets go of the updater, once: nothing is heard, pushed or said from here on. */
  stop: () => void;
}

/** What the tray's menu shows of a state: whether "Check for updates" can be chosen, and the update item's words. A state that shows the same menu rebuilds nothing. */
const menuOf = (state: UpdateState): string => `${canCheckForUpdates(state)}|${updateItemText(state) ?? ''}`;

export function createUpdateSide(deps: UpdateSideDeps): UpdateSide {
  const access = deps.updates ?? NO_UPDATES;
  /** The versions that were said ready in this run: one notification for each. */
  const said = new Set<string>();
  let menu = menuOf(access.state());

  function sayReady(version: string): void {
    if (said.has(version)) return;
    said.add(version);
    try {
      deps.notify?.({ title: updateReadyTitle(version), body: updateReadyBody(deps.autoUpdate()) }, deps.tray(), deps.openPane);
    } catch (error) {
      deps.log(error);
    }
  }

  function changed(next: UpdateState): void {
    // The page hears every change, a download's percent too: it shows it.
    attempt(() => deps.window()?.updateChanged(next));
    const shown = menuOf(next);
    if (shown !== menu) {
      menu = shown;
      deps.refreshTray();
    }
    if (next.kind === 'ready') sayReady(next.version);
  }

  const unsubscribe = deps.updates?.onChange(changed);
  let stopped = false;

  return {
    access,
    state: () => access.state(),
    stop: () => {
      if (stopped) return;
      stopped = true;
      attempt(() => unsubscribe?.());
    },
  };
}
