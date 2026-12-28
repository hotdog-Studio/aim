// The words and the small rules of the Settings pane "Desktop app", apart from the component so a unit test can reach them. The pane mirrors the tray menu's settings, so its
// words are the tray's, character for character (`apps/desktop/src/texts.ts`): `web-mirror.test.ts` in the desktop package compares each one, because the web cannot import them.
import type { DesktopPlatform, DesktopSettings, FailedWhat, InstallKind, MenuEntryKind, UpdateState } from './desktop.ts';
import { formatTimestamp } from './format.ts';

/** The pane's anchor: the tray's "Other devices…" opens the app at `/settings#desktop-app`. */
export const DESKTOP_APP_ANCHOR = 'desktop-app';

/** The pane's title. It exists only in the desktop app's window. */
export const DESKTOP_APP_TITLE = 'Desktop app';

/** The tray's three check items, in its order. */
export const START_AT_SIGN_IN = 'Start when I sign in';
export const SHOW_WINDOW_AT_SIGN_IN = 'Show the window at sign-in';
export const OPEN_ON_CARD = 'Open when a card is plugged in';

/** The tray's "Other devices…" is a menu item that opens this section; its heading has the same words without the ellipsis (the section is the page, not a step on the way to one). */
export const OTHER_DEVICES_HEADING = 'Other devices';

/** The tray's "Open the log folder", as the pane's button. */
export const OPEN_LOG_FOLDER = 'Open the log folder';

/** What the pane says under "Show the window at sign-in" while it is greyed. */
export const NEEDS_START_AT_SIGN_IN = `Available while "${START_AT_SIGN_IN}" is on.`;

/** The switch that keeps the computer from going to sleep while an import runs (the shell's `keepAwake`; the tray has no item for it), and the line under it. */
export const KEEP_AWAKE_LABEL = 'Keep the computer awake during imports';
export const KEEP_AWAKE_HINT = 'The screen may still turn off.';

/** The switches of the pane that are settings of the shell: the tray's three in its order, then the one that is the pane's own. Each has the key it stores and the words beside it, and may have a hint that is always shown. */
export const PANE_SWITCHES = [
  { key: 'startAtSignIn', label: START_AT_SIGN_IN },
  { key: 'showWindowAtSignIn', label: SHOW_WINDOW_AT_SIGN_IN },
  { key: 'openOnCard', label: OPEN_ON_CARD },
  { key: 'keepAwake', label: KEEP_AWAKE_LABEL, hint: KEEP_AWAKE_HINT },
] as const satisfies ReadonlyArray<{ key: keyof DesktopSettings; label: string; hint?: string }>;

export type PaneSwitch = (typeof PANE_SWITCHES)[number]['key'];

/** Whether the switch can be changed now: "Show the window at sign-in" only while "Start when I sign in" is on (it changes a start at sign-in, and there is none otherwise). */
export function switchEnabled(key: PaneSwitch, settings: Pick<DesktopSettings, 'startAtSignIn'>): boolean {
  return key !== 'showWindowAtSignIn' || settings.startAtSignIn;
}

/** The switch only the Linux app has: AIM's entry in the applications menu. It is not in the tray, so it is not one of `PANE_SWITCHES`. */
export const MENU_ENTRY_LABEL = 'Show AIM in the applications menu';

/** What the pane says under the menu switch while it is greyed, by who has the entry. */
export const MENU_ENTRY_ELSEWHERE = "Another program manages AIM's menu entry.";
export const MENU_ENTRY_UNAVAILABLE = 'Only the AppImage adds itself to the menu.';

/** The line the pane shows on Linux when Chromium's sandbox is off, the link beside it, and where the link goes (the one-time fix, in the deployment notes). */
export const SANDBOX_OFF_TEXT = "Chromium's sandbox is off: this system does not let AIM use it.";
export const SANDBOX_LINK_TEXT = 'How to turn it on';
export const SANDBOX_LINK_URL = 'https://github.com/hotdog-studio/aim/blob/main/docs/deploy.md#chromiums-sandbox-on-linux';

/**
 * The menu switch for `platform` and for who has the entry: whether the pane has it at all (only on Linux), whether it can be changed (only when AIM has the entry itself),
 * and the words under it when it cannot.
 */
export function menuEntrySwitch(platform: DesktopPlatform, kind: MenuEntryKind): { shown: boolean; enabled: boolean; note: string | undefined } {
  if (platform !== 'linux') return { shown: false, enabled: false, note: undefined };
  const notes: Record<MenuEntryKind, string | undefined> = { own: undefined, elsewhere: MENU_ENTRY_ELSEWHERE, unavailable: MENU_ENTRY_UNAVAILABLE };
  return { shown: true, enabled: kind === 'own', note: notes[kind] };
}

/** The part of the pane about updates: its heading, the switch that lets AIM install an update by itself (the shell's `autoUpdate`; not one of the tray's three, so not in `PANE_SWITCHES`), and the tray's "Check for updates". */
export const UPDATES_HEADING = 'Updates';
export const AUTO_UPDATE_LABEL = 'Install updates automatically';
export const CHECK_FOR_UPDATES = 'Check for updates';

/** Whether a check would start now: idle, an update on offer, or a check that failed. The tray's "Check for updates" is greyed by the same rule (`canCheckForUpdates` in the shell's `tray.ts`). */
export function canCheck(state: UpdateState): boolean {
  return state.kind === 'idle' || state.kind === 'available' || state.kind === 'failed';
}

/** The button for the one thing the person can do about an update, in the words of the tray's update item; none when there is nothing to do. */
export function updateActionText(state: UpdateState): string | undefined {
  if (state.kind === 'ready') return `Restart to update to AIM ${state.version}`;
  if (state.kind !== 'available') return undefined;
  return state.canInstall ? `Update to AIM ${state.version}` : `Get AIM ${state.version}`;
}

/** Whether the pane shows the switch for automatic updates: not for the zip, which only looks for an update and points to the release page. */
export const hasAutoUpdateSwitch = (installKind: InstallKind): boolean => installKind !== 'zip';

/** What the pane says when an update is on offer but this AppImage cannot replace itself: its folder or the file may be read-only, or the file may have been moved or renamed while AIM runs. */
export const APPIMAGE_CANNOT_REPLACE = 'AIM cannot replace its own file here.';

/** The line for a check that found nothing newer, with the time it was made in `tz`; none when there is no time, or it is not one a date can hold. */
function lastChecked(time: number | undefined, tz: string): string | undefined {
  if (time === undefined) return undefined;
  const at = new Date(time);
  return Number.isNaN(at.getTime()) ? undefined : `AIM is up to date. Last checked ${formatTimestamp(at.toISOString(), tz)}.`;
}

/** The start of the line for a failure, by what failed. */
const FAILED_LINES: Record<FailedWhat, string> = {
  check: 'AIM could not check for updates',
  download: 'AIM could not download the update',
  update: 'AIM could not update',
};

/** The whole percent of a download that is running, for a progress bar; none in any other state. */
export const downloadPercent = (state: UpdateState): number | undefined => (state.kind === 'downloading' ? state.percent : undefined);

/**
 * The line that says where the updater is, or none when there is nothing to say (no check yet, or no updater). `tz` is the zone the time of the last check is shown in
 * (`formatTimestamp`).
 */
export function updateLine(state: UpdateState, tz: string): string | undefined {
  switch (state.kind) {
    case 'idle':
      return lastChecked(state.lastCheck, tz);
    case 'checking':
      return 'Checking for updates…';
    case 'available':
      return `AIM ${state.version} is out.`;
    case 'downloading':
      // Whole tens only: the line is a live region, and a reader would speak each percent. The exact percent is in the bar (`downloadPercent`).
      return `Downloading AIM ${state.version}: ${Math.floor(state.percent / 10) * 10}%`;
    case 'preparing':
      return `Getting AIM ${state.version} ready…`;
    case 'ready':
      return `AIM ${state.version} is ready.`;
    case 'failed':
      return `${FAILED_LINES[state.what]}: ${state.message}`;
    case 'off':
      return undefined;
  }
}

/** The second line under an offered update: only an AppImage that cannot replace itself has one. Its way out is the "Get AIM" button beside it. */
export function updateNote(state: UpdateState, installKind: InstallKind): string | undefined {
  return state.kind === 'available' && !state.canInstall && installKind === 'appimage' ? APPIMAGE_CANNOT_REPLACE : undefined;
}
