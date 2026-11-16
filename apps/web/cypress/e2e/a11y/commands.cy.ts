// The accessibility commands' own tests (plan Task 64 Step 1): each check fails on a page given a
// known fault and passes on the same page without it, so none can be a silent no-op. The page is
// /setup, as a stack at its first run shows it: five controls, each named, nothing else.

/** What the spec puts on the page to fail a check: one control or image, by id. */
const PROBE = 'a11y-probe';
/** Thrown when a check that must fail passed instead. */
const PASSED = 'The check passed a page it must fail';
/** A 1×1 GIF: an image with no alt text, and no request for it. */
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';

/** The first-run page, showing. */
function visitSetup(): void {
  cy.visit('/setup');
  cy.contains('h1', 'Create the first user').should('be.visible');
}

/**
 * Adds `html` (one element, id PROBE) at the end of the page's body, where React's hydration skips
 * an element it did not render (inside its own markup, the probe would fail the hydration).
 */
function addProbe(html: string): void {
  cy.get('body').then(($body) => {
    $body.append(html);
  });
}

/**
 * Expects the test to fail with a message containing every one of `parts`: the check under test
 * must throw, and its message must say what it found. The test then ends at that failure.
 */
function expectFailure(parts: string[]): void {
  cy.on('fail', (err) => {
    if (err.message.includes(PASSED)) throw err;
    for (const part of parts) expect(err.message).to.contain(part);
    return false;
  });
}

const failIfReached = (): void => {
  cy.then(() => {
    throw new Error(PASSED);
  });
};

describe('the accessibility commands', () => {
  beforeEach(() => {
    cy.resetAim();
    // The browser's own scheme follows the machine's; these tests name the look they expect.
    cy.emulateColorScheme('light');
  });

  it('checkA11y passes the first-run page as it is', () => {
    visitSetup();
    cy.checkA11y();
    cy.get('img').should('not.exist');
  });

  it('checkA11y fails the page with an image without alt text, again after a reload, naming the rule, its help and the element', () => {
    visitSetup();
    cy.checkA11y();
    // A new page load: axe has to be put into the page again.
    cy.reload();
    cy.contains('h1', 'Create the first user').should('be.visible');
    addProbe(`<img id="${PROBE}" src="${PIXEL}" width="16" height="16">`);
    cy.get(`#${PROBE}`).should('not.have.attr', 'alt');
    expectFailure([
      '1 accessibility violation (WCAG 2.1 A/AA) on /setup at 1280×800, light',
      'image-alt (critical): Images must have alternative text',
      'https://dequeuniversity.com/rules/axe/',
      `- #${PROBE}`,
    ]);
    cy.checkA11y();
    failIfReached();
  });

  it('checkA11y leaves out a rule only where disabledRules names it', () => {
    visitSetup();
    addProbe(`<img id="${PROBE}" src="${PIXEL}" width="16" height="16">`);
    cy.checkA11y(undefined, { disabledRules: ['image-alt'] });
    cy.get(`#${PROBE}`).should('not.have.attr', 'alt');
  });

  /**
   * Takes the page's own <title> elements out of the document and drops every one that comes back (this page puts its title
   * back by itself within a moment), until the returned function releases them: the page then has no title for exactly as long
   * as the test says, whatever the host's speed.
   */
  function holdTitlesOff(win: Cypress.AUTWindow): () => void {
    const saved = [...win.document.head.querySelectorAll('title')];
    const dropTitles = (): void => {
      for (const title of win.document.head.querySelectorAll('title')) title.remove();
    };
    const observer = new win.MutationObserver(dropTitles);
    observer.observe(win.document, { childList: true, subtree: true });
    dropTitles();
    return () => {
      observer.disconnect();
      for (const title of saved) win.document.head.append(title);
    };
  }

  it('checkA11y waits for a title that comes back a moment after it was missing', () => {
    visitSetup();
    cy.title().should('not.equal', '');
    // The moment the e2e lane's check hit once: content showing, no <title>, then the page's own again. The one timer is the only
    // thing that brings it back, so the check has to run inside the gap however slowly Cypress gets here.
    // The timer starts once the gap is seen to be open, so a slow Cypress between the two cannot use up the second.
    cy.window({ log: false }).then((win) => {
      const release = holdTitlesOff(win);
      cy.document({ log: false })
        .its('title')
        .should('equal', '')
        .then(() => {
          win.setTimeout(release, 1000);
        });
    });
    cy.checkA11y();
    cy.title().should('not.equal', '');
  });

  it('checkA11y still fails a page that never gets a title, saying so', () => {
    visitSetup();
    cy.window({ log: false }).then((win) => {
      holdTitlesOff(win);
    });
    cy.document({ log: false }).its('title').should('equal', '');
    // The wait is the command timeout (10 s): this case takes that long to fail.
    expectFailure(['the page has a <title> (WCAG 2.4.2, axe document-title)']);
    cy.checkA11y();
    failIfReached();
  });

  it('emulateColorScheme turns the page dark and back to light', () => {
    visitSetup();
    cy.emulateColorScheme('dark');
    // bg-zinc-950 (an oklch colour, which the browser computes as lab()), then bg-white.
    cy.get('body').should('not.have.css', 'background-color', 'rgb(255, 255, 255)');
    cy.emulateColorScheme('light');
    cy.get('body').should('have.css', 'background-color', 'rgb(255, 255, 255)');
  });

  it('pressKey presses a button with Enter and with Space, and opens and closes a <details>', () => {
    visitSetup();
    addProbe(
      `<div id="${PROBE}"><button type="button">Count</button><details><summary>More</summary>Hi</details></div>`,
    );
    cy.get(`#${PROBE} button`).then(($button) => {
      $button.on('click', () => $button.attr('data-presses', Number($button.attr('data-presses') ?? 0) + 1));
      $button[0]?.focus();
    });
    cy.pressKey('Enter');
    cy.get(`#${PROBE} button`).should('have.attr', 'data-presses', '1');
    cy.pressKey('Space');
    cy.get(`#${PROBE} button`).should('have.attr', 'data-presses', '2');
    cy.get(`#${PROBE} summary`).then(($summary) => $summary[0]?.focus());
    cy.pressKey('Enter');
    cy.get(`#${PROBE} details`).should('have.attr', 'open');
    cy.pressKey('Space');
    cy.get(`#${PROBE} details`).should('not.have.attr', 'open');
  });

  it('tabThrough walks the first-run page: the skip link, three fields and the button, in order', () => {
    visitSetup();
    cy.tabThrough({ atLeast: 5 }).should('deep.equal', [
      'Skip to content',
      'Username',
      'Password',
      'Confirm password',
      'Create account',
    ]);
  });

  it('tabThrough fails a page with fewer stops than it expects', () => {
    visitSetup();
    cy.get('form').find('input, button').should('have.length', 4);
    expectFailure(['the focus left the page after 5 stops, before the 6 expected']);
    cy.tabThrough({ atLeast: 6 });
    failIfReached();
  });

  it('tabThrough fails a control without an accessible name', () => {
    visitSetup();
    addProbe(`<button id="${PROBE}" type="button"></button>`);
    cy.get(`#${PROBE}`).should('have.text', '');
    expectFailure(['stop 6 <button> "": no accessible name']);
    cy.tabThrough({ atLeast: 6 });
    failIfReached();
  });

  it('tabThrough fails a control that takes the focus off screen', () => {
    visitSetup();
    addProbe(`<a id="${PROBE}" href="#main" style="position: absolute; left: -9999px">Hidden away</a>`);
    cy.get(`#${PROBE}`).should('have.css', 'left', '-9999px');
    expectFailure(['stop 6 <a> "Hidden away": not visible on screen']);
    cy.tabThrough({ atLeast: 6 });
    failIfReached();
  });

  it('tabThrough fails a control without a focus indicator', () => {
    visitSetup();
    addProbe(`<button id="${PROBE}" type="button" style="outline: none">No ring</button>`);
    cy.get(`#${PROBE}`).should('have.css', 'outline-style', 'none');
    expectFailure(['stop 6 <button> "No ring": no focus indicator']);
    cy.tabThrough({ atLeast: 6 });
    failIfReached();
  });

  it('tabThrough fails a control whose only outline is transparent: it draws nothing a person can see (SW-A-17)', () => {
    visitSetup();
    addProbe(`<button id="${PROBE}" type="button" style="outline: 2px solid transparent">Invisible ring</button>`);
    // The outline has a style and a width: only its colour makes it no ring.
    cy.get(`#${PROBE}`)
      .should('have.css', 'outline-style', 'solid')
      .and('have.css', 'outline-width', '2px')
      .and('have.css', 'outline-color', 'rgba(0, 0, 0, 0)');
    expectFailure(['stop 6 <button> "Invisible ring": no focus indicator']);
    cy.tabThrough({ atLeast: 6 });
    failIfReached();
  });

  it('tabThrough fails a control that looks the same focused and unfocused', () => {
    visitSetup();
    addProbe(`<button id="${PROBE}" type="button" style="outline: 3px solid rgb(255, 0, 0)">Always ringed</button>`);
    cy.get(`#${PROBE}`).should('have.css', 'outline-color', 'rgb(255, 0, 0)');
    expectFailure(['stop 6 <button> "Always ringed": looks the same unfocused']);
    cy.tabThrough({ atLeast: 6 });
    failIfReached();
  });

  it('tabThrough fails a control Tab never reaches', () => {
    visitSetup();
    addProbe(`<button id="${PROBE}" type="button">Unreachable</button>`);
    // Whenever it gets the focus, the focus goes straight back to the form's button.
    cy.get(`#${PROBE}`)
      .should('be.visible')
      .then(($probe) => {
        const submit = $probe[0]?.ownerDocument.querySelector<HTMLButtonElement>('button[type=submit]');
        $probe[0]?.addEventListener('focus', () => submit?.focus());
      });
    expectFailure(['never reached: <button> "Unreachable"']);
    cy.tabThrough({ atLeast: 5 });
    failIfReached();
  });

  describe('the media emulation', () => {
    const REDUCE = '(prefers-reduced-motion: reduce)';
    /** What the browser says before any emulation, read at the start of the tests below. */
    let ownMotion: boolean | undefined;

    /** Reads the browser's own value, then emulates the opposite one: the change a restore must be seen to undo. */
    function emulateOpposite(): void {
      cy.window().then((win) => {
        ownMotion = win.matchMedia(REDUCE).matches;
      });
      cy.then(() => cy.emulateReducedMotion(ownMotion ? 'no-preference' : 'reduce'));
      cy.window().should((win) => expect(win.matchMedia(REDUCE).matches, 'emulated').to.equal(!ownMotion));
    }

    it('emulateReducedMotion changes the browser’s value, and restoreMotion gives its own back', () => {
      visitSetup();
      emulateOpposite();
      cy.restoreMotion();
      cy.window().should((win) => expect(win.matchMedia(REDUCE).matches, 'restored').to.equal(ownMotion));
    });

    // The afterEach in a11y.ts is untested by one test alone: these two are a pair. The first ends with
    // the opposite of the browser's own value emulated (so the clean-up is seen whichever it is, also on a
    // machine that asks for less motion), and the second asks the browser what it has once the afterEach has run.
    it('(1 of 2) ends with the opposite of the browser’s own reduced motion emulated', () => {
      visitSetup();
      emulateOpposite();
    });

    it('(2 of 2) starts on the browser’s own reduced motion: the afterEach cleared the emulation', () => {
      expect(ownMotion, 'read by the first test of the pair').to.be.a('boolean');
      visitSetup();
      cy.window().should((win) => expect(win.matchMedia(REDUCE).matches, 'after the afterEach').to.equal(ownMotion));
    });
  });
});
