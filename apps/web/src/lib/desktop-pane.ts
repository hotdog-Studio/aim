// The words and the small rules of the Settings pane "Desktop app", apart from the component so a unit test can reach them. The pane mirrors the tray menu's settings, so its
// words are the tray's, character for character (`apps/desktop/src/texts.ts`): `web-mirror.test.ts` in the desktop package compares each one, because the web cannot import them.
import type { DesktopPlatform, DesktopSettings, MenuEntryKind } from './desktop.ts';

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
