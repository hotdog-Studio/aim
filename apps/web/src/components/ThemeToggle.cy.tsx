import type { ReactElement } from 'react';
import { PAGE } from '../../cypress/support/contrast.ts';
import { HEAD_SCRIPT, THEME_KEY } from '../lib/theme.ts';
import { ThemeToggle } from './ThemeToggle.tsx';

/** Each button's name and its aria-pressed, in order. */
function pressed($buttons: JQuery): string[][] {
  return $buttons.toArray().map((b) => [b.textContent ?? '', b.getAttribute('aria-pressed') ?? '']);
}

/** The toggle on the page as the root layout paints it, beside a white and a zinc-950 swatch to compare with. */
function Page(): ReactElement {
  return (
    <div data-page className={PAGE}>
      <ThemeToggle />
      <span data-swatch="light" className="bg-white" />
      <span data-swatch="dark" className="bg-zinc-950" />
    </div>
  );
}

/** The page's look: the swatch whose background it has, and the colour-scheme of <html> (the window's scrollbar follows it) and of <body>. */
function lookOf($page: JQuery): { page: string | undefined; root: string; body: string } {
  const el = $page[0];
  const win = el?.ownerDocument.defaultView;
  if (el === undefined || win === null || win === undefined) throw new Error('The page is in no window');
  const doc = el.ownerDocument;
  const bg = (e: Element | null) => (e === null ? '' : win.getComputedStyle(e).backgroundColor);
  const page = bg(el);
  const swatch = (['light', 'dark'] as const).find((s) => bg(doc.querySelector(`[data-swatch=${s}]`)) === page);
  return {
    page: swatch,
    root: win.getComputedStyle(doc.documentElement).colorScheme,
    body: win.getComputedStyle(doc.body).colorScheme,
  };
}

/** Runs the script as the root layout does: an inline <script>, synchronously. */
function runHeadScript(doc: Document): void {
  const script = doc.createElement('script');
  script.textContent = HEAD_SCRIPT;
  doc.head.append(script);
  script.remove();
}

beforeEach(() => {
  cy.window().then((win) => {
    win.localStorage.removeItem(THEME_KEY);
    delete win.document.documentElement.dataset.theme;
  });
});

describe('<ThemeToggle>', () => {
  it('shows System pressed with nothing stored, and leaves <html> to the OS', () => {
    cy.mount(<ThemeToggle />);
    // One group named Theme: a fieldset (role group) and its legend.
    cy.get('fieldset').should('have.length', 1).children('legend').should('have.text', 'Theme');
    cy.get('fieldset button').should(($buttons) => {
      expect(pressed($buttons)).to.deep.equal([
        ['System', 'true'],
        ['Light', 'false'],
        ['Dark', 'false'],
      ]);
    });
    // Filled like the top bar's current section.
    cy.contains('button', 'System').should('have.class', 'bg-zinc-100');
    cy.contains('button', 'Dark').should('not.have.class', 'bg-zinc-100');
    cy.document().its('documentElement').should('not.have.attr', 'data-theme');
  });

  it('applies and remembers Dark, and System forgets it', () => {
    cy.mount(<ThemeToggle />);
    cy.contains('button', 'Dark').click();
    cy.get('fieldset button').should(($buttons) => {
      expect(pressed($buttons)).to.deep.equal([
        ['System', 'false'],
        ['Light', 'false'],
        ['Dark', 'true'],
      ]);
    });
    cy.document().its('documentElement').should('have.attr', 'data-theme', 'dark');
    cy.window().its('localStorage').invoke('getItem', THEME_KEY).should('equal', 'dark');

    cy.contains('button', 'System').click();
    cy.contains('button', 'System').should('have.attr', 'aria-pressed', 'true');
    cy.document().its('documentElement').should('not.have.attr', 'data-theme');
    cy.window().its('localStorage').invoke('getItem', THEME_KEY).should('be.null');
  });

  it('shows a stored Light pressed once mounted, and keeps it on <html>', () => {
    cy.window().then((win) => win.localStorage.setItem(THEME_KEY, 'light'));
    cy.mount(<ThemeToggle />);
    cy.contains('button', 'Light').should('have.attr', 'aria-pressed', 'true');
    cy.contains('button', 'System').should('have.attr', 'aria-pressed', 'false');
    cy.document().its('documentElement').should('have.attr', 'data-theme', 'light');
  });
});

describe('the theme over the OS (globals.css)', () => {
  // `root` is <html>'s: the viewport's scrollbar follows it, not <body>'s (the owner saw a light one on a dark page).
  const cases = [
    { os: 'dark', pick: 'Light', look: 'light', root: 'light', body: 'light' },
    { os: 'light', pick: 'Dark', look: 'dark', root: 'dark', body: 'dark' },
    { os: 'dark', pick: 'System', look: 'dark', root: 'light dark', body: 'light dark' },
    { os: 'light', pick: 'System', look: 'light', root: 'light dark', body: 'light dark' },
  ] as const;
  for (const { os, pick, look, root, body } of cases) {
    it(`paints the page ${look} when the OS is ${os} and ${pick} is picked`, () => {
      cy.emulateColorScheme(os);
      cy.mount(<Page />);
      cy.contains('button', pick).click();
      cy.get('[data-page]').should(($page) => {
        expect(lookOf($page)).to.deep.equal({ page: look, root, body });
      });
    });
  }
});

describe('HEAD_SCRIPT', () => {
  it('puts a stored Light or Dark on <html> and leaves anything else to the OS', () => {
    cy.window().then((win) => {
      const html = win.document.documentElement;
      const seen: string[] = [];
      for (const stored of ['dark', 'light', 'sepia', null]) {
        delete html.dataset.theme;
        if (stored === null) win.localStorage.removeItem(THEME_KEY);
        else win.localStorage.setItem(THEME_KEY, stored);
        runHeadScript(win.document);
        seen.push(html.dataset.theme ?? 'none');
      }
      expect(seen).to.deep.equal(['dark', 'light', 'none', 'none']);
    });
  });

  it('leaves <html> alone, and throws nothing, when the storage refuses', () => {
    cy.window().then((win) => {
      win.localStorage.setItem(THEME_KEY, 'dark');
      cy.stub(win.Storage.prototype, 'getItem').throws(new DOMException('The operation is insecure.', 'SecurityError'));
      runHeadScript(win.document);
      expect(win.document.documentElement.dataset.theme ?? 'none').to.equal('none');
    });
  });
});
