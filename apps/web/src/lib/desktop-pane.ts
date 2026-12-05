// The words and the small rules of the Settings pane "Desktop app" (D153), apart from the component so a unit test can reach them. The pane mirrors the tray menu's settings, so its
// words are the tray's, character for character (`apps/desktop/src/texts.ts`): `web-mirror.test.ts` in the desktop package compares each one, because the web cannot import them.
import type { DesktopSettings } from './desktop.ts';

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

/** The switches of the pane that are settings of the shell, in the tray's order: the key each stores and the words beside it. */
export const PANE_SWITCHES = [
  { key: 'startAtSignIn', label: START_AT_SIGN_IN },
  { key: 'showWindowAtSignIn', label: SHOW_WINDOW_AT_SIGN_IN },
  { key: 'openOnCard', label: OPEN_ON_CARD },
] as const satisfies ReadonlyArray<{ key: keyof DesktopSettings; label: string }>;

export type PaneSwitch = (typeof PANE_SWITCHES)[number]['key'];

/** Whether the switch can be changed now: "Show the window at sign-in" only while "Start when I sign in" is on (it changes a start at sign-in, and there is none otherwise). */
export function switchEnabled(key: PaneSwitch, settings: Pick<DesktopSettings, 'startAtSignIn'>): boolean {
  return key !== 'showWindowAtSignIn' || settings.startAtSignIn;
}
