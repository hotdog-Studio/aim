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
  /** The state is a "Loading…" one: do not wait for it to go. */
  loading?: boolean;
  /**
   * Elements whose `data-volatile` is taken off for this state only, so they show: a state whose content is a value the page marks
   * volatile everywhere else (the capture date of a fixture card, which is fixed: `[data-capture]`).
   */
  unmask?: string[];
}

/** No animation, transition or caret in the picture (the page may also move on its own while it loads). */
const CALM = '*,*::before,*::after,::-webkit-progress-bar,::-webkit-progress-value,::-moz-progress-bar{animation:none!important;transition:none!important;scroll-behavior:auto!important;caret-color:transparent!important}';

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

function calm(doc: Document, toasts: boolean, masked: readonly string[], unmasked: readonly string[]): void {
  let style = doc.getElementById('showcase-calm');
  if (style === null) {
    style = doc.createElement('style');
    style.id = 'showcase-calm';
    doc.head.append(style);
  }
  style.textContent = CALM + mask([VOLATILE, ...masked]) + (toasts ? '' : NO_TOASTS);
  freezeBars(doc);
  for (const selector of unmasked) for (const el of doc.querySelectorAll(selector)) el.removeAttribute('data-volatile');
}

/** How long the page's height must hold still to count as settled, how often it is looked at, and how long it may take. */
const STILL_MS = 400;
const LOOK_MS = 100;
const SETTLE_LIMIT_MS = 12_000;
/** What `cy.then` gives a settle: more than the limit, so a page that never stills is shot as it is, not failed. */
const SETTLE_TIMEOUT_MS = SETTLE_LIMIT_MS + 8000;

/**
 * Resolves once the page is the same page every look will see: fonts in, nothing reading "Loading…", and its height unchanged for
 * STILL_MS. The first look of a state used to be shot while the log and the files table were still laying out (a shorter picture, a
 * corrupt box); a look after a resize or a scheme change waits the same way. Resolves false when the limit passed first: the page
 * never settled and is shot as it is (the shot is recorded as unsettled, M-7).
 */
function settled(win: Window, loading: boolean): Promise<boolean> {
  const doc = win.document;
  const height = (): number => doc.documentElement.scrollHeight;
  // A "Loading…" in a closed <details> or a hidden panel is not on screen: only a visible one means the page is not ready.
  const showsLoading = (): boolean => [...doc.querySelectorAll('p, span, li, td')].some((e) => e.children.length === 0 && (e.textContent ?? '').trim() === 'Loading…' && e.checkVisibility());
  const busy = (): boolean => !loading && (showsLoading() || doc.querySelector('[aria-busy="true"]') !== null);
  return doc.fonts.ready.then(
    () =>
      new Promise<boolean>((done) => {
        const started = Date.now();
        let last = -1;
        let since = Date.now();
        const look = (): void => {
          const now = height();
          if (now !== last || busy()) {
            last = now;
            since = Date.now();
          }
          if (Date.now() - since >= STILL_MS) done(true);
          else if (Date.now() - started > SETTLE_LIMIT_MS) done(false);
          else win.setTimeout(look, LOOK_MS);
        };
        look();
      }),
  );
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
export function shoot(id: string, { base = false, blackout = [], toasts = false, windowOnly = false, looks: only, loading = false, unmask = [] }: ShootOptions = {}): void {
  const looks = only ?? (base ? BASE_LOOKS : LOOKS);
  // The calm style goes in first, so what it freezes is frozen before any look; every look then waits for the same settled page.
  cy.document({ log: false }).then((doc) => calm(doc, toasts, blackout, unmask));
  for (const look of looks) {
    showLook(look);
    cy.document({ log: false }).then((doc) => calm(doc, toasts, blackout, unmask));
    cy.window({ log: false })
      .then({ timeout: SETTLE_TIMEOUT_MS }, (win) => settled(win, loading))
      .then((ok) => {
        if (!ok) record({ kind: 'unsettled', id, look: `${look.viewport}-${look.scheme}`, spec: Cypress.spec.relative });
      });
    cy.scrollTo(0, 0, { log: false, ensureScrollable: false });
    cy.screenshot(`${id}/${look.viewport}-${look.scheme}`, { capture: windowOnly ? 'viewport' : 'fullPage', overwrite: true, log: false });
    if (look.viewport === 'desktop' && look.scheme === 'light') axeReport(id);
  }
  record({ kind: 'shot', id, base, looks: looks.length, spec: Cypress.spec.relative });
  showLook(LOOKS[0]!);
}

/** A test's title as a folder name: lower case, words joined by dashes, at most 30 characters. */
const slug = (title: string): string =>
  title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/(^-|-$)/g, '')
    .slice(0, 30)
    .replace(/-$/, '');

/** Four hex digits of the whole title (FNV-1a), so two titles that start alike do not share a root. */
function short(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, '0').slice(0, 4);
}

/**
 * A directory of this state's own for its exporters' roots: `<spec>-<start of the test's title>-<4 hex of the whole title>`, at most about
 * 50 characters, the same on every run and whatever else is added to or skipped in the file (a counter would shift, and with it the status
 * strip in every later picture; SH-15). One state has one root: its exporters sit in subfolders (`nas`, `slow`, `backup`). The root is
 * claimed with the run's node side, which fails the test at once if another state of the run has the same root.
 */
export function showcaseRoot(spec: string): ExportRoot {
  const title = Cypress.currentTest.title;
  const owner = `${Cypress.spec.relative}: ${title}`;
  const dir = `${spec}-${slug(title)}-${short(owner)}`;
  cy.task('claimRoot', { dir, owner }, { log: false });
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
  if (folder) {
    cy.task('makeRoot', `${out.stack.slice('/import/'.length)}/nas`, { log: false });
    cy.addFolderExporter('nas', `${out.stack}/nas`);
  }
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
export function dropInto(source: DropSource, card: string, folder?: string, marked = false): void {
  cy.task('sourceDrop', { source, name: card, folder, marked });
}

/** Drops one file of a card into a stored drop source's top level (`folder` ''), or into one of its folders. */
export function dropFileInto(source: DropSource, card: string, relpath: string, folder: string, as?: string): void {
  cy.task('sourceDropFile', { source, name: card, relpath, folder, as });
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
