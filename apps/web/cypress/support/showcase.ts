// The local showcase's helpers (Task 180, SH-14/SH-15): `shoot` takes the pictures of one state in every look and records them,
// `prepare` starts a state from a reset stack, and the small commands the specs share. Specs import from here only; the e2e
// commands (cy.resetAim, cy.setupAndLogin, cy.apiRequest, ...) come from the e2e support file as in every e2e spec.
import type { AppSettings } from '@aim/core/settings';
import type { ShowcaseCard, ShowcaseRecord, DropSource } from '../showcase-tasks.ts';
import type { ExportRoot } from './stack.ts';
import { LOOKS, showLook, type Look } from './looks.ts';

/** The instant the seeded history counts back from (today 12:00 UTC, set by scripts/showcase.mjs). */
export function showcaseAt(): string {
  const at = Cypress.expose('showcaseAt');
  if (typeof at !== 'string' || at === '') throw new Error('AIM_SHOWCASE_AT is not set: run the specs through `corepack pnpm showcase`');
  return at;
}

/** Text whose value changes from run to run (a time, a rate, a duration, free space): marked `data-volatile` where it renders (SH-15). */
const VOLATILE = '[data-volatile]';

/** A mask: the element's own box painted solid and its text hidden. CSS, not `cy.screenshot({ blackout })`, which places its boxes by the element's position on the page and so mis-places them inside a scrolling box and in a stitched full-page picture. */
const mask = (selectors: readonly string[]): string => {
  const boxes = selectors.flatMap((s) => [s, s + ' *']);
  return boxes.join(',') + '{color:transparent!important;background:#000!important;border-color:#000!important;text-shadow:none!important}';
};

/** The base state of a page also shows at 320 px and at 640x400 (1280x800 at 200 % zoom), as the visual pass's looks have it (D31). */
const BASE_LOOKS: readonly Look[] = [
  ...LOOKS,
  { viewport: 'narrow', scheme: 'light' },
  { viewport: 'narrow', scheme: 'dark' },
  { viewport: 'zoom', scheme: 'light' },
  { viewport: 'zoom', scheme: 'dark' },
];

export interface ShootOptions {
  /** The page's base state: also 320 px and 640x400. */
  base?: boolean;
  /** Further selectors to mask besides `[data-volatile]`. */
  blackout?: string[];
  /** Leave the toasts in the picture (they hold times and come and go by themselves, so they are hidden unless the state is about them). */
  toasts?: boolean;
  /** Only what the window shows, not the whole page: a fixed toast stack is drawn once there, where a full-page picture would repeat it. */
  windowOnly?: boolean;
  /** The looks to shoot, instead of the four (or the base state's eight). */
  looks?: readonly Look[];
}

/** No animation, transition or caret in the picture (the page may also move on its own while it loads). */
const CALM = '*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important;caret-color:transparent!important}';

const NO_TOASTS = '[data-toasts]{display:none!important}';

/**
 * A progress bar moves with the copy: every one reads 40 % in a picture. The page rewrites them as frames arrive, so an observer puts
 * them back at once (a microtask, before the next paint).
 */
function freezeBars(doc: Document): void {
  const set = (): void => {
    for (const bar of doc.querySelectorAll('progress')) {
      if (bar.getAttribute('max') !== '100') bar.setAttribute('max', '100');
      if (bar.getAttribute('value') !== '40') bar.setAttribute('value', '40');
    }
  };
  set();
  if (doc.documentElement.dataset.barsFrozen === undefined) {
    doc.documentElement.dataset.barsFrozen = '';
    const Observer = doc.defaultView?.MutationObserver;
    if (Observer !== undefined) new Observer(set).observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['value', 'max'] });
  }
}

function calm(doc: Document, toasts: boolean, masked: readonly string[]): void {
  let style = doc.getElementById('showcase-calm');
  if (style === null) {
    style = doc.createElement('style');
    style.id = 'showcase-calm';
    doc.head.append(style);
  }
  style.textContent = CALM + mask([VOLATILE, ...masked]) + (toasts ? '' : NO_TOASTS);
  freezeBars(doc);
}

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/** axe on the page as it stands, report only (D32): the result goes to the run's records, nothing fails. */
function axeReport(id: string): void {
  cy.window({ log: false }).then((win) => {
    if (!('axe' in win)) cy.injectAxe();
  });
  cy.window({ log: false })
    .then((win) => win.axe.run(win.document, { runOnly: { type: 'tag', values: WCAG } }))
    .then((results) => {
      const violations = results.violations.map((v) => ({ rule: v.id, impact: v.impact ?? null, help: v.help, nodes: v.nodes.map((n) => n.target.join(' ')).slice(0, 5) }));
      record({ kind: 'axe', id, violations });
    });
}

function record(line: ShowcaseRecord): void {
  cy.task('showcaseRecord', line, { log: false });
}

/**
 * Takes the pictures of the state on screen: `id` is `<screen>/<state>` (it names the folder under shots/), each look adds
 * `<viewport>-<scheme>.png`. The state must be asserted before it is shot, so a picture can never silently show the wrong state.
 * The page is put back at the desktop size in light afterwards.
 */
export function shoot(id: string, { base = false, blackout = [], toasts = false, windowOnly = false, looks: only }: ShootOptions = {}): void {
  const looks = only ?? (base ? BASE_LOOKS : LOOKS);
  for (const look of looks) {
    showLook(look);
    cy.document({ log: false }).then((doc) => calm(doc, toasts, blackout));
    // Fonts are in and the layout has run for the new size before the picture.
    cy.window({ log: false }).then((win) => win.document.fonts.ready.then(() => new Promise<void>((done) => win.requestAnimationFrame(() => win.requestAnimationFrame(() => done())))));
    cy.screenshot(`${id}/${look.viewport}-${look.scheme}`, { capture: windowOnly ? 'viewport' : 'fullPage', overwrite: true, log: false });
    if (look.viewport === 'desktop' && look.scheme === 'light') axeReport(id);
  }
  record({ kind: 'shot', id, base, looks: looks.length, spec: Cypress.spec.relative });
  showLook(LOOKS[0]!);
}

/** A directory of this spec's own for its exporters' roots: `<spec>-<n>`, the n counting up in the order the specs run, the same every run. */
let roots = 0;
export function showcaseRoot(spec: string): ExportRoot {
  roots += 1;
  const dir = `${spec}-${roots}`;
  return { stack: `/import/${dir}`, repo: `e2e/import/${dir}` };
}

export interface Setup {
  /** The demo sources to enable besides the card reader (ids in demo/settings.json: camera, inbox, moved, remote). */
  sources?: string[];
  /** A folder exporter called "nas" at a root of its own, unless `false`. */
  folder?: boolean;
  /** Changes to the general settings. */
  general?: Partial<AppSettings['general']>;
}

/**
 * A reset stack with the demo's sources saved (the card reader and `sources`), a folder exporter "nas" (unless `folder: false`),
 * and the account logged in. Yields the exporter's root.
 */
export function prepare(spec: string, { sources = [], folder = true, general = {} }: Setup = {}): Cypress.Chainable<ExportRoot> {
  cy.resetAim();
  cy.setupAndLogin();
  // A spec that failed halfway can leave a job running that the reset has not outlasted: no state starts before it is over.
  cy.stackSession().then((session) => cy.task('waitIdle', { cookie: session.cookie, timeoutMs: 120_000 }, { log: false, timeout: 130_000 }));
  const out = showcaseRoot(spec);
  cy.task<AppSettings>('demoSettings', undefined, { log: false }).then(({ sources: demo }) => {
    const enabled = new Set(['reader', ...sources]);
    cy.readSettings().then((current) => {
      const next: AppSettings = {
        ...current,
        // Settling takes seconds, not the default minute; a drop folder is read once as it is dropped.
        general: { ...current.general, drop_settle_s: 5, ...general },
        sources: demo.map((s) => ({ ...s, enabled: enabled.has(s.id) })),
      };
      cy.saveSettings(next);
    });
  });
  if (folder) cy.addFolderExporter('nas', `${out.stack}/nas`);
  return cy.wrap(out, { log: false });
}

type Part = 'exporters' | 'transforms' | 'notifiers';

/**
 * Adds the demo's instance `id` (demo/settings.json) to the saved settings, enabled, last in order; `patch` changes its config or
 * other fields. Yields nothing.
 */
export function addDemo(part: Part, id: string, patch: Record<string, unknown> = {}): void {
  cy.task<AppSettings>('demoSettings', undefined, { log: false }).then((demo) => {
    const found = (demo[part] as Array<{ id: string }>).find((i) => i.id === id);
    if (found === undefined) throw new Error(`demo/settings.json has no ${part} instance "${id}"`);
    cy.readSettings().then((current) => {
      const list = current[part] as unknown[];
      const next = { ...found, enabled: true, order: list.length, ...patch };
      cy.saveSettings({ ...current, [part]: [...list, next] } as AppSettings);
    });
  });
}

/** Changes the general settings of the saved document. */
export function setGeneral(general: Partial<AppSettings['general']>): void {
  cy.readSettings().then((current) => cy.saveSettings({ ...current, general: { ...current.general, ...general } }));
}

/** Inserts the card into the demo card reader (a fixture card, or a demo card with `from: 'demo'`). */
export function insert(card: string | ShowcaseCard): void {
  cy.task('readerPlug', typeof card === 'string' ? { name: card } : card);
}

/** Takes the card out of the reader. */
export function eject(name: string): void {
  cy.task('readerUnplug', name);
}

/** Drops a card into a stored drop source's folder. */
export function dropInto(source: DropSource, card: string, folder?: string): void {
  cy.task('sourceDrop', { source, name: card, folder });
}

/** The dashboard row of the card called `name`. */
export function cardRow(name: string): Cypress.Chainable<JQuery<HTMLLIElement>> {
  return cy.contains('li', name);
}

/** Seeds history (Task 178's `POST /test/seed`), counted back from the showcase's instant. */
export function seed(body: Record<string, unknown>): Cypress.Chainable<Cypress.Response<unknown>> {
  return cy.apiRequest('POST', '/api/test/seed', { at: showcaseAt(), ...body });
}

/** A fixed instant in the browser: only `Date`, never the timers (the page polls), from the showcase's instant plus `minutes`. */
export function freezeClock(minutes = 0): void {
  cy.clock(Date.parse(showcaseAt()) + minutes * 60_000, ['Date']);
}

/** The newest job's id after `after`, once it has ended. */
export function lastJob(after = 0): Cypress.Chainable<number> {
  return cy.waitForJob({ after, timeout: 120_000 }).its('id');
}

/** Adds a transform instance of `type` (a drop-in's or a built-in's) to the saved settings, scoped to `kinds`. */
export function addTransform(type: string, id: string, kinds: string[], config: Record<string, unknown> = {}): void {
  addDemo('transforms', 'proxy', { id, type, name: id, apply_to: { kinds }, config });
}

/** The job's page once it has rendered its header. */
export function visitJob(id: number): void {
  cy.visit(`/jobs/${id}`);
  cy.contains('h1', `Job #${id}`).should('be.visible');
}
