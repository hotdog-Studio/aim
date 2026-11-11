// The looks every accessibility check runs in (plan Task 64): desktop and phone, light and dark.
// With CYPRESS_A11Y_SHOTS=1 (visual.ts) each check also takes the visual pass: a screenshot of the
// state in those looks and at 320 px and the 200 % zoom proxy, the measurements beside it, and each
// kind of control focused in both schemes. Side effect free, so a spec may import it (the commands
// it calls live in a11y.ts).
import type { ColorScheme } from './a11y.ts';
import {
  MEASUREMENTS,
  VISUAL_PASS,
  contrastUndecided,
  focusLook,
  headings,
  kindOf,
  motionRules,
  moving,
  newControlKinds,
  sideways,
  targetSizes,
} from './visual.ts';

export interface Look {
  /** 1280×800 (the e2e default), an iPhone X (375×812), 320×640, and 640×400 (1280×800 at 200 % zoom). */
  viewport: 'desktop' | 'phone' | 'narrow' | 'zoom';
  scheme: ColorScheme;
}

export const LOOKS: readonly Look[] = [
  { viewport: 'desktop', scheme: 'light' },
  { viewport: 'desktop', scheme: 'dark' },
  { viewport: 'phone', scheme: 'light' },
  { viewport: 'phone', scheme: 'dark' },
];

/** The visual pass's looks: the four above, then 320 px wide and the zoom proxy, each light and dark. */
const VISUAL_LOOKS: readonly Look[] = [
  ...LOOKS,
  { viewport: 'narrow', scheme: 'light' },
  { viewport: 'narrow', scheme: 'dark' },
  { viewport: 'zoom', scheme: 'light' },
  { viewport: 'zoom', scheme: 'dark' },
];

const SIZES: Record<Look['viewport'], readonly [number, number]> = {
  desktop: [1280, 800],
  phone: [375, 812],
  narrow: [320, 640],
  zoom: [640, 400],
};

/** The page at the look's size and in its scheme. */
export function showLook({ viewport, scheme }: Look): void {
  const [width, height] = SIZES[viewport];
  cy.viewport(width, height);
  cy.emulateColorScheme(scheme);
}

/**
 * Runs `check` in every look, the page resized and recoloured before each, then puts the page back
 * at the desktop size in light.
 */
export function inEveryLook(check: (look: Look) => void): void {
  for (const look of LOOKS) {
    showLook(look);
    check(look);
  }
  showLook(LOOKS[0]!);
}

/** The test's checks so far, so each check's screenshots get their own name. */
let checks = { test: '', count: 0 };

/** The current test's title as a file name: lower case, words joined by dashes, at most 60 characters. */
function testSlug(): string {
  return Cypress.currentTest.title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/(^-|-$)/g, '')
    .slice(0, 60);
}

/** The state this check sees, as its screenshots and measurements name it: the test, and which check in it. */
function nextState(): string {
  const test = Cypress.currentTest.title;
  checks = { test, count: checks.test === test ? checks.count + 1 : 1 };
  return `${testSlug()}-${checks.count}`;
}

/** One line of the visual pass's measurements, with the spec it came from. */
function record(line: Record<string, unknown>): void {
  const entry = JSON.stringify({ spec: Cypress.spec.relative, ...line });
  cy.writeFile(MEASUREMENTS, `${entry}\n`, { flag: 'a+', log: false });
}

/** What the visual pass measures in a look: reflow always; title, targets and undecided contrast where they differ. */
async function measure(win: Window, { viewport, scheme }: Look): Promise<Record<string, unknown>> {
  const found: Record<string, unknown> = { sideways: sideways(win.document) };
  if (scheme === 'light') found.targets = await targetSizes(win);
  if (viewport === 'desktop') found.contrastUndecided = await contrastUndecided(win);
  if (viewport === 'desktop' && scheme === 'light') found.headings = headings(win.document);
  return found;
}

/** The state screenshotted and measured in every look of the visual pass, axe run in the two extra sizes too. */
function visualPass(options?: { disabledRules?: string[] }): void {
  const state = nextState();
  for (const look of VISUAL_LOOKS) {
    showLook(look);
    if (!LOOKS.includes(look)) cy.checkA11y(undefined, options);
    cy.screenshot(`${state}-${look.viewport}-${look.scheme}`, { capture: 'fullPage' });
    cy.window({ log: false })
      .then((win) => measure(win, look))
      .then((found) => record({ state, ...look, ...found }));
  }
  // What moves, as the browser has it and once the page is asked for less motion, and the rules
  // that move anything (a progress bar's fill, whose style cannot be computed).
  cy.document({ log: false }).then((doc) => {
    const normal = moving(doc);
    cy.emulateReducedMotion();
    cy.document({ log: false }).then((reduced) =>
      record({ state, motion: { normal, reduced: moving(reduced), rules: motionRules(reduced) } }),
    );
    // The rest of the test sees the page as the browser has it, not as reduced.
    cy.restoreMotion();
  });
  showLook(LOOKS[0]!);
}

/** The control kinds this spec has shot focused so far, per scheme: each look of a control is shot once. */
const shotKinds: Record<ColorScheme, Set<string>> = { light: new Set(), dark: new Set() };

/**
 * Each kind of control the page shows, focused as the keyboard focuses it, screenshot in both
 * schemes at the desktop size, with how its focus shows; the page is left in light.
 */
function shootFocus(): void {
  const state = testSlug();
  for (const scheme of ['light', 'dark'] as const) {
    cy.emulateColorScheme(scheme);
    cy.document({ log: false }).then((doc) => {
      newControlKinds(doc, shotKinds[scheme]).forEach((el, i) => {
        // After the walk's Tabs the browser takes a focus() as the keyboard's, and shows the ring.
        cy.wrap(el, { log: false }).then(($el) => $el[0]?.focus());
        const name = `${state}-focus-${scheme}-${String(i + 1).padStart(2, '0')}-${el.tagName.toLowerCase()}`;
        cy.wrap(el, { log: false }).screenshot(name, { padding: 8 });
        cy.then(() => record({ state, scheme, focus: kindOf(el), shows: focusLook(el) }));
      });
    });
  }
  cy.emulateColorScheme('light');
}

/**
 * The keyboard walk at the phone size in dark, then at the desktop size in light (where the page is
 * left): every control reached and shown at both sizes, every focus ring there in both schemes.
 * Yields the desktop walk's stops. The visual pass shoots each kind of control focused in between.
 */
export function tabThroughBothSizes(options: { atLeast: number }): Cypress.Chainable<string[]> {
  showLook({ viewport: 'phone', scheme: 'dark' });
  cy.tabThrough(options);
  showLook(LOOKS[0]!);
  if (VISUAL_PASS) shootFocus();
  return cy.tabThrough(options);
}

/**
 * Gives the element the focus itself: `.focus()` refuses a <summary>, which Cypress does not count
 * as focusable though the browser does.
 */
export function focusOn($el: JQuery): void {
  $el[0]?.focus();
}

/** axe's WCAG 2.1 A and AA rules on the page as it stands, in every look; `disabledRules` only with a reason. */
export function checkEveryLook(options?: { disabledRules?: string[] }): void {
  inEveryLook(() => cy.checkA11y(undefined, options));
  if (VISUAL_PASS) visualPass(options);
}
