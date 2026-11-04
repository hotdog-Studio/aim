// The looks every accessibility check runs in (plan Task 64): desktop and phone, light and dark.
// Side effect free, so a spec may import it (the commands it calls live in a11y.ts).
import type { ColorScheme } from './a11y.ts';

export interface Look {
  viewport: 'desktop' | 'phone';
  scheme: ColorScheme;
}

export const LOOKS: readonly Look[] = [
  { viewport: 'desktop', scheme: 'light' },
  { viewport: 'desktop', scheme: 'dark' },
  { viewport: 'phone', scheme: 'light' },
  { viewport: 'phone', scheme: 'dark' },
];

/** The page at the look's size (1280×800, the e2e default, or an iPhone X's 375×812) and in its scheme. */
export function showLook({ viewport, scheme }: Look): void {
  if (viewport === 'desktop') cy.viewport(1280, 800);
  else cy.viewport('iphone-x');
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

/**
 * The keyboard walk at the phone size in dark, then at the desktop size in light (where the page is
 * left): every control reached and shown at both sizes, every focus ring there in both schemes.
 * Yields the desktop walk's stops.
 */
export function tabThroughBothSizes(options: { atLeast: number }): Cypress.Chainable<string[]> {
  showLook({ viewport: 'phone', scheme: 'dark' });
  cy.tabThrough(options);
  showLook(LOOKS[0]!);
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
}
