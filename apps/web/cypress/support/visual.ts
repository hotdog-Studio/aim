// The visual accessibility pass's measurements (plan Task 64, docs/accessibility.md). With
// CYPRESS_A11Y_SHOTS=1 the a11y specs screenshot every state in every look, and looks.ts records
// beside each screenshot what a picture shows badly or not at all: what scrolls sideways, the
// targets under 24 px, the headings and the title, the contrast axe could not decide, what moves
// and how each kind of control shows its focus. These are those measurements, as plain functions
// of the page under test. Side effect free, so a spec may import it.
import type { NodeResult, Result } from 'axe-core';

/** This run takes the visual pass (cypress.config.ts `expose.a11yShots`, from CYPRESS_A11Y_SHOTS=1). */
export const VISUAL_PASS = Cypress.expose('a11yShots') === true;

/** One JSON line per state and look, beside the screenshots (gitignored, emptied before each run). */
export const MEASUREMENTS = 'cypress/screenshots/a11y-visual.jsonl';

/** Every element Tab can reach, as the visual pass looks for a control of each kind. */
const FOCUSABLE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex="0"]';

/** An element as a measurement names it: its tag, id and first classes, and the start of its text. */
function describeElement(el: Element): string {
  const id = el.id ? `#${el.id}` : '';
  const classes = (el.getAttribute('class') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((c) => `.${c}`)
    .join('');
  const text = (el.textContent ?? '').trim().replaceAll(/\s+/g, ' ').slice(0, 40);
  return `${el.tagName.toLowerCase()}${id}${classes} "${text}"`;
}

function styleOf(el: Element): CSSStyleDeclaration {
  const win = el.ownerDocument.defaultView;
  if (win === null) throw new Error('The element is in no window');
  return win.getComputedStyle(el);
}

/** Whether an ancestor scrolls or clips what sticks out of it sideways, so the page does not. */
function insideSidewaysBox(el: Element): boolean {
  for (let box = el.parentElement; box !== null && box !== el.ownerDocument.body; box = box.parentElement) {
    if (styleOf(box).overflowX !== 'visible') return true;
  }
  return false;
}

export interface Sideways {
  /** The window's width, and how far the page reaches: further means a sideways scroll. */
  width: number;
  scrollWidth: number;
  /** The outermost elements past the window's right edge outside a box that scrolls them (at most 10). */
  offenders: string[];
}

/** What reaches past the window's right edge, and so scrolls the page sideways (WCAG 1.4.10). */
export function sideways(doc: Document): Sideways {
  const width = doc.documentElement.clientWidth;
  const past = (el: Element): boolean => el.getBoundingClientRect().right > width + 0.5;
  const offenders = [...doc.body.querySelectorAll('*')]
    .filter((el) => past(el) && !insideSidewaysBox(el))
    .filter((el) => el.parentElement === doc.body || el.parentElement === null || !past(el.parentElement))
    .slice(0, 10)
    .map((el) => `${describeElement(el)} to ${Math.round(el.getBoundingClientRect().right)} px`);
  return { width, scrollWidth: doc.documentElement.scrollWidth, offenders };
}

/** The page's title and the text of each of its h1s. */
export function headings(doc: Document): { title: string; h1: string[] } {
  const h1 = [...doc.querySelectorAll('h1')].map((h) => (h.textContent ?? '').trim().replaceAll(/\s+/g, ' '));
  return { title: doc.title, h1 };
}

/** A node axe reported, by its selector and what its check found (for contrast: the ratio and colours). */
function nodeLine(node: NodeResult): string {
  const check = [...node.any, ...node.all, ...node.none][0];
  return `${node.target.join(' ')}: ${check?.message ?? ''}`;
}

const nodesOf = (results: Result[]): string[] => results.flatMap((r) => r.nodes.map(nodeLine));

/** One axe rule on the whole page: the nodes it failed, and those it could not decide. */
async function axeRule(win: Window, rule: string): Promise<{ failed: string[]; undecided: string[] }> {
  const results = await win.axe.run(win.document, { runOnly: { type: 'rule', values: [rule] } });
  return { failed: nodesOf(results.violations), undecided: nodesOf(results.incomplete) };
}

/** Targets under 24 × 24 CSS px without the spacing that excuses them (WCAG 2.2's 2.5.8, axe's target-size). */
export function targetSizes(win: Window): Promise<{ failed: string[]; undecided: string[] }> {
  return axeRule(win, 'target-size');
}

/** The text whose contrast axe could not decide: too short to count as text, over an image or another element. */
export async function contrastUndecided(win: Window): Promise<string[]> {
  return (await axeRule(win, 'color-contrast')).undecided;
}

/** Whether the computed style moves: a transition of some length, or an animation. */
function movement(style: CSSStyleDeclaration): string | undefined {
  const lasts = style.transitionDuration.split(',').some((d) => Number.parseFloat(d) > 0);
  if (style.transitionProperty !== 'none' && lasts) return `transition ${style.transitionProperty} ${style.transitionDuration}`;
  if (style.animationName !== 'none') return `animation ${style.animationName}`;
  return undefined;
}

/** Every element on the page that moves, by its computed style (prefers-reduced-motion). */
export function moving(doc: Document): string[] {
  const win = doc.defaultView;
  if (win === null) return [];
  const found: string[] = [];
  for (const el of doc.body.querySelectorAll('*')) {
    const own = movement(win.getComputedStyle(el));
    if (own !== undefined) found.push(`${describeElement(el)}: ${own}`);
  }
  return found;
}

/** A rule's motion declarations, if it has any. */
function motionOf(style: CSSStyleDeclaration): string | undefined {
  const declared = ['transition-property', 'transition-duration', 'animation-name']
    .map((name) => [name, style.getPropertyValue(name)] as const)
    .filter(([, value]) => value !== '');
  return declared.length === 0 ? undefined : declared.map(([name, value]) => `${name}: ${value}`).join('; ');
}

/**
 * Every style rule that moves something, with the @media it sits under: a pseudo-element's style
 * (a progress bar's fill) cannot be computed, so its transition is read from the stylesheets.
 */
export function motionRules(doc: Document): string[] {
  const found: string[] = [];
  const visit = (rules: CSSRuleList, media: string): void => {
    for (const rule of rules) {
      // Told apart by shape: the page's CSSOM classes are not the spec window's.
      if ('selectorText' in rule) {
        const { selectorText, style } = rule as CSSStyleRule;
        const motion = motionOf(style);
        if (motion !== undefined) found.push(`${media}${selectorText} { ${motion} }`);
      }
      const within = 'media' in rule ? `${media}@media ${(rule as CSSMediaRule).conditionText} ` : media;
      if ('cssRules' in rule) visit((rule as CSSGroupingRule).cssRules, within);
    }
  };
  for (const sheet of doc.styleSheets) visit(sheet.cssRules, '');
  return found;
}

/** A control's kind: its tag, type and classes, so each look of a control is shot once. */
export function kindOf(el: Element): string {
  const type = el.getAttribute('type');
  const typed = type === null ? '' : `[${type}]`;
  return `${el.tagName.toLowerCase()}${typed} ${el.getAttribute('class') ?? ''}`.trim();
}

/** The first shown, enabled control of each kind not in `seen` (which gains them), in page order. */
export function newControlKinds(doc: Document, seen: Set<string>): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (const el of doc.querySelectorAll<HTMLElement>(FOCUSABLE)) {
    const kind = kindOf(el);
    const shown = el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length > 0;
    if (!seen.has(kind) && shown && !el.matches(':disabled')) {
      seen.add(kind);
      found.push(el);
    }
  }
  return found;
}

/** How the focused control shows its focus: whether it matches :focus-visible, and its outline and shadow. */
export function focusLook(el: Element): string {
  const style = styleOf(el);
  const ring = `outline ${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}, box-shadow ${style.boxShadow}`;
  return `${el.matches(':focus-visible') ? 'focus-visible' : 'NOT focus-visible'}; ${ring}`;
}
