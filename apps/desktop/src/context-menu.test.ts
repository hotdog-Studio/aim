import { describe, expect, it, vi } from 'vitest';
import { attachContextMenu, contextMenuTemplate } from './context-menu.ts';
import type { ContextParams, MenuActions, MenuItem, PopupContext } from './context-menu.ts';
import { MENU_BACK, MENU_COPY, MENU_COPY_LINK, MENU_CUT, MENU_FORWARD, MENU_OPEN_IN_BROWSER, MENU_PASTE, MENU_RELOAD, MENU_SELECT_ALL, MENU_UNDO } from './texts.ts';

const ORIGIN = 'http://127.0.0.1:8000';
const SHELL_PAGE = 'file:///C:/app/static/starting.html?heading=Starting';

const ALL_FLAGS = { canUndo: true, canCut: true, canCopy: true, canPaste: true, canSelectAll: true };
const NO_FLAGS = { canUndo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: false };

/** What Electron 45's `context-menu` event says on plain page text: nothing under the pointer. */
const onPage = (over: Partial<ContextParams> = {}): ContextParams => ({ linkURL: '', selectionText: '', isEditable: false, formControlType: 'none', editFlags: NO_FLAGS, ...over });
const inField = (over: Partial<ContextParams> = {}): ContextParams => onPage({ isEditable: true, formControlType: 'input-text', editFlags: ALL_FLAGS, ...over });

function fakeActions() {
  const calls: string[] = [];
  const actions: MenuActions = {
    undo: () => calls.push('undo'),
    cut: () => calls.push('cut'),
    copy: () => calls.push('copy'),
    paste: () => calls.push('paste'),
    selectAll: () => calls.push('selectAll'),
    copyLink: (url) => calls.push(`copyLink ${url}`),
    openLink: (href) => calls.push(`openLink ${href}`),
    back: () => calls.push('back'),
    forward: () => calls.push('forward'),
    reload: () => calls.push('reload'),
  };
  return { actions, calls };
}

function build(params: ContextParams, over: { origin?: string; back?: string; forward?: string } = {}) {
  const fake = fakeActions();
  const origin = 'origin' in over ? over.origin : ORIGIN;
  const items = contextMenuTemplate({ params, origin, back: over.back, forward: over.forward, actions: fake.actions });
  return { ...fake, items };
}

/** The labels of the items, with the lines between groups written `-`. */
const shape = (items: MenuItem[]): string[] => items.map((item) => (item.type === 'separator' ? '-' : (item.label ?? '?')));
const labels = (items: MenuItem[]): string[] => items.filter((item) => item.type !== 'separator').map((item) => item.label ?? '?');
const item = (items: MenuItem[], label: string): MenuItem => {
  const found = items.find((one) => one.label === label);
  if (found === undefined) throw new Error(`no item ${label} in ${shape(items).join(', ')}`);
  return found;
};

describe('the menu in a field', () => {
  it('offers Undo, Cut, Copy, Paste and Select all, and each does its edit command', () => {
    const m = build(inField());
    expect(labels(m.items)).toEqual([MENU_UNDO, MENU_CUT, MENU_COPY, MENU_PASTE, MENU_SELECT_ALL]);
    for (const [label, call] of [[MENU_UNDO, 'undo'], [MENU_CUT, 'cut'], [MENU_COPY, 'copy'], [MENU_PASTE, 'paste'], [MENU_SELECT_ALL, 'selectAll']] as const) {
      item(m.items, label).click?.();
      expect(m.calls.at(-1)).toBe(call);
    }
  });

  it('greys out each one that editFlags says cannot be used', () => {
    const m = build(inField({ editFlags: { canUndo: false, canCut: true, canCopy: false, canPaste: true, canSelectAll: false } }));
    const enabled = Object.fromEntries(m.items.filter((one) => one.type !== 'separator').map((one) => [one.label, one.enabled]));
    expect(enabled).toEqual({ [MENU_UNDO]: false, [MENU_CUT]: true, [MENU_COPY]: false, [MENU_PASTE]: true, [MENU_SELECT_ALL]: false });
  });

  it('never makes Cut or Copy usable in a password field, whatever the flags say', () => {
    const m = build(inField({ formControlType: 'input-password' }));
    expect(item(m.items, MENU_CUT).enabled).toBe(false);
    expect(item(m.items, MENU_COPY).enabled).toBe(false);
    expect(item(m.items, MENU_PASTE).enabled).toBe(true);
    expect(item(m.items, MENU_UNDO).enabled).toBe(true);
    expect(item(m.items, MENU_SELECT_ALL).enabled).toBe(true);
  });

  it('has no Back, Forward or Reload in it', () => {
    expect(labels(build(inField(), { back: `${ORIGIN}/a`, forward: `${ORIGIN}/b` }).items)).not.toContain(MENU_RELOAD);
  });
});

describe('the menu on selected text', () => {
  it('is Copy, and Copy copies', () => {
    const m = build(onPage({ selectionText: 'IMG_0042.CR3', editFlags: { ...NO_FLAGS, canCopy: true } }));
    expect(shape(m.items)).toEqual([MENU_COPY]);
    expect(item(m.items, MENU_COPY).enabled).not.toBe(false);
    item(m.items, MENU_COPY).click?.();
    expect(m.calls).toEqual(['copy']);
  });
});

describe('the menu on a link', () => {
  it('offers Copy link and Open in browser for an address that goes out of the app, and each acts on that address', () => {
    const m = build(onPage({ linkURL: 'https://example.com/docs?a=1' }));
    expect(shape(m.items)).toEqual([MENU_COPY_LINK, MENU_OPEN_IN_BROWSER]);
    item(m.items, MENU_COPY_LINK).click?.();
    item(m.items, MENU_OPEN_IN_BROWSER).click?.();
    expect(m.calls).toEqual(['copyLink https://example.com/docs?a=1', 'openLink https://example.com/docs?a=1']);
  });

  it('writes Copy link as the normalised address, the one Open in browser uses', () => {
    const m = build(onPage({ linkURL: 'HTTPS://Example.COM:443/a b' }));
    item(m.items, MENU_COPY_LINK).click?.();
    item(m.items, MENU_OPEN_IN_BROWSER).click?.();
    expect(m.calls).toEqual(['copyLink https://example.com/a%20b', 'openLink https://example.com/a%20b']);
  });

  it('offers only Copy link for an address inside the app', () => {
    expect(shape(build(onPage({ linkURL: `${ORIGIN}/jobs/4` })).items)).toEqual([MENU_COPY_LINK]);
  });

  it('offers Copy link but not Open in browser for an address with a password (the window opens none)', () => {
    expect(shape(build(onPage({ linkURL: 'https://user:pass@example.com/' })).items)).toEqual([MENU_COPY_LINK]);
  });

  it.each([['a file', 'file:///C:/Windows/System32/calc.exe'], ['javascript', 'javascript:alert(1)'], ['data', 'data:text/html,<b>x</b>'], ['a mail address', 'mailto:a@b.c'], ['a custom scheme', 'aim-helper://run'], ['an address that is not one', 'not a url']])(
    'offers nothing for %s, so no menu at all',
    (_name, linkURL) => {
      const m = build(onPage({ linkURL }), { back: `${ORIGIN}/a` });
      expect(m.items).toEqual([]);
    },
  );

  it('gives a link with selected text both groups, the link\'s first, with a line between', () => {
    const m = build(onPage({ linkURL: 'https://example.com/', selectionText: 'docs', editFlags: { ...NO_FLAGS, canCopy: true } }));
    expect(shape(m.items)).toEqual([MENU_COPY_LINK, MENU_OPEN_IN_BROWSER, '-', MENU_COPY]);
  });

  it('gives a link inside the app with selected text Copy link, a line and Copy', () => {
    const m = build(onPage({ linkURL: `${ORIGIN}/x`, selectionText: 'x', editFlags: { ...NO_FLAGS, canCopy: true } }));
    expect(shape(m.items)).toEqual([MENU_COPY_LINK, '-', MENU_COPY]);
  });
});

describe('the menu on the page', () => {
  it('is Back, Forward and Reload, and Reload reloads', () => {
    const m = build(onPage(), { back: `${ORIGIN}/jobs`, forward: `${ORIGIN}/settings` });
    expect(shape(m.items)).toEqual([MENU_BACK, MENU_FORWARD, '-', MENU_RELOAD]);
    item(m.items, MENU_BACK).click?.();
    item(m.items, MENU_FORWARD).click?.();
    item(m.items, MENU_RELOAD).click?.();
    expect(m.calls).toEqual(['back', 'forward', 'reload']);
  });

  it('greys out Back and Forward when there is nowhere to go, and leaves Reload usable', () => {
    const m = build(onPage());
    expect(item(m.items, MENU_BACK).enabled).toBe(false);
    expect(item(m.items, MENU_FORWARD).enabled).toBe(false);
    expect(item(m.items, MENU_RELOAD).enabled).not.toBe(false);
  });

  it.each([
    ['the shell\'s own page (the Starting page the app was loaded over)', SHELL_PAGE],
    ['a file: address', 'file:///C:/x'],
    ['another site', 'https://example.com/'],
    ['the same host on another port', 'http://127.0.0.1:8001/'],
    ['localhost', 'http://localhost:8000/'],
    ['an address that is not one', 'not a url'],
  ])('greys out Back and Forward when they lead to %s', (_name, target) => {
    const m = build(onPage(), { back: target, forward: target });
    expect(item(m.items, MENU_BACK).enabled).toBe(false);
    expect(item(m.items, MENU_FORWARD).enabled).toBe(false);
  });

  it('enables Back and Forward when each leads to a page of the app\'s own origin', () => {
    const m = build(onPage(), { back: `${ORIGIN}/a`, forward: `${ORIGIN}/b` });
    expect(item(m.items, MENU_BACK).enabled).not.toBe(false);
    expect(item(m.items, MENU_FORWARD).enabled).not.toBe(false);
  });
});

describe('the menu on the shell\'s own pages (no origin: Starting, Stopping, failed, or the web no longer trusted)', () => {
  it('has no Back, Forward or Reload, so an empty menu is not made', () => {
    expect(build(onPage(), { origin: undefined, back: `${ORIGIN}/a`, forward: `${ORIGIN}/b` }).items).toEqual([]);
  });

  it('still copies selected text (the log on the failed page)', () => {
    const m = build(onPage({ selectionText: 'a log line', editFlags: { ...NO_FLAGS, canCopy: true } }), { origin: undefined });
    expect(shape(m.items)).toEqual([MENU_COPY]);
  });

  it('offers no link, no field menu and no navigation, whatever the renderer says is under the pointer', () => {
    expect(build(onPage({ linkURL: 'https://example.com/' }), { origin: undefined }).items).toEqual([]);
    expect(build(inField(), { origin: undefined }).items).toEqual([]);
  });
});

describe('what is never in the menu', () => {
  const ALLOWED = new Set([MENU_UNDO, MENU_CUT, MENU_COPY, MENU_PASTE, MENU_SELECT_ALL, MENU_COPY_LINK, MENU_OPEN_IN_BROWSER, MENU_BACK, MENU_FORWARD, MENU_RELOAD]);

  it('holds only the ten labels, whatever is under the pointer (images, media, misspelled words, frames)', () => {
    const seen = new Set<string>();
    const extras: Array<Partial<ContextParams>> = [
      {},
      { selectionText: 'x' },
      { linkURL: 'https://example.com/' },
      { linkURL: `${ORIGIN}/a`, selectionText: 'x' },
      { isEditable: true, formControlType: 'text-area', editFlags: ALL_FLAGS },
      { isEditable: true, formControlType: 'input-password', editFlags: ALL_FLAGS },
      { mediaType: 'image', srcURL: 'https://example.com/a.png', misspelledWord: 'teh', dictionarySuggestions: ['the'], frameURL: 'https://example.com/frame', titleText: 't', altText: 'a' } as Partial<ContextParams>,
    ];
    for (const extra of extras) for (const origin of [ORIGIN, undefined]) for (const label of labels(build(onPage(extra), { origin, back: `${ORIGIN}/a`, forward: `${ORIGIN}/b` }).items)) seen.add(label);
    expect([...seen].filter((label) => !ALLOWED.has(label))).toEqual([]);
    expect(seen.size).toBeGreaterThan(5);
  });
});

/** A window's page as the menu sees it: its address, its history (the entries and where it stands), and every call the menu may make on it. */
function fakeContents(history: string[], at: number, url = history[at] ?? '') {
  const state = { history: [...history], at, url, calls: [] as string[] };
  let listener: ((event: unknown, params: ContextParams) => void) | undefined;
  const contents = {
    on: (_event: 'context-menu', handler: (event: unknown, params: ContextParams) => void) => {
      listener = handler;
    },
    getURL: () => state.url,
    reload: () => state.calls.push('reload'),
    undo: () => state.calls.push('undo'),
    cut: () => state.calls.push('cut'),
    copy: () => state.calls.push('copy'),
    paste: () => state.calls.push('paste'),
    selectAll: () => state.calls.push('selectAll'),
    navigationHistory: {
      getActiveIndex: () => state.at,
      length: () => state.history.length,
      getEntryAtIndex: (index: number) => {
        const found = state.history[index];
        if (found === undefined) throw new Error('no such entry');
        return { url: found };
      },
      goBack: () => state.calls.push('goBack'),
      goForward: () => state.calls.push('goForward'),
    },
  };
  return { contents, state, fire: (params: ContextParams) => listener?.({}, params) };
}

function attached(fake: ReturnType<typeof fakeContents>, over: { origin?: string; distrusted?: () => boolean } = {}) {
  const shown: MenuItem[][] = [];
  const open = vi.fn<(href: string) => void>();
  const writeText = vi.fn<(text: string) => void>();
  const log = vi.fn<(error: unknown) => void>();
  const popup = vi.fn<(items: MenuItem[], context: PopupContext) => void>((items) => {
    shown.push(items);
  });
  attachContextMenu({ contents: fake.contents, origin: () => ('origin' in over ? over.origin : ORIGIN), distrusted: over.distrusted ?? (() => false), open, writeText, popup, log });
  return { shown, open, writeText, log, popup, last: () => shown.at(-1) ?? [] };
}

describe('attachContextMenu: the event of the window\'s page', () => {
  it('pops up the menu for a right-click on the page, built from what the page\'s history says', () => {
    const fake = fakeContents([SHELL_PAGE, `${ORIGIN}/jobs`, `${ORIGIN}/settings`], 2);
    const m = attached(fake);
    fake.fire(onPage());
    expect(shape(m.last())).toEqual([MENU_BACK, MENU_FORWARD, '-', MENU_RELOAD]);
    expect(item(m.last(), MENU_BACK).enabled).not.toBe(false);
    expect(item(m.last(), MENU_FORWARD).enabled).toBe(false);
  });

  it('offers no Back to the Starting page: after a start the history is [the shell page, the app] and Back is greyed', () => {
    const fake = fakeContents([SHELL_PAGE, `${ORIGIN}/`], 1);
    const m = attached(fake);
    fake.fire(onPage());
    expect(item(m.last(), MENU_BACK).enabled).toBe(false);
    item(m.last(), MENU_BACK).click?.();
    expect(fake.state.calls).toEqual([]);
  });

  it('shows no menu when it would be empty', () => {
    const fake = fakeContents([`${ORIGIN}/`], 0);
    const m = attached(fake);
    fake.fire(onPage({ linkURL: 'javascript:alert(1)' }));
    expect(m.popup).not.toHaveBeenCalled();
  });

  it('treats a page that is not the app\'s origin as a shell page, even when the shell was secured for the app', () => {
    const fake = fakeContents([SHELL_PAGE], 0);
    const m = attached(fake);
    fake.fire(onPage());
    expect(m.popup).not.toHaveBeenCalled();
    fake.fire(onPage({ selectionText: 'log', editFlags: { ...NO_FLAGS, canCopy: true } }));
    expect(shape(m.last())).toEqual([MENU_COPY]);
  });

  it('treats a window that was never secured for an origin as showing a shell page', () => {
    const fake = fakeContents([SHELL_PAGE], 0);
    const m = attached(fake, { origin: undefined });
    fake.fire(onPage());
    expect(m.popup).not.toHaveBeenCalled();
  });

  it('treats the app\'s address as a shell page once the web is no longer trusted: no Reload, no Back', () => {
    const fake = fakeContents([`${ORIGIN}/a`, `${ORIGIN}/b`], 1);
    const m = attached(fake, { distrusted: () => true });
    fake.fire(onPage());
    expect(m.popup).not.toHaveBeenCalled();
  });

  it('survives a history that cannot be read: Back and Forward are greyed', () => {
    const fake = fakeContents([`${ORIGIN}/a`], 0);
    fake.contents.navigationHistory.getActiveIndex = () => {
      throw new Error('gone');
    };
    const m = attached(fake);
    fake.fire(onPage());
    expect(item(m.last(), MENU_BACK).enabled).toBe(false);
    expect(item(m.last(), MENU_FORWARD).enabled).toBe(false);
  });

  it('routes the field items to the page\'s own edit commands, not through the page\'s clipboard permission', () => {
    const fake = fakeContents([`${ORIGIN}/`], 0);
    const m = attached(fake);
    fake.fire(inField());
    for (const label of [MENU_UNDO, MENU_CUT, MENU_COPY, MENU_PASTE, MENU_SELECT_ALL]) item(m.last(), label).click?.();
    expect(fake.state.calls).toEqual(['undo', 'cut', 'copy', 'paste', 'selectAll']);
  });

  it('writes a link as plain text, and never an address the window would not open or copy', () => {
    const fake = fakeContents([`${ORIGIN}/`], 0);
    const m = attached(fake);
    fake.fire(onPage({ linkURL: 'https://example.com/a%20b?x=1' }));
    item(m.last(), MENU_COPY_LINK).click?.();
    expect(m.writeText).toHaveBeenCalledWith('https://example.com/a%20b?x=1');
    m.popup.mockClear();
    for (const bad of ['file:///C:/x', 'javascript:alert(1)', 'data:text/plain,x']) fake.fire(onPage({ linkURL: bad }));
    expect(m.popup).not.toHaveBeenCalled();
    expect(m.writeText).toHaveBeenCalledTimes(1);
  });

  it('opens a link in the browser through the budgeted opener it was given, and only an address that goes out of the app', () => {
    const fake = fakeContents([`${ORIGIN}/`], 0);
    const m = attached(fake);
    fake.fire(onPage({ linkURL: 'https://example.com/docs' }));
    item(m.last(), MENU_OPEN_IN_BROWSER).click?.();
    expect(m.open).toHaveBeenCalledWith('https://example.com/docs');
    fake.fire(onPage({ linkURL: `${ORIGIN}/jobs` }));
    expect(labels(m.last())).not.toContain(MENU_OPEN_IN_BROWSER);
    expect(m.open).toHaveBeenCalledTimes(1);
  });

  it('reports a failure of the popup and throws nothing into the event loop', () => {
    const fake = fakeContents([`${ORIGIN}/`], 0);
    const m = attached(fake);
    m.popup.mockImplementation(() => {
      throw new Error('no menu');
    });
    expect(() => fake.fire(onPage())).not.toThrow();
    expect(m.log).toHaveBeenCalledTimes(1);
  });

  it('reports a click that fails and throws nothing', () => {
    const fake = fakeContents([`${ORIGIN}/`], 0);
    fake.contents.paste = () => {
      throw new Error('no paste');
    };
    const m = attached(fake);
    fake.fire(inField());
    expect(() => item(m.last(), MENU_PASTE).click?.()).not.toThrow();
    expect(m.log).toHaveBeenCalledTimes(1);
  });
});

describe('attachContextMenu: a click is judged again when it is made', () => {
  it('goes Back to a page of the app\'s origin', () => {
    const fake = fakeContents([`${ORIGIN}/a`, `${ORIGIN}/b`], 1);
    const m = attached(fake);
    fake.fire(onPage());
    item(m.last(), MENU_BACK).click?.();
    expect(fake.state.calls).toEqual(['goBack']);
  });

  it('goes Forward to a page of the app\'s origin', () => {
    const fake = fakeContents([`${ORIGIN}/a`, `${ORIGIN}/b`], 0);
    const m = attached(fake);
    fake.fire(onPage());
    item(m.last(), MENU_FORWARD).click?.();
    expect(fake.state.calls).toEqual(['goForward']);
  });

  it('does not go Back when the history moved to a shell page while the menu was open', () => {
    const fake = fakeContents([`${ORIGIN}/a`, `${ORIGIN}/b`], 1);
    const m = attached(fake);
    fake.fire(onPage());
    fake.state.history[0] = SHELL_PAGE;
    item(m.last(), MENU_BACK).click?.();
    expect(fake.state.calls).toEqual([]);
  });

  it('does not go Forward when the history moved to another site while the menu was open', () => {
    const fake = fakeContents([`${ORIGIN}/a`, `${ORIGIN}/b`], 0);
    const m = attached(fake);
    fake.fire(onPage());
    fake.state.history[1] = 'https://example.com/';
    item(m.last(), MENU_FORWARD).click?.();
    expect(fake.state.calls).toEqual([]);
  });

  it('reloads the page itself', () => {
    const fake = fakeContents([`${ORIGIN}/a`], 0);
    const m = attached(fake);
    fake.fire(onPage());
    item(m.last(), MENU_RELOAD).click?.();
    expect(fake.state.calls).toEqual(['reload']);
  });

  it('does not reload, or go Back, once the web is no longer trusted (the stop began while the menu was open)', () => {
    const fake = fakeContents([`${ORIGIN}/a`, `${ORIGIN}/b`], 1);
    let distrusted = false;
    const m = attached(fake, { distrusted: () => distrusted });
    fake.fire(onPage());
    distrusted = true;
    item(m.last(), MENU_RELOAD).click?.();
    item(m.last(), MENU_BACK).click?.();
    expect(fake.state.calls).toEqual([]);
  });

  it('does not reload when the window already shows a shell page (the Stopping page replaced the app while the menu was open)', () => {
    const fake = fakeContents([`${ORIGIN}/a`], 0);
    const m = attached(fake);
    fake.fire(onPage());
    fake.state.url = SHELL_PAGE;
    item(m.last(), MENU_RELOAD).click?.();
    expect(fake.state.calls).toEqual([]);
  });
});

describe('attachContextMenu: what the popup is handed (Electron 45 PopupOptions)', () => {
  it('hands on the frame and the source of the menu (a mouse click or the menu key) that the event named', () => {
    const fake = fakeContents([`${ORIGIN}/`], 0);
    const m = attached(fake);
    const frame = { routingId: 3 } as unknown as NonNullable<ContextParams['frame']>;
    fake.fire(onPage({ frame, menuSourceType: 'keyboard' }));
    expect(m.popup.mock.calls[0]?.[1]).toEqual({ frame, sourceType: 'keyboard' });
  });

  it('leaves the frame out when the event has none (it may be null after a navigation), and computes no position', () => {
    const fake = fakeContents([`${ORIGIN}/`], 0);
    const m = attached(fake);
    fake.fire(onPage({ frame: null, menuSourceType: 'mouse' }));
    const options = m.popup.mock.calls[0]?.[1] ?? {};
    expect(options).toEqual({ sourceType: 'mouse' });
    expect(Object.keys(options)).not.toContain('x');
    expect(Object.keys(options)).not.toContain('y');
  });
});

describe('attachContextMenu: Copy link and Open in browser are judged again at the click', () => {
  it('Copy link writes nothing once the web is no longer trusted', () => {
    const fake = fakeContents([`${ORIGIN}/a`], 0);
    let distrusted = false;
    const m = attached(fake, { distrusted: () => distrusted });
    fake.fire(onPage({ linkURL: 'https://example.com/x' }));
    distrusted = true;
    item(m.last(), MENU_COPY_LINK).click?.();
    expect(m.writeText).not.toHaveBeenCalled();
  });

  it('Open in browser opens nothing once the web is no longer trusted', () => {
    const fake = fakeContents([`${ORIGIN}/a`], 0);
    let distrusted = false;
    const m = attached(fake, { distrusted: () => distrusted });
    fake.fire(onPage({ linkURL: 'https://example.com/x' }));
    distrusted = true;
    item(m.last(), MENU_OPEN_IN_BROWSER).click?.();
    expect(m.open).not.toHaveBeenCalled();
  });

  it('neither acts when the window shows one of the shell\'s own pages by then', () => {
    const fake = fakeContents([`${ORIGIN}/a`], 0);
    const m = attached(fake);
    fake.fire(onPage({ linkURL: 'https://example.com/x' }));
    fake.state.url = SHELL_PAGE;
    item(m.last(), MENU_COPY_LINK).click?.();
    item(m.last(), MENU_OPEN_IN_BROWSER).click?.();
    expect(m.writeText).not.toHaveBeenCalled();
    expect(m.open).not.toHaveBeenCalled();
  });
});
