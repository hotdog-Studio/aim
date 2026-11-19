import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime.js';
import type { ReactElement } from 'react';
import {
  FakeEventSource,
  holdStateFetches,
  installFakeEventSource,
  streamsOpened,
} from '../../cypress/support/fake-event-source.ts';
import { emptyState } from '../hooks/applyEvent.ts';
import { EventsProvider } from '../hooks/EventsProvider.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';
import { TopBar, sectionOf } from './TopBar.tsx';

/** The four pills' words: how wide this machine's font stack sets them says which fonts it has. */
const REFERENCE_TEXT = 'Dashboard Jobs Cards Settings';

/**
 * REFERENCE_TEXT at 12 px in the body's font stack on the Windows dev box, where the stack resolves
 * to Segoe UI: 163.671875 px, measured by referenceWidth() on 2026-11-07. The Jenkins runner's
 * Debian fonts set it about 14 % wider (about 187 px, inferred from build #4's failures).
 */
const NARROW_REFERENCE_PX = 163.67;

/** REFERENCE_TEXT's width in px at the pills' phone size (12 px) in the body's font stack, measured off screen. */
function referenceWidth(): number {
  const span = document.createElement('span');
  span.textContent = REFERENCE_TEXT;
  span.style.cssText = 'position: absolute; visibility: hidden; white-space: nowrap; font-size: 12px;';
  document.body.append(span);
  const width = span.getBoundingClientRect().width;
  span.remove();
  return width;
}

/**
 * Whether this machine's fonts are wider than the dev box's by more than 3 %. The 85 % headroom and
 * the wider-font stand-ins below are the dev box's proxies for wider fonts (R507, R516): where the
 * fonts already are the wide stack (Jenkins), they would count the widening twice, so there the
 * stand-ins do not run and the local fonts must fit with a few pixels to spare instead (WIDE_FONTS_SLACK_PX).
 */
const WIDE_FONTS = referenceWidth() > NARROW_REFERENCE_PX * 1.03;

describe('sectionOf', () => {
  it('maps a path to its top-bar section', () => {
    const paths = ['/', '/jobs', '/jobs/12', '/cards', '/settings', '/jobsx', '/login', '/notifications', '/notifications/x', '/notificationsx', null];
    expect(paths.map((p) => sectionOf(p))).to.deep.equal([
      'dashboard',
      'jobs',
      'jobs',
      'cards',
      'settings',
      undefined,
      undefined,
      'notifications',
      'notifications',
      undefined,
      undefined,
    ]);
  });
});

describe('<TopBar>', () => {
  holdStateFetches(); // the session-touch count below is exact

  beforeEach(() => {
    cy.intercept('GET', '/api/state', { statusCode: 200, body: {} }).as('state');
  });

  afterEach(() => {
    cy.document().then((doc) => doc.head.querySelector('meta[name="aim-csrf"]')?.remove());
  });

  it('shows AIM, the four sections as pills with the active one filled and bold, and the user', () => {
    cy.mount(<TopBar username="admin" active="jobs" />);
    cy.contains('AIM');
    // The links alone, in order: no separators between them.
    cy.get('header nav a').should(($links) => {
      expect($links.toArray().map((a) => a.textContent)).to.deep.equal(['Dashboard', 'Jobs', 'Cards', 'Settings']);
    });
    cy.get('header nav span').should('not.exist');
    cy.contains('a', 'Jobs').should('have.attr', 'href', '/jobs').and('have.attr', 'aria-current', 'page');
    cy.contains('a', 'Jobs').should('have.class', 'bg-zinc-100').and('have.class', 'font-bold');
    for (const label of ['Dashboard', 'Cards', 'Settings']) {
      cy.contains('a', label).should('not.have.attr', 'aria-current');
      cy.contains('a', label).should('not.have.class', 'bg-zinc-100').and('not.have.class', 'font-bold');
    }
    cy.contains('a', 'Dashboard').should('have.attr', 'href', '/');
    cy.contains('a', 'Cards').should('have.attr', 'href', '/cards');
    cy.contains('a', 'Settings').should('have.attr', 'href', '/settings');
    cy.contains('admin');
    cy.contains('button', 'Log out');
  });

  it('hides the username and Log out when login is disabled', () => {
    cy.mount(<TopBar username="anonymous" active="jobs" loginDisabled />);
    cy.contains('anonymous').should('not.exist');
    cy.contains('button', 'Log out').should('not.exist');
    cy.contains('a', 'Settings');
  });

  // Design 6.4, D104: the app window is signed in with no user.
  it('shows no user name and no Log out in the app window (no username), but keeps the bell and the pills', () => {
    cy.mount(<TopBar username={null} active="jobs" />);
    cy.contains('button', 'Log out').should('not.exist');
    cy.get('header > div')
      .first()
      .children()
      .last()
      .children()
      .should(($items) => {
        expect($items.toArray().map((el) => el.textContent)).to.deep.equal(['Notifications']);
      });
    cy.contains('a', 'Settings');
  });

  it('holds the theme toggle inside the header, on a row under the line, after Log out', () => {
    cy.mount(
      <TopBar username="admin" active="jobs">
        <ThemeToggle />
      </TopBar>,
    );
    // Inside the banner landmark, so landmark navigation reaches it, and after Log out in the Tab order.
    cy.get('header button').should(($buttons) => {
      expect($buttons.toArray().map((b) => b.textContent)).to.deep.equal(['Log out', 'System', 'Light', 'Dark']);
    });
    cy.get('header > div').should('have.length', 2).first().should('have.class', 'border-b');
    cy.get('header > div').last().should('have.class', 'justify-end').children('fieldset').should('have.length', 1);
  });

  it('shows the camera-burst glyph beside AIM in the one blue, in place of the old square', () => {
    cy.mount(<TopBar username="admin" active="dashboard" />);
    cy.get('header > div > span').first().find('svg[aria-hidden="true"]').should('have.attr', 'viewBox', '0 0 24 24');
    cy.get('header > div > span').first().find('svg').should('have.class', 'text-blue-700');
    cy.get('header > div > span').first().find('.bg-blue-600').should('not.exist');
  });

  it('touches the session with one /api/state call on mount', () => {
    cy.mount(<TopBar username="admin" active="dashboard" />);
    // A page load is a person's action: this probe slides the session, so it carries no automatic marker (D60).
    cy.wait('@state').its('request.headers').should('not.have.property', 'x-aim-automatic');
    cy.get('@state.all').should('have.length', 1);
  });

  it('logs out with the page CSRF token and shows a failure inline', () => {
    cy.document().then((doc) => {
      const meta = doc.createElement('meta');
      meta.name = 'aim-csrf';
      meta.content = 'csrf-123';
      doc.head.appendChild(meta);
    });
    cy.intercept('POST', '/api/auth/logout', { statusCode: 403, body: { error: 'CSRF token mismatch' } }).as('logout');
    cy.mount(<TopBar username="admin" active="dashboard" />);
    cy.contains('button', 'Log out').click();
    cy.wait('@logout').its('request.headers').should('have.property', 'x-aim-csrf', 'csrf-123');
    cy.get('[role=alert]').should('have.text', 'CSRF token mismatch');
    cy.contains('button', 'Log out').should('be.enabled');
  });

  it('is an icon button named "Log out" by text, with a title and the logout glyph', () => {
    cy.mount(<TopBar username="admin" active="jobs" />);
    cy.contains('button', 'Log out').should('have.attr', 'title', 'Log out admin').and('not.have.attr', 'aria-label');
    cy.contains('button', 'Log out').find('.sr-only').should('have.text', 'Log out');
    cy.contains('button', 'Log out').find('svg[aria-hidden="true"]').should('have.attr', 'viewBox', '0 -960 960 960');
    cy.contains('button', 'Log out').invoke('text').should('equal', 'Log out');
  });

  it('is disabled and busy while the request is out, and enabled again after a failure', () => {
    cy.intercept('POST', '/api/auth/logout', {
      statusCode: 403,
      body: { error: 'CSRF token mismatch' },
      delay: 300,
    }).as('logout');
    cy.mount(<TopBar username="admin" active="dashboard" />);
    cy.contains('button', 'Log out').click();
    cy.contains('button', 'Log out').should('be.disabled').and('have.attr', 'aria-busy', 'true');
    cy.wait('@logout');
    cy.get('[role=alert]').should('have.text', 'CSRF token mismatch');
    cy.contains('button', 'Log out').should('be.enabled').and('not.have.attr', 'aria-busy');
  });
});

const BELL = 'header a[href="/notifications"]';

/** The top bar inside the tab's provider, as the app layout has it, on `pathname`. */
function mountInProvider(unread: number, pathname = '/jobs'): void {
  cy.mount(
    <PathnameContext.Provider value={pathname}>
      <EventsProvider initialUnread={unread}>
        <TopBar username="admin" />
      </EventsProvider>
    </PathnameContext.Provider>,
  );
}

const pill = () => cy.get(BELL).find('span[aria-hidden="true"]');

describe('<TopBar> bell', () => {
  installFakeEventSource();
  holdStateFetches();

  beforeEach(() => {
    cy.intercept('GET', '/api/state', { statusCode: 200, body: emptyState }).as('state');
  });

  it('is a link to the Notifications page, outside the four pills, with no count when mounted bare (R336)', () => {
    cy.mount(<TopBar username="admin" active="jobs" />);
    cy.get(BELL).should('have.length', 1).and('have.attr', 'href', '/notifications');
    cy.get(BELL).should('have.attr', 'title', 'Notifications').and('not.have.attr', 'aria-current');
    cy.get(BELL).find('.sr-only').should('have.text', 'Notifications');
    cy.get(BELL).find('svg[aria-hidden="true"]').should('have.attr', 'viewBox', '0 -960 960 960');
    pill().should('not.exist');
    cy.get('header nav').find('a[href="/notifications"]').should('not.exist');
  });

  it('shows the count in a red pill and names it "Notifications, 3 unread"', () => {
    mountInProvider(3);
    cy.get(BELL).find('.sr-only').should('have.text', 'Notifications, 3 unread');
    cy.get(BELL).should('have.attr', 'title', 'Notifications, 3 unread');
    pill().should('have.text', '3').and('have.class', 'bg-red-600').and('have.class', 'text-white');
    pill().should('have.class', 'rounded-full');
  });

  it('caps the pill at "99+" above 99 and keeps the full count in the name', () => {
    mountInProvider(99);
    pill().should('have.text', '99');
    mountInProvider(120);
    pill().should('have.text', '99+');
    cy.get(BELL).find('.sr-only').should('have.text', 'Notifications, 120 unread');
  });

  it('has no pill at zero', () => {
    mountInProvider(0);
    pill().should('not.exist');
    cy.get(BELL).find('.sr-only').should('have.text', 'Notifications');
  });

  it('follows the stream: a new entry raises the count, a read lowers it', () => {
    mountInProvider(0);
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    cy.then(() =>
      FakeEventSource.latest().emit({
        type: 'notification',
        notification: {
          id: 1,
          ts: '2026-11-06T10:00:00.000Z',
          event: 'job.finished',
          level: 'info',
          title: 'Card imported',
          body: '',
          read: false,
          deliveries: [],
        },
        unread: 4,
        update: false,
      }),
    );
    cy.get(BELL).find('.sr-only').should('have.text', 'Notifications, 4 unread');
    cy.then(() => FakeEventSource.latest().emit({ type: 'notifications_read', unread: 0 }));
    pill().should('not.exist');
  });

  it('is the current page on /notifications, filled and bold like a current section', () => {
    mountInProvider(2, '/notifications');
    cy.get(BELL).should('have.attr', 'aria-current', 'page').and('have.class', 'bg-zinc-100').and('have.class', 'font-bold');
    // None of the four pills is current there.
    cy.get('header nav a[aria-current]').should('not.exist');
  });

  it('is not current on other pages', () => {
    mountInProvider(2, '/jobs');
    cy.get(BELL).should('not.have.attr', 'aria-current');
    cy.contains('header nav a', 'Jobs').should('have.attr', 'aria-current', 'page');
  });

  it('stays when login is disabled (nothing to log out of, still notifications)', () => {
    cy.mount(<TopBar username="anonymous" active="jobs" loginDisabled />);
    cy.get(BELL).should('be.visible');
    cy.contains('button', 'Log out').should('not.exist');
  });

  it('puts the username, then the bell, then Log out, on the right', () => {
    cy.mount(<TopBar username="admin" active="jobs" />);
    cy.get('header > div')
      .first()
      .children()
      .last()
      .children()
      .should(($items) => {
        expect($items.toArray().map((el) => el.textContent)).to.deep.equal(['admin', 'Notifications', 'Log out']);
      });
  });

  it('is at least 24 by 24 pixels, as Log out is', () => {
    mountInProvider(120);
    for (const selector of [BELL, 'header button']) {
      cy.get(selector)
        .first()
        .should(($el) => {
          const box = $el[0]?.getBoundingClientRect();
          expect(box?.width, `${selector} width`).to.be.at.least(24);
          expect(box?.height, `${selector} height`).to.be.at.least(24);
        });
    }
  });
});

const NAV = 'header nav';
const PILL = 'header nav a';
/** The row a box is on: its vertical centre (the bell is shorter than a pill, centred in the line). */
const centreOf = (box: DOMRect): number => box.top + box.height / 2;
/** Tab the real key `count` times, as a keyboard user does (Cypress's `.focus()` is only simulated), to the pill `label`. */
function tabTo(count: number, label: string): void {
  for (let i = 0; i < count; i++) cy.press(Cypress.Keyboard.Keys.TAB);
  cy.focused().should('have.text', label);
}
const tabToSettings = (): void => tabTo(4, 'Settings');
const rectOf = (selector: string) => cy.get(selector).first().then(($el) => $el[0]!.getBoundingClientRect());
/** The bar in the app's own column (`app/(app)/layout.tsx`: `mx-auto max-w-5xl px-4`, 32 px of gutter), as every phone case mounts it. */
const inColumn = (bar: ReactElement): ReactElement => <div className="mx-auto max-w-5xl px-4">{bar}</div>;

/** The phone widths of the owner's Android, each with login on and off (off has no username and no Log out). */
const PHONES: ReadonlyArray<readonly [number, number]> = [
  [360, 740],
  [412, 915],
];

describe('<TopBar> on a phone', () => {
  beforeEach(() => {
    cy.intercept('GET', '/api/state', { statusCode: 200, body: {} });
  });

  for (const [width, height] of PHONES) {
    for (const loginDisabled of [false, true]) {
      describe(`${width} px wide, login ${loginDisabled ? 'disabled' : 'enabled'}`, () => {
        beforeEach(() => {
          cy.viewport(width, height);
          cy.mount(inColumn(<TopBar username="admin" active="jobs" loginDisabled={loginDisabled} />));
        });

        it("keeps the bell on the nav pills' row", () => {
          rectOf(PILL).then((pillBox) => {
            rectOf(BELL).should((bellBox) => {
              expect(Math.abs(centreOf(bellBox) - centreOf(pillBox))).to.be.at.most(1);
            });
          });
        });

        it('keeps the bell to the right of the nav', () => {
          rectOf(NAV).then((navBox) => {
            rectOf(BELL).should((bellBox) => {
              expect(bellBox.left).to.be.at.least(navBox.right);
            });
          });
        });

        it('keeps the four pills on one row', () => {
          cy.get(PILL).should(($links) => {
            const tops = $links.toArray().map((a) => Math.round(a.getBoundingClientRect().top));
            expect(new Set(tops).size).to.equal(1);
          });
        });

        it('keeps the bell on screen, never past the right edge', () => {
          rectOf(BELL).should((bellBox) => {
            expect(bellBox.right).to.be.at.most(width);
          });
        });

        it('does not make the page scroll sideways', () => {
          cy.document().should((doc) => {
            expect(doc.documentElement.scrollWidth).to.be.at.most(doc.documentElement.clientWidth);
          });
        });

        if (loginDisabled) return;

        it("keeps Log out on the pills' row", () => {
          rectOf(PILL).then((pillBox) => {
            rectOf('header button').should((buttonBox) => {
              expect(Math.abs(centreOf(buttonBox) - centreOf(pillBox))).to.be.at.most(1);
            });
          });
        });

        it('keeps Log out to the right of the bell', () => {
          rectOf(BELL).then((bellBox) => {
            rectOf('header button').should((buttonBox) => {
              expect(buttonBox.left).to.be.at.least(bellBox.right);
            });
          });
        });

        it('hides the username below sm', () => {
          cy.contains('header span', 'admin').should('not.be.visible');
        });

        it("carries the username in Log out's title", () => {
          cy.get('header button').should('have.attr', 'title', 'Log out admin');
        });

        it('keeps Log out named "Log out" by its text', () => {
          cy.get('header button').invoke('text').should('equal', 'Log out');
        });
      });
    }
  }

  // 360 px fits with login on, with room to spare; at 260 and 220 the last pill is clipped or hidden, so the nav must scroll.
  for (const width of [360, 260, 220]) {
    describe(`at ${width} px with login enabled`, () => {
      beforeEach(() => {
        cy.viewport(width, 740);
        cy.mount(inColumn(<TopBar username="admin" active="dashboard" />));
      });

      if (width < 300) {
        it('scrolls the nav sideways inside its box', () => {
          cy.get(NAV).should(($nav) => {
            expect($nav[0]!.scrollWidth).to.be.greaterThan($nav[0]!.clientWidth);
          });
        });
      }

      it("scrolls a focused pill into the nav's box", () => {
        tabToSettings();
        cy.contains(PILL, 'Settings').should(($link) => {
          const box = $link[0]!.getBoundingClientRect();
          const navBox = $link.closest('nav')[0]!.getBoundingClientRect();
          expect(box.left, 'left').to.be.at.least(navBox.left - 1);
          expect(box.right, 'right').to.be.at.most(navBox.right + 1);
        });
      });

      it("keeps the bell on the pills' row once the nav has scrolled", () => {
        tabToSettings();
        rectOf(PILL).then((pillBox) => {
          rectOf(BELL).should((bellBox) => {
            expect(Math.abs(centreOf(bellBox) - centreOf(pillBox))).to.be.at.most(1);
          });
        });
      });

      it('keeps the bell to the right of the nav', () => {
        rectOf(NAV).then((navBox) => {
          rectOf(BELL).should((bellBox) => {
            expect(bellBox.left).to.be.at.least(navBox.right);
          });
        });
      });
    });
  }

  // 315: the username is bounded, so a long one is cut with an ellipsis and never pushes the nav to scroll.
  describe('at 640 px (sm) with a very long username', () => {
    const LONG = 'a-very-long-account-name-that-nobody-would-type@example.invalid';

    beforeEach(() => {
      cy.viewport(640, 740);
      cy.mount(inColumn(<TopBar username={LONG} active="dashboard" />));
    });

    it('shows the username cut to at most 160 px with an ellipsis', () => {
      cy.contains('header span', LONG).should(($name) => {
        expect($name.is(':visible')).to.equal(true);
        expect($name[0]!.getBoundingClientRect().width).to.be.at.most(160);
        expect(getComputedStyle($name[0]!).textOverflow).to.equal('ellipsis');
        expect($name[0]!.scrollWidth).to.be.greaterThan($name[0]!.clientWidth);
      });
    });

    it("keeps the whole name in Log out's title", () => {
      cy.get('header button').should('have.attr', 'title', `Log out ${LONG}`);
    });

    // Font-dependent (the pills' text sets the nav's width), so it is registered only where the measured reference string
    // says the fonts are the narrow stack (R516): on wide fonts the case is skipped, not a pass with no assertion (104).
    if (!WIDE_FONTS) {
      it('keeps the nav from scrolling on the narrow font stack', () => {
        cy.get(NAV).should(($nav) => {
          expect($nav[0]!.scrollWidth).to.be.at.most($nav[0]!.clientWidth);
        });
      });
    }
  });

  describe('at 1280 px', () => {
    it('shows the username beside the bell, as before', () => {
      cy.viewport(1280, 800);
      cy.mount(<TopBar username="admin" active="jobs" />);
      cy.contains('header span', 'admin').should('be.visible');
    });
  });

  // The nav is a scroll container, which clips an outline at its padding box: the end pills' focus
  // rings need room inside it.
  for (const width of [1280, 240]) {
    describe(`the end pills' focus rings at ${width} px`, () => {
      beforeEach(() => {
        cy.viewport(width, 740);
        cy.mount(inColumn(<TopBar username="admin" active="jobs" />));
      });

      it('leave the focused first pill 2 px inside the nav on its left', () => {
        tabTo(1, 'Dashboard');
        cy.focused().should(($link) => {
          const navBox = $link.closest('nav')[0]!.getBoundingClientRect();
          expect($link[0]!.getBoundingClientRect().left - navBox.left).to.be.at.least(2);
        });
      });

      it('leave the focused last pill 2 px inside the nav on its right', () => {
        tabToSettings();
        cy.focused().should(($link) => {
          const navBox = $link.closest('nav')[0]!.getBoundingClientRect();
          expect(navBox.right - $link[0]!.getBoundingClientRect().right).to.be.at.least(2);
        });
      });
    });
  }

  describe('the brand', () => {
    it('is the icon alone below sm, named "AIM" in text', () => {
      cy.viewport(375, 812);
      cy.mount(inColumn(<TopBar username="admin" active="jobs" />));
      cy.get('header > div > span').first().should(($brand) => {
        expect($brand[0]!.getBoundingClientRect().width, 'width').to.be.at.most(24);
        expect($brand.text(), 'text').to.equal('AIM');
      });
    });

    it('draws the camera-burst glyph: two bars and a landscape frame in a 24 unit box', () => {
      cy.viewport(375, 812);
      cy.mount(inColumn(<TopBar username="admin" active="jobs" />));
      cy.get('header > div > span').first().find('svg').should(($svg) => {
        expect($svg.attr('viewBox'), 'viewBox').to.equal('0 0 24 24');
        expect($svg.find('path').attr('d'), 'path').to.match(/^M1 5H3V19H1V5M5 5H7V19H5V5M22 5H10A1 1 0 0 0 9 6V18/);
      });
    });

    it('shows the AIM wordmark from sm up', () => {
      cy.viewport(1280, 800);
      cy.mount(<TopBar username="admin" active="jobs" />);
      cy.contains('header span', 'AIM').should('be.visible');
    });
  });

  describe('with a long Log out error at 360 px', () => {
    beforeEach(() => {
      cy.intercept('POST', '/api/auth/logout', { statusCode: 403, body: { error: `CSRF token mismatch ${'x'.repeat(300)}` } });
      cy.viewport(360, 740);
      cy.mount(inColumn(<TopBar username="admin" active="jobs" />));
      cy.contains('button', 'Log out').click();
      cy.get('[role=alert]').should('be.visible');
    });

    it("keeps the bell on the pills' row", () => {
      rectOf(PILL).then((pillBox) => {
        rectOf(BELL).should((bellBox) => {
          expect(Math.abs(centreOf(bellBox) - centreOf(pillBox))).to.be.at.most(1);
        });
      });
    });

    it('does not make the page scroll sideways', () => {
      cy.document().should((doc) => {
        expect(doc.documentElement.scrollWidth).to.be.at.most(doc.documentElement.clientWidth);
      });
    });

    it('keeps the whole message in the error\'s title', () => {
      cy.get('[role=alert]').should('have.attr', 'title').and('match', /x{300}$/);
    });
  });
});

/**
 * The local fonts, and on the narrow stack two stand-ins for a wider one (the Jenkins runner's
 * Linux fonts made the nav scroll where a Windows font fitted): the same bar with every pill and
 * the wordmark wider.
 */
const FONT_STACKS: ReadonlyArray<readonly [string, string]> = [
  ['the local fonts', ''],
  ...(WIDE_FONTS
    ? []
    : ([
        ['letter-spacing 0.1em', 'header nav a, header span { letter-spacing: 0.1em; }'],
        ['pills 115% larger', 'header nav a { zoom: 1.15; }'],
      ] as const)),
];

/**
 * The pixels a wide-font nav must leave unused in the room `roomForNav` reports. That room already counts the nav's
 * `-mx-1` margins (8 px in all), so the nav may not use a pixel more than the row gives it; 4 px of it stay spare, which
 * is what the old 98 % bound came to on a ~250 px room (about 5 px) less a pixel of rounding.
 *
 * The case is font-dependent, so it is gated by a MEASUREMENT, never by platform (R516): it is registered only where
 * `referenceWidth()` finds the pills' words more than 3 % wider than the dev box's 163.67 px (the Jenkins runner's fonts
 * measure about 187 px). Given that gate the slack is a tolerance, not a font width: `scrollWidth` and the room are
 * whole pixels, the pills' text widths fractional. It stays a pixel value because the rounding does not grow with the
 * font, and 4 px is proven on the wide fonts by the Sprint 15 branch's Jenkins builds (v1.15.0 to v1.15.4, all green).
 */
const WIDE_FONTS_SLACK_PX = 4;

/** What the row leaves the nav, from the mounted layout: the row less the brand, the right group and the gaps, plus the nav's negative margins. */
function roomForNav(nav: HTMLElement): number {
  const row = nav.parentElement!;
  const gap = Number.parseFloat(getComputedStyle(row).columnGap);
  const margins = Number.parseFloat(getComputedStyle(nav).marginLeft) + Number.parseFloat(getComputedStyle(nav).marginRight);
  const brand = row.children[0] as HTMLElement;
  const right = row.children[2] as HTMLElement;
  return row.clientWidth - brand.offsetWidth - right.offsetWidth - 2 * gap - margins;
}

/**
 * The worst case the e2e 08-mobile lane meets: an iPhone X's 375 px less a classic 15 px page
 * scrollbar is a 360 px viewport, and the app's column takes 32 px of gutter, so the bar is 328 px.
 */
const WORST_VIEWPORT = 360;

describe('<TopBar> in the worst case of the e2e 08-mobile lane: a 328 px bar, one unread', () => {
  installFakeEventSource();
  holdStateFetches();

  beforeEach(() => {
    cy.intercept('GET', '/api/state', { statusCode: 200, body: emptyState });
    cy.viewport(WORST_VIEWPORT, 812);
  });

  for (const loginDisabled of [false, true]) {
    for (const [name, css] of FONT_STACKS) {
      describe(`login ${loginDisabled ? 'disabled' : 'enabled'}, with ${name}`, () => {
        beforeEach(() => {
          // The dashboard, so the widest pill is the bold one; one unread, so the bell wears its pill.
          cy.mount(
            <PathnameContext.Provider value="/">
              <style>{css}</style>
              <EventsProvider initialUnread={1}>
                {inColumn(<TopBar username="admin" loginDisabled={loginDisabled} />)}
              </EventsProvider>
            </PathnameContext.Provider>,
          );
        });

        it('is a 328 px bar', () => {
          cy.get(NAV).should(($nav) => {
            expect($nav[0]!.parentElement!.clientWidth).to.equal(328);
          });
        });

        it('has every nav pill fully on screen', () => {
          cy.get(PILL).should(($links) => {
            const width = $links[0]!.ownerDocument.defaultView!.innerWidth;
            const edges = $links.toArray().map((a) => a.getBoundingClientRect());
            expect(edges.map((box) => box.left).filter((left) => left < 0)).to.deep.equal([]);
            expect(edges.map((box) => box.right).filter((right) => right > width)).to.deep.equal([]);
          });
        });

        it('does not make the page scroll sideways', () => {
          cy.document().should((doc) => {
            expect(doc.documentElement.scrollWidth).to.be.at.most(doc.documentElement.clientWidth);
          });
        });

        it('keeps every pill at least 24 px wide and tall', () => {
          cy.get(PILL).should(($links) => {
            const boxes = $links.toArray().map((a) => a.getBoundingClientRect());
            expect(Math.min(...boxes.map((box) => box.width)), 'narrowest').to.be.at.least(24);
            expect(Math.min(...boxes.map((box) => box.height)), 'shortest').to.be.at.least(24);
          });
        });

        if (css === '' && !WIDE_FONTS) {
          it('needs at most 85 % of the room the row leaves it, so a 15 % wider font still fits', () => {
            cy.get(NAV).should(($nav) => {
              expect($nav[0]!.scrollWidth).to.be.at.most(roomForNav($nav[0]!) * 0.85);
            });
          });
        }

        if (css === '' && WIDE_FONTS) {
          it(`needs at least ${WIDE_FONTS_SLACK_PX} px less than the room the row leaves it on these wide fonts`, () => {
            cy.get(NAV).should(($nav) => {
              const room = roomForNav($nav[0]!);
              const needs = $nav[0]!.scrollWidth;
              expect(
                needs,
                `the nav needs ${needs} px of the ${room} px the row leaves it: ${(room - needs).toFixed(1)} px to spare, ${WIDE_FONTS_SLACK_PX} px wanted`,
              ).to.be.at.most(room - WIDE_FONTS_SLACK_PX);
            });
          });
        }

        it('has every nav pill inside the nav, which needs no scrolling', () => {
          cy.get(NAV).should(($nav) => {
            expect($nav[0]!.scrollWidth).to.be.at.most($nav[0]!.clientWidth);
          });
        });

        // Brand and right group are icons, so this is the same on any font stack: the phone row's tight gaps leave the nav room (305).
        it('leaves the nav at least 240 px of the 328 px bar', () => {
          cy.get(NAV).should(($nav) => {
            expect(roomForNav($nav[0]!)).to.be.at.least(240);
          });
        });

        it("keeps the bell on the pills' row", () => {
          rectOf(PILL).then((pillBox) => {
            rectOf(BELL).should((bellBox) => {
              expect(Math.abs(centreOf(bellBox) - centreOf(pillBox))).to.be.at.most(1);
            });
          });
        });
      });
    }
  }
});

describe('<TopBar> bell on the 328 px bar with nothing unread', () => {
  installFakeEventSource();
  holdStateFetches();

  beforeEach(() => {
    cy.intercept('GET', '/api/state', { statusCode: 200, body: emptyState });
    cy.viewport(WORST_VIEWPORT, 812);
  });

  // The icon alone, no count pill: the phone's tightened pill padding must not take it under 24 px.
  it('is at least 24 by 24 pixels, as Log out is', () => {
    cy.mount(
      <PathnameContext.Provider value="/">
        <EventsProvider initialUnread={0}>{inColumn(<TopBar username="admin" />)}</EventsProvider>
      </PathnameContext.Provider>,
    );
    rectOf(BELL).should((bellBox) => {
      expect(bellBox.width, 'width').to.be.at.least(24);
      expect(bellBox.height, 'height').to.be.at.least(24);
    });
  });
});
