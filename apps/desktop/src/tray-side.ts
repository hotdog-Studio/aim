// The tray's side of the shell: the tray itself (made once, removed once), what its menu shows (the status line by state, the two
// check marks, the unread picture), and what its items do that are the tray's own (the two switches, the log folder). Plain logic: the tray's maker,
// the settings store and the file manager's opener come in as parameters, and nothing here loads Electron.
//
// It holds the two things only the tray shows: the text the page last said AIM is doing, and whether something is unread. The state itself is the
// life cycle's, read through `state`.
import { attempt } from './attempt.ts';
import { pathOf } from './paths.ts';
import type { DesktopPaths, DesktopPlatform } from './paths.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import type { SettingsStore } from './settings-store.ts';
import type { ShellDeps, ShellState } from './shell-types.ts';
import { TRAY_STATUS_IDLE, TRAY_STATUS_STARTING, TRAY_STATUS_STOPPING } from './texts.ts';
import type { TrayActions, TrayHandle, TraySwitch, TrayView } from './tray.ts';
import type { UpdateState } from './updates.ts';

/** The most characters of the activity text the menu shows; more is cut and ends in an ellipsis. */
export const MAX_ACTIVITY_CHARS = 80;

/**
 * The text the page gave as what AIM is doing, made fit for one menu line: only a string counts, every run of white space and control
 * characters (a line break among them) becomes one space, the ends are trimmed, and a text over `MAX_ACTIVITY_CHARS` characters is cut and
 * ends in an ellipsis. It stays text: nothing in it is read as markup. An empty result means idle.
 */
export function activityText(text: unknown): string {
  if (typeof text !== 'string') return '';
  // Only the start of a very long text is looked at.
  const line = text.slice(0, 4 * MAX_ACTIVITY_CHARS).replaceAll(/[\p{Cc}\s]+/gu, ' ').trim();
  const characters = [...line];
  return characters.length > MAX_ACTIVITY_CHARS ? `${characters.slice(0, MAX_ACTIVITY_CHARS - 1).join('').trimEnd()}…` : line;
}

/** The menu's items that are not the tray's own: the shell gives them (the two switches and the log folder are made here). */
export type ShellTrayActions = Pick<TrayActions, 'open' | 'otherDevices' | 'quit' | 'checkForUpdates' | 'updateAction'>;

export interface TraySideDeps {
  platform: DesktopPlatform;
  paths: DesktopPaths;
  state: () => ShellState;
  /** The heading the failed page has, which is also the status line in `failed`. */
  failedHeading: () => string;
  /** The web is no longer trusted: a stop nobody asked for has begun. */
  distrusted: () => boolean;
  /** What the status line says while a file is being finished, none when none is. */
  finishingText: () => string | undefined;
  /** Where the updater is now: the menu's "Check for updates" and update item follow it. */
  updateState: () => UpdateState;
  store: SettingsStore;
  /** Makes the tray from what its menu shows and does; throws when the system gives none. Absent: there is no tray. */
  createTray: ShellDeps['createTray'];
  openPath: (folder: string) => Promise<string>;
  log: (error: unknown) => void;
}

export interface TraySide {
  /** Makes the tray, or goes on without one: a system that refuses, or an icon that is missing, is logged. `actions` are the items that are not the tray's own. */
  make: (actions: ShellTrayActions) => TrayHandle | undefined;
  /** The tray, when the system gave one. */
  handle: () => TrayHandle | undefined;
  /** Builds the menu again; nothing when there is no tray. Never throws. */
  refresh: () => void;
  /** Takes the tray's icon away, once; the tray is gone from here on (Windows leaves a dead icon otherwise). */
  remove: () => void;
  /** The page's "Open the log folder": the same folder as the tray's item, and a failure rejects (the tray's item logs it instead). */
  logFolder: () => Promise<void>;
  /** The page's `setActivity`: the tray's second line. Only a running AIM takes it. */
  setActivity: (text: string) => void;
  /** Whether the page said AIM is doing something (an import runs). */
  activityShown: () => boolean;
  /** The app is no longer running: what the page said (the activity text and the unread count) is forgotten. */
  forgetActivity: () => void;
  /** Forgets only the activity text (a new document in the window begins with nothing said; the unread count stays as the page last said it) and shows the menu again when there was one. */
  clearActivity: () => void;
  /** The page's `setUnread`: the tray's picture follows, and the menu is built again only when the picture changes. Only a running AIM takes it. */
  setUnread: (count: number) => void;
}

export function createTraySide(deps: TraySideDeps): TraySide {
  const { store } = deps;
  /** The tray, when the system gave one. */
  let tray: TrayHandle | undefined;
  /** What the page last said AIM is doing; kept only while the state is `running`. */
  let activity = '';
  /** How many notifications the page last said are unread. */
  let unread = 0;

  const refresh = (): void => attempt(() => tray?.refresh());

  /** The tray's icon is the unread picture: something is unread and AIM is running. */
  const unreadShown = (): boolean => unread > 0 && deps.state() === 'running';

  /** The tray's second line, by the state: the activity text (or idle) while running, else what the window says. */
  function statusLine(): string {
    switch (deps.state()) {
      case 'running':
        // A stop nobody asked for has begun: the page is already the stopping page.
        if (deps.distrusted()) return deps.finishingText() ?? TRAY_STATUS_STOPPING;
        return activity === '' ? TRAY_STATUS_IDLE : activity;
      case 'stopping':
        return deps.finishingText() ?? TRAY_STATUS_STOPPING;
      case 'failed':
        return deps.failedHeading();
      default:
        return TRAY_STATUS_STARTING;
    }
  }

  const view = (): TrayView => {
    const switches = store.current() ?? DEFAULT_SETTINGS;
    return { status: statusLine(), startAtSignIn: switches.startAtSignIn, showWindowAtSignIn: switches.showWindowAtSignIn, openOnCard: switches.openOnCard, unread: unreadShown(), update: deps.updateState() };
  };

  /** A check item was clicked: one change of the file on the one chain. A failure is logged and leaves the item as it was. */
  function setSwitch(key: TraySwitch, value: boolean): Promise<void> {
    return store.update({ [key]: value }).then(
      () => undefined,
      (error: unknown) => deps.log(error),
    );
  }

  /** Opens the folder of the log file; rejects with the file manager's text when it could not. */
  async function logFolder(): Promise<void> {
    const failed = await deps.openPath(pathOf(deps.platform).dirname(deps.paths.logFile));
    if (failed !== '') throw new Error(failed);
  }

  /** The tray's item: the same, and a failure is logged. */
  const openLogFolder = (): Promise<void> => logFolder().catch((error: unknown) => deps.log(error));

  function make(actions: ShellTrayActions): TrayHandle | undefined {
    tray = makeTray(actions);
    return tray;
  }

  function makeTray(actions: ShellTrayActions): TrayHandle | undefined {
    if (deps.createTray === undefined) return undefined;
    try {
      return deps.createTray({ view, actions: { ...actions, openLogFolder, setSwitch } });
    } catch (error) {
      deps.log(error);
      return undefined;
    }
  }

  function remove(): void {
    const gone = tray;
    tray = undefined;
    attempt(() => gone?.remove());
  }

  function setActivity(text: string): void {
    if (deps.state() !== 'running') return;
    const next = activityText(text);
    if (next === activity) return;
    activity = next;
    refresh();
  }

  function clearActivity(): void {
    if (activity === '') return;
    activity = '';
    refresh();
  }

  function setUnread(count: number): void {
    if (deps.state() !== 'running') return;
    const before = unreadShown();
    unread = count;
    if (unreadShown() !== before) refresh();
  }

  return {
    make,
    handle: () => tray,
    refresh,
    remove,
    logFolder,
    setActivity,
    activityShown: () => activity !== '',
    clearActivity,
    forgetActivity: () => {
      activity = '';
      unread = 0;
    },
    setUnread,
  };
}
