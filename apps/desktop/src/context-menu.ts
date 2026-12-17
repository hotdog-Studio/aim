// The window's right-click menu (D159). Electron shows none unless the app makes one, and the window has no application menu. Plain logic like `tray.ts`: what is under the pointer
// comes in (the `context-menu` event's parameters), a template goes out, and Electron's contents, menu and clipboard come in as parameters, so nothing here loads Electron.
//
// What the menu is, by what is under the pointer, on a page of the app's own origin:
//   - in a field: Undo, Cut, Copy, Paste, Select all, each greyed when `editFlags` says it cannot be used (Cut and Copy never usable in a password field);
//   - on selected text: Copy;
//   - on a link: Copy link, and Open in browser when the address goes out of the app (http or https, by the window's own check, `classifyLink`);
//   - on the page: Back, Forward (greyed when they lead nowhere, or anywhere but a page of the app's origin) and Reload.
// A link with selected text gets both groups (the link's first), a line between them; a menu that would be empty is not shown. On the shell's own pages (Starting, Stopping, failed),
// and on the app's own address once the web is no longer trusted, there is no navigation and no link or field menu: selected text can still be copied.
// There is never a developer tools, new window, Save as, search, share or spelling item: the template is built from the ten labels of `texts.ts` and nothing the page says.
import type { ContextMenuParams } from 'electron';
import { classifyLink, originOf } from './external-link.ts';
import { MENU_BACK, MENU_COPY, MENU_COPY_LINK, MENU_CUT, MENU_FORWARD, MENU_OPEN_IN_BROWSER, MENU_PASTE, MENU_RELOAD, MENU_SELECT_ALL, MENU_UNDO } from './texts.ts';

/**
 * What the menu reads of Electron 45's `context-menu` event parameters (`Electron.ContextMenuParams`): `linkURL` (the link that encloses the node, empty when none), `selectionText`,
 * `isEditable`, `formControlType` (`input-password` is a password field) and `editFlags` (`canUndo`, `canCut`, `canCopy`, `canPaste`, `canSelectAll`). Nothing else is read: the
 * renderer sends these, so they decide only which of the ten items are offered, never what an item does (an address is judged again here).
 */
export interface ContextParams {
  linkURL: string;
  selectionText: string;
  isEditable: boolean;
  formControlType: string;
  editFlags: { canUndo: boolean; canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean };
  /** The frame the menu was invoked from (null after it navigated or was destroyed) and what raised the menu (`mouse`, `keyboard`, ...): handed on to the native popup, never judged. */
  frame?: ContextMenuParams['frame'];
  menuSourceType?: ContextMenuParams['menuSourceType'];
}

/** What the native popup is told of the right-click (Electron 45's `PopupOptions`: `frame` and `sourceType`; no position is computed, the menu opens where the system puts it). */
export interface PopupContext {
  frame?: NonNullable<ContextMenuParams['frame']>;
  sourceType?: ContextMenuParams['menuSourceType'];
}

/** An item of the menu, in the shape Electron's `Menu.buildFromTemplate` takes (the part the menu uses). */
export interface MenuItem {
  label?: string;
  type?: 'separator';
  enabled?: boolean;
  click?: () => void;
}

/** What the items do. */
export interface MenuActions {
  undo: () => void;
  cut: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  /** Writes `url` to the clipboard as plain text. */
  copyLink: (url: string) => void;
  /** Opens `href` in the system's browser (an address the window may open). */
  openLink: (href: string) => void;
  back: () => void;
  forward: () => void;
  reload: () => void;
}

/** What `contextMenuTemplate` needs to know of the moment of the right-click. */
export interface MenuSituation {
  params: ContextParams;
  /** The app's origin when the page under the pointer is the app's own and the web is trusted; undefined on the shell's own pages, in a window not secured yet, or after the distrust. */
  origin: string | undefined;
  /** The address Back and Forward lead to, undefined when there is nowhere to go. */
  back: string | undefined;
  forward: string | undefined;
  actions: MenuActions;
}

const SEPARATOR: MenuItem = { type: 'separator' };

/** A usable item when `enabled`, a greyed one otherwise. */
const item = (label: string, click: () => void, enabled = true): MenuItem => ({ label, click, enabled });

/** Whether `params` is a password field: its Cut and Copy are never usable. */
const inPasswordField = (params: ContextParams): boolean => params.formControlType === 'input-password';

function fieldGroup(params: ContextParams, actions: MenuActions): MenuItem[] {
  const flags = params.editFlags;
  const secret = inPasswordField(params);
  return [
    item(MENU_UNDO, actions.undo, flags.canUndo),
    SEPARATOR,
    item(MENU_CUT, actions.cut, flags.canCut && !secret),
    item(MENU_COPY, actions.copy, flags.canCopy && !secret),
    item(MENU_PASTE, actions.paste, flags.canPaste),
    SEPARATOR,
    item(MENU_SELECT_ALL, actions.selectAll, flags.canSelectAll),
  ];
}

/** Copy link for an http or https address, and Open in browser when the window would open it from a click; none for any other address. */
function linkGroup(linkURL: string, origin: string, actions: MenuActions): MenuItem[] {
  let parsed: URL;
  try {
    parsed = new URL(linkURL);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];
  // The normalised address, the one Open in browser uses.
  const group = [item(MENU_COPY_LINK, () => actions.copyLink(parsed.href))];
  const where = classifyLink(linkURL, origin);
  if (where.kind === 'external') group.push(item(MENU_OPEN_IN_BROWSER, () => actions.openLink(where.href)));
  return group;
}

/** Back and Forward lead to a page of the app's own origin only: not to a page of the shell, not to another site. */
function pageGroup(situation: MenuSituation & { origin: string }): MenuItem[] {
  const own = (address: string | undefined): boolean => address !== undefined && originOf(address) === situation.origin;
  return [item(MENU_BACK, situation.actions.back, own(situation.back)), item(MENU_FORWARD, situation.actions.forward, own(situation.forward)), SEPARATOR, item(MENU_RELOAD, situation.actions.reload)];
}

/** Joins groups with a line between them, leaving out an empty one. */
function joined(groups: MenuItem[][]): MenuItem[] {
  return groups.filter((group) => group.length > 0).flatMap((group, index) => (index === 0 ? group : [SEPARATOR, ...group]));
}

/** The menu for a right-click: an empty template means "show no menu". */
export function contextMenuTemplate(situation: MenuSituation): MenuItem[] {
  const { params, origin, actions } = situation;
  const selected = params.selectionText !== '';
  const copy: MenuItem[] = selected ? [item(MENU_COPY, actions.copy)] : [];
  if (origin === undefined) return copy;
  if (params.isEditable) return fieldGroup(params, actions);
  if (params.linkURL !== '') return joined([linkGroup(params.linkURL, origin, actions), copy]);
  if (selected) return copy;
  return pageGroup({ ...situation, origin });
}

/** The part of Electron's `NavigationHistory` the menu reads and uses. */
export interface HistoryLike {
  getActiveIndex: () => number;
  length: () => number;
  getEntryAtIndex: (index: number) => { url: string };
  goBack: () => void;
  goForward: () => void;
}

/** The part of Electron's `WebContents` the menu uses. */
export interface MenuContents {
  on(event: 'context-menu', listener: (event: unknown, params: ContextParams) => void): unknown;
  /** The address of the page in the window now. */
  getURL: () => string;
  /** The page's own reload. */
  reload: () => void;
  undo: () => void;
  cut: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  navigationHistory: HistoryLike;
}

export interface ContextMenuDeps {
  contents: MenuContents;
  /** The origin the window was secured for, undefined until `secure` was called: a window that trusts nothing yet is showing the shell's own page. */
  origin: () => string | undefined;
  /** The web is no longer trusted (design 6.7). */
  distrusted: () => boolean;
  /** The window's budgeted opener for the system's browser, the same one a clicked link uses. */
  open: (href: string) => void;
  /** Electron's `clipboard.writeText`. */
  writeText: (text: string) => void;
  /** Builds the native menu from the template and shows it at the pointer. */
  popup: (template: MenuItem[], context: PopupContext) => void;
  /** Where a failed popup or click is reported (the main process's log). */
  log: (error: unknown) => void;
}

/** Listens to the page's right-clicks and shows the menu for each. Never throws into Electron's event loop. */
export function attachContextMenu(deps: ContextMenuDeps): void {
  const { contents } = deps;
  /** The origin of the app's page when the window shows it now and still trusts it; else undefined (the shell's own page, or no trust). */
  const appOrigin = (): string | undefined => {
    const origin = deps.origin();
    if (origin === undefined || deps.distrusted()) return undefined;
    return originOf(contents.getURL()) === origin ? origin : undefined;
  };
  /** The address `offset` entries from the page's own in its history, undefined when there is none or the history cannot be read. */
  const neighbour = (offset: -1 | 1): string | undefined => {
    try {
      const history = contents.navigationHistory;
      const index = history.getActiveIndex() + offset;
      return index >= 0 && index < history.length() ? history.getEntryAtIndex(index).url : undefined;
    } catch {
      return undefined;
    }
  };
  /** A click is guarded: a failing action is logged and never thrown into Electron's event loop. */
  const guarded = (action: () => void): (() => void) => () => {
    try {
      action();
    } catch (error) {
      deps.log(error);
    }
  };
  /** Back or Forward, judged again at the click: the history may have moved, or the web been distrusted, while the menu was open. */
  const go = (offset: -1 | 1, step: () => void): void => {
    const origin = appOrigin();
    const target = neighbour(offset);
    if (origin !== undefined && target !== undefined && originOf(target) === origin) step();
  };
  const actions: MenuActions = {
    undo: guarded(() => contents.undo()),
    cut: guarded(() => contents.cut()),
    copy: guarded(() => contents.copy()),
    paste: guarded(() => contents.paste()),
    selectAll: guarded(() => contents.selectAll()),
    // Judged again at the click, as Back, Forward and Reload are: after the distrust, or on one of the shell's own pages, they do nothing.
    copyLink: (url) =>
      guarded(() => {
        if (appOrigin() !== undefined) deps.writeText(url);
      })(),
    openLink: (href) =>
      guarded(() => {
        if (appOrigin() !== undefined) deps.open(href);
      })(),
    back: guarded(() => go(-1, () => contents.navigationHistory.goBack())),
    forward: guarded(() => go(1, () => contents.navigationHistory.goForward())),
    // The page's own reload, never the shell's bounded reload of a lost page (`page-loss.ts`): it uses none of that budget and is not a loss. Not once the web is no longer trusted.
    reload: guarded(() => {
      if (appOrigin() !== undefined) contents.reload();
    }),
  };
  contents.on('context-menu', (_event, params) => {
    try {
      const template = contextMenuTemplate({ params, origin: appOrigin(), back: neighbour(-1), forward: neighbour(1), actions });
      if (template.length > 0) deps.popup(template, { ...(params.frame ? { frame: params.frame } : {}), sourceType: params.menuSourceType });
    } catch (error) {
      deps.log(error);
    }
  });
}
