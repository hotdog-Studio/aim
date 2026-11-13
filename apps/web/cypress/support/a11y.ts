// The accessibility commands (plan Task 64, R204). `checkA11y` runs axe-core's WCAG 2.1 A and AA
// rules through cypress-axe, whose own checkA11y it replaces, and fails with every violation in one
// message, so the junit report shows them; `emulateColorScheme` turns the page light or dark, and
// `emulateReducedMotion` has it prefer less motion, through Chromium's DevTools protocol;
// `tabThrough` walks the page with the Tab key. A rule leaves a check
// only by name, at that one call, with its reason beside it: there is no global exclusion. Specs
// import nothing from here (it registers the commands); looks.ts holds what they share.
import 'cypress-axe';
import type { NodeResult, Result } from 'axe-core';
import { isTransparent } from './transparent.ts';
import { visibleCentre } from './visible-part.ts';

export type ColorScheme = 'light' | 'dark';

/** The keys that activate a control. */
export type ActivationKey = 'Enter' | 'Space';

export interface TabThroughOptions {
  /** The walk must reach this many distinct stops before focus leaves the page or comes back to one. */
  atLeast: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Cypress declares its command types in this namespace
  namespace Cypress {
    interface Chainable {
      /**
       * Emulates `prefers-color-scheme` for the rest of the test (Chromium and Electron only); an
       * afterEach gives the browser its own back.
       */
      emulateColorScheme(scheme: ColorScheme): Chainable<void>;
      /**
       * Emulates `prefers-reduced-motion: reduce` (or, given, `no-preference`) for the rest of the test, as
       * emulateColorScheme does the scheme (Chromium and Electron only).
       */
      emulateReducedMotion(value?: 'reduce' | 'no-preference'): Chainable<void>;
      /**
       * Gives the browser its own `prefers-reduced-motion` back, for a test that emulated it only to
       * read what moves (the afterEach does the same at the end of every test).
       */
      restoreMotion(): Chainable<void>;
      /**
       * Tabs through the page from its top. Every stop must show on screen, have an accessible name
       * and a focus indicator (an outline or box-shadow it does not have unfocused), every control
       * on the page must be among the stops, and no stop may come round again before
       * `options.atLeast` stops. Yields the stops' accessible names in order.
       */
      tabThrough(options: TabThroughOptions): Chainable<string[]>;
      /**
       * Presses Enter or Space on the focused element as a keyboard does (Chromium and Electron
       * only): `cy.press` sends Enter without the `\r` a button or a <summary> acts on.
       */
      pressKey(key: ActivationKey): Chainable<void>;
    }
  }
}

declare module 'cypress-axe' {
  interface Options {
    /** Rules this one check leaves out, each with its reason at the call site; nothing else is read. */
    disabledRules?: string[];
  }
}

/** WCAG 2.1 A and AA; axe's best practices (landmarks, heading order) and AAA rules stay out. */
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
/** A walk gives up after this many stops: every page has far fewer controls. */
const MAX_STOPS = 400;
/** Tabs a control may keep the focus for, between its own parts, before the focus counts as stuck. */
const MAX_INNER_STEPS = 5;
/** Every element that can take the focus by Tab, before the checks that rule some out. */
const TABBABLE = [
  'a[href]',
  'area[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  'iframe',
  '[tabindex]',
  '[contenteditable]',
].join(', ');

/** Where a check ran, for its failure message: the page, the window size, the scheme and the test (the state). */
function where(win: Window): string {
  const scheme = win.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const page = `${win.location.pathname}${win.location.search}`;
  return `on ${page} at ${win.innerWidth}×${win.innerHeight}, ${scheme} ("${Cypress.currentTest.title}")`;
}

/** The first check message a node failed, e.g. the measured contrast ratio. */
function nodeDetail(node: NodeResult): string {
  const message = [...node.any, ...node.all, ...node.none][0]?.message;
  return message ? `: ${message}` : '';
}

/** Every violation, its impact, help page and each element it was found on, as one message. */
function violationReport(violations: Result[], at: string): string {
  const count = violations.length === 1 ? '1 accessibility violation' : `${violations.length} accessibility violations`;
  const lines = violations.flatMap((v, i) => [
    `${i + 1}. ${v.id} (${v.impact ?? 'no impact'}): ${v.help} · ${v.helpUrl}`,
    ...v.nodes.map((node) => `   - ${node.target.join(' ')}${nodeDetail(node)}`),
  ]);
  return [`${count} (WCAG 2.1 A/AA) ${at}:`, ...lines].join('\n');
}

/** axe in the page under test: a new page (a visit, a reload) needs it again; a client-side navigation keeps it. */
function injectOnce(): void {
  cy.window({ log: false }).then((win) => {
    if (!('axe' in win)) cy.injectAxe();
  });
}

/**
 * Waits, as long as a command may, until the page has a title. The e2e lane once failed `document-title` on
 * /notifications?show=all, a page that has one, in the screenshot with its content showing after a client-side navigation: the
 * check ran while the document had no `<title>`. Not reproduced since; the likely gap is Next's head, which a navigation within
 * a page re-keys (`Head` in next/dist/client/components/app-router.js) and renders again a pass after the page's content. A
 * page that never gets a title still fails, here, saying so.
 */
function awaitTitle(): void {
  cy.document({ log: false }).should((doc) => {
    expect(doc.title, 'the page has a <title> (WCAG 2.4.2, axe document-title)').not.to.equal('');
  });
}

Cypress.Commands.overwrite('checkA11y', (axeCheck, context, options) => {
  const rules = Object.fromEntries((options?.disabledRules ?? []).map((id) => [id, { enabled: false }]));
  let found: Result[] = [];
  injectOnce();
  awaitTitle(); // last before axe, so nothing sits between the title wait and the run
  // cypress-axe runs axe and logs each violation; its own failure would say only how many.
  axeCheck(
    context,
    { runOnly: { type: 'tag', values: WCAG_TAGS }, rules },
    (violations) => {
      found = violations;
    },
    true,
  );
  cy.window({ log: false }).then((win) => {
    if (found.length > 0) throw new Error(violationReport(found, where(win)));
  });
});

/** The media features this test emulates: the DevTools call sets all of them at once. */
const emulated = new Map<string, string>();

function sendEmulatedMedia(): Promise<unknown> {
  const features = [...emulated].map(([name, value]) => ({ name, value }));
  const command = { command: 'Emulation.setEmulatedMedia', params: { features } };
  return Cypress.automation('remote:debugger:protocol', command);
}

/** Emulates one media feature, with the others this test set, and waits until the page matches it. */
function emulateFeature(name: string, value: string): void {
  cy.then(() => {
    emulated.set(name, value);
    return sendEmulatedMedia();
  });
  cy.window({ log: false }).should((win) => {
    const query = `(${name}: ${value})`;
    expect(win.matchMedia(query).matches, query).to.equal(true);
  });
}

Cypress.Commands.add('emulateColorScheme', (scheme) => emulateFeature('prefers-color-scheme', scheme));

Cypress.Commands.add('emulateReducedMotion', (value = 'reduce') => emulateFeature('prefers-reduced-motion', value));

Cypress.Commands.add('restoreMotion', () => {
  cy.then(() => {
    // An empty value is the browser's own again; the entry stays so that the afterEach sees one to clear.
    emulated.set('prefers-reduced-motion', '');
    return sendEmulatedMedia();
  });
});

// The emulation outlives the test otherwise; an empty value is the browser's own again.
afterEach(() => {
  if (emulated.size === 0) return;
  cy.then(() => {
    for (const name of emulated.keys()) emulated.set(name, '');
    return sendEmulatedMedia();
  }).then(() => emulated.clear());
});

/** Each key as a keyboard sends it: its key, code and key code, and the character a control acts on. */
const KEY_EVENTS: Record<ActivationKey, Record<string, string | number>> = {
  Enter: { key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 },
  Space: { key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 },
};

function dispatchKey(type: 'keyDown' | 'keyUp', key: ActivationKey): Promise<unknown> {
  const params = { type, ...KEY_EVENTS[key] };
  return Cypress.automation('remote:debugger:protocol', { command: 'Input.dispatchKeyEvent', params });
}

Cypress.Commands.add('pressKey', (key) => {
  // The keys go to the focused frame: the page under test, as for cy.press.
  cy.window({ log: false }).then((win) => win.focus());
  cy.then(() => dispatchKey('keyDown', key));
  cy.then(() => dispatchKey('keyUp', key));
});

/** The element's computed style, in its own window (the page under test, not the spec's). */
function styleOf(el: Element): CSSStyleDeclaration {
  const win = el.ownerDocument.defaultView;
  if (win === null) throw new Error('The element is in no window');
  return win.getComputedStyle(el);
}

/**
 * An element's focus ring as computed: its outline (none when it draws nothing, in no style, no
 * width or no colour) and box-shadow.
 */
function ringOf(el: Element): string {
  const style = styleOf(el);
  const drawsNothing =
    style.outlineStyle === 'none' || Number.parseFloat(style.outlineWidth) === 0 || isTransparent(style.outlineColor);
  const outline = drawsNothing ? 'none' : `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`;
  return `outline ${outline}, box-shadow ${style.boxShadow}`;
}

const NO_RING = 'outline none, box-shadow none';

/**
 * Whether the element shows: a box of some size, painted, and on top at the middle of its part on screen
 * (a control the browser left half scrolled off is judged by the half that shows, see visibleCentre).
 */
function showsOnScreen(el: Element): boolean {
  const box = el.getClientRects()[0];
  const style = styleOf(el);
  if (box === undefined || box.width < 2 || box.height < 2) return false;
  if (style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
  const root = el.ownerDocument.documentElement;
  const at = visibleCentre(box, root.clientWidth, root.clientHeight);
  if (at === undefined) return false;
  const hit = el.ownerDocument.elementFromPoint(at.x, at.y);
  return hit !== null && el.contains(hit);
}

/** What axe would announce the element as: its accessible name. */
function accessibleName(win: Window, el: Element): string {
  win.axe.teardown();
  win.axe.setup(win.document);
  try {
    return win.axe.commons.text.accessibleText(el).trim();
  } finally {
    win.axe.teardown();
  }
}

/** A control as a failure message names it: its tag and its name, else its text. */
function controlLabel(el: Element, name: string): string {
  const text = name || (el.textContent ?? '').trim().slice(0, 40);
  return `<${el.tagName.toLowerCase()}> "${text}"`;
}

/** The controls Tab should reach: focusable, not disabled, not taken out of the order, and shown. */
function tabbableControls(doc: Document): Element[] {
  return [...doc.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.matches(':disabled') &&
      el.closest('[inert]') === null &&
      (!el.matches('summary') || el.parentElement?.matches('details') === true) &&
      el.checkVisibility({ visibilityProperty: true }) &&
      el.getClientRects().length > 0,
  );
}

interface Walk {
  atLeast: number;
  stops: Element[];
  names: string[];
  /** Each stop's ring while it had the focus. */
  rings: string[];
  problems: string[];
  /** Tabs in a row that kept the focus on the last stop. */
  innerSteps: number;
  /** How the walk ended, once it has. */
  end?: string;
}

/** The stop before this one has lost the focus: its ring then must differ from its ring with it. */
function checkRingOfPrevious(walk: Walk): void {
  const i = walk.stops.length - 1;
  const previous = walk.stops[i];
  if (previous === undefined) return;
  const focused = walk.rings[i];
  const label = `stop ${i + 1} ${controlLabel(previous, walk.names[i] ?? '')}`;
  if (focused === NO_RING) walk.problems.push(`${label}: no focus indicator (${NO_RING})`);
  else if (focused === ringOf(previous)) walk.problems.push(`${label}: looks the same unfocused (${focused})`);
}

/**
 * Looks at the element the last Tab focused: records it as the next stop, or ends the walk once
 * the focus has left the page (for the browser's own controls), come back to a stop, or gone on
 * too long.
 */
function takeStop(walk: Walk, win: Window): void {
  const doc = win.document;
  const el = doc.activeElement;
  // Still the same control: Tab moved between its own parts (a date input's day, month and year).
  if (el !== null && el === walk.stops.at(-1) && doc.hasFocus() && walk.innerSteps < MAX_INNER_STEPS) {
    walk.innerSteps += 1;
    return;
  }
  walk.innerSteps = 0;
  const left = !doc.hasFocus() || el === null || el === doc.body || el === doc.documentElement;
  // A page that has lost the focus may keep its last control's focus style: take it off, to compare.
  if (left) (walk.stops.at(-1) as HTMLElement | undefined)?.blur();
  checkRingOfPrevious(walk);
  if (left || el === null) {
    walk.end = 'the focus left the page';
    return;
  }
  const seen = walk.stops.indexOf(el);
  if (seen !== -1) {
    walk.end = `the focus came back to stop ${seen + 1}`;
    return;
  }
  if (walk.stops.length >= MAX_STOPS) {
    walk.end = `still going after ${MAX_STOPS} stops`;
    return;
  }
  const name = accessibleName(win, el);
  const label = `stop ${walk.stops.length + 1} ${controlLabel(el, name)}`;
  if (!showsOnScreen(el)) walk.problems.push(`${label}: not visible on screen`);
  if (name === '') walk.problems.push(`${label}: no accessible name`);
  walk.stops.push(el);
  walk.names.push(name);
  walk.rings.push(ringOf(el));
}

function step(walk: Walk): void {
  cy.press(Cypress.Keyboard.Keys.TAB, { log: false });
  cy.window({ log: false }).then((win) => {
    takeStop(walk, win);
    if (walk.end === undefined) step(walk);
  });
}

/** Everything the walk found wrong, as one message; none when it found nothing. */
function walkReport(walk: Walk, win: Window): string | undefined {
  const problems = [...walk.problems];
  if (walk.stops.length < walk.atLeast) {
    const end = walk.end ?? 'the walk ended';
    problems.push(`${end} after ${walk.stops.length} stops, before the ${walk.atLeast} expected`);
  }
  for (const el of tabbableControls(win.document)) {
    if (!walk.stops.includes(el)) problems.push(`never reached: ${controlLabel(el, accessibleName(win, el))}`);
  }
  if (problems.length === 0) return undefined;
  const header = `tabThrough ${where(win)}: ${problems.length} problem(s) in ${walk.stops.length} stops`;
  return [header, ...problems.map((p) => `- ${p}`), `stops: ${walk.names.join(' | ')}`].join('\n');
}

Cypress.Commands.add('tabThrough', ({ atLeast }) => {
  const walk: Walk = { atLeast, stops: [], names: [], rings: [], problems: [], innerSteps: 0 };
  let rootTabIndex: string | null = null;
  injectOnce();
  // From the top: the root element holds the focus (focusable for the walk, out of the Tab order),
  // so the first Tab goes to the first control whatever had the focus before. Chrome ignores
  // body.focus(), and a blur leaves the next Tab where the focus was.
  cy.document({ log: false }).then((doc) => {
    rootTabIndex = doc.documentElement.getAttribute('tabindex');
    doc.documentElement.setAttribute('tabindex', '-1');
    doc.documentElement.focus();
  });
  step(walk);
  cy.window({ log: false }).then((win) => {
    const root = win.document.documentElement;
    if (rootTabIndex === null) root.removeAttribute('tabindex');
    else root.setAttribute('tabindex', rootTabIndex);
    const report = walkReport(walk, win);
    if (report !== undefined) throw new Error(report);
    Cypress.log({ name: 'tabThrough', message: `${walk.stops.length} stops: ${walk.names.join(' · ')}` });
    return walk.names;
  });
});
