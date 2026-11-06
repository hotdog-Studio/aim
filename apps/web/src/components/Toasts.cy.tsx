import type { ReactElement } from 'react';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime.js';
import type { AimEvent } from '@aim/core/events';
import type { NotificationLevel, NotificationView } from '@aim/core/notifications';
import {
  FakeEventSource,
  installFakeEventSource,
  streamsOpened,
} from '../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../cypress/support/router.tsx';
import { emptyState } from '../hooks/applyEvent.ts';
import { EventsProvider, useUnreadCount } from '../hooks/EventsProvider.tsx';
import { Toasts } from './Toasts.tsx';

const READ = { method: 'POST', pathname: '/api/notifications/read' };
const REGION = '[data-toasts]';
const TOAST = `${REGION} [data-toast]`;

const entry = (id: number, patch: Partial<NotificationView> = {}): NotificationView => ({
  id,
  ts: '2026-11-06T14:02:00.000Z',
  event: 'job.finished',
  level: 'info',
  title: `Card ${id} imported`,
  body: `${id} files (1.2 GB) in 2 min.`,
  href: `/jobs/${id}`,
  read: false,
  deliveries: [],
  ...patch,
});

const frame = (notification: NotificationView, unread = 1, update = false): AimEvent => ({
  type: 'notification',
  notification,
  unread,
  update,
});

function Page(): ReactElement {
  return (
    <>
      <button>Page control</button>
      <output data-cy="unread">{useUnreadCount()}</output>
    </>
  );
}

function mountToasts(initialUnread = 0, pathname: string | null = '/'): void {
  cy.mount(
    <WithRouter router={stubRouter()}>
      <PathnameContext.Provider value={pathname}>
        <EventsProvider initialUnread={initialUnread}>
          <Page />
          <Toasts />
        </EventsProvider>
      </PathnameContext.Provider>
    </WithRouter>,
  );
}

const openStream = () => streamsOpened(1).then(() => FakeEventSource.latest().open());
const emit = (event: AimEvent) => cy.then(() => FakeEventSource.latest().emit(event));

/** Keeps a clicked link from leaving the component spec's page (the stub router has no pages to go to). */
const holdNavigation = () =>
  cy.get(`${TOAST} a`).then(($links) => {
    $links[0]?.addEventListener('click', (e) => e.preventDefault());
  });

describe('<Toasts>', () => {
  installFakeEventSource();

  beforeEach(() => {
    cy.intercept('GET', '/api/state', { body: emptyState });
    cy.document().then((doc) => {
      const meta = doc.createElement('meta');
      meta.name = 'aim-csrf';
      meta.content = 'csrf-token';
      doc.head.append(meta);
    });
  });

  afterEach(() => {
    cy.document().then((doc) => doc.head.querySelector('meta[name="aim-csrf"]')?.remove());
  });

  describe('which frames raise one', () => {
    it('keeps an empty region mounted from the start', () => {
      mountToasts();
      cy.get(REGION).should('exist').and('be.empty');
      cy.get(REGION)
        .should('have.class', 'fixed')
        .and('have.class', 'bottom-4')
        .and('have.class', 'right-4');
    });

    it('raises one toast for a live notification frame: the level, title, body, link and Close', () => {
      mountToasts(0);
      openStream();
      emit(frame(entry(7)));
      cy.get(TOAST).should('have.length', 1);
      cy.get(TOAST).within(() => {
        cy.get('[data-tone]').should('have.text', 'info');
        cy.contains('Card 7 imported');
        cy.contains('7 files (1.2 GB) in 2 min.');
        cy.contains('a', 'View job').should('have.attr', 'href', '/jobs/7');
        cy.contains('button', 'Close');
      });
    });

    it("raises none for a delivery's update of an entry, seen or not", () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
      emit(frame(entry(1), 1, true));
      emit(frame(entry(2), 2, true));
      emit({ type: 'notifications_read', unread: 0 });
      // Frames are handled in order: the toast of entry 3 arriving proves the ones before it were.
      emit(frame(entry(3), 1));
      cy.get(TOAST).should('have.length', 2);
      cy.get(TOAST).first().should('contain.text', 'Card 3 imported');
      cy.get(TOAST).last().should('contain.text', 'Card 1 imported');
    });

    it('raises one toast for a frame that arrives twice', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      emit(frame(entry(1)));
      emit(frame(entry(2)));
      cy.get(TOAST).should('have.length', 2);
    });

    it('raises none for entries already unread when the tab opened', () => {
      mountToasts(2);
      openStream();
      cy.get('[data-cy=unread]').should('have.text', '2');
      emit({ type: 'state', state: { ...emptyState, unread_notifications: 2 } });
      cy.get('[data-cy=unread]').should('have.text', '2');
      cy.get(TOAST).should('not.exist');
    });

    it('raises none on the Notifications page, where the list shows the entry itself', () => {
      mountToasts(0, '/notifications');
      openStream();
      emit(frame(entry(1)));
      cy.get('[data-cy=unread]').should('have.text', '1');
      cy.get(TOAST).should('not.exist');
    });

    it('ignores a frame of another type', () => {
      mountToasts();
      openStream();
      emit({ type: 'notifications_read', unread: 0 });
      emit({ type: 'device_removed', id: 'x' });
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
    });
  });

  describe('roles and look', () => {
    it('announces info and warn politely as status, error at once as alert', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1, { level: 'info' })));
      emit(frame(entry(2, { level: 'warn' })));
      emit(frame(entry(3, { level: 'error' })));
      cy.get(TOAST).should('have.length', 3);
      // <output> is the native role "status" (Sonar S6819 asks for it over role="status").
      cy.contains(TOAST, 'Card 1 imported').should('match', 'output').and('not.have.attr', 'role');
      cy.contains(TOAST, 'Card 2 imported').should('match', 'output');
      cy.contains(TOAST, 'Card 3 imported').should('match', 'div').and('have.attr', 'role', 'alert');
      // The level is a word, as well as a colour.
      cy.contains(TOAST, 'Card 3 imported').find('[data-tone]').should('have.text', 'error');
      cy.contains(TOAST, 'Card 2 imported').find('[data-tone]').should('have.text', 'warn');
    });

    it('is a bordered box in both schemes, with no shadow and no animation', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(TOAST)
        .should('have.class', 'border')
        .and('have.class', 'border-zinc-300')
        .and('have.class', 'dark:border-zinc-700')
        .and('have.class', 'bg-white')
        .and('have.class', 'dark:bg-zinc-900')
        .and('have.class', 'rounded-sm');
      cy.get(TOAST).should(($toast) => {
        const style = $toast[0]?.ownerDocument.defaultView?.getComputedStyle($toast[0]);
        expect(style?.boxShadow).to.equal('none');
        expect(style?.animationName).to.equal('none');
        expect(Number.parseFloat(style?.transitionDuration ?? '0')).to.equal(0);
      });
    });

    it('stacks the newest on top, at most three, the rest as "N more" linking to the page', () => {
      mountToasts();
      openStream();
      for (const id of [1, 2, 3, 4]) emit(frame(entry(id), id));
      cy.get(TOAST).should('have.length', 3);
      cy.get(TOAST).should(($toasts) => {
        expect($toasts.toArray().map((t) => t.textContent)).to.satisfy((texts: string[]) =>
          texts[0]?.includes('Card 4 imported') && texts[1]?.includes('Card 3') && texts[2]?.includes('Card 2'),
        );
      });
      cy.get(TOAST).first().then(($first) => {
        cy.get(TOAST).last().then(($last) => {
          expect($first[0]?.getBoundingClientRect().top, 'newest on top').to.be.lessThan(
            $last[0]?.getBoundingClientRect().top ?? 0,
          );
        });
      });
      cy.contains(`${REGION} a`, '1 more').should('have.attr', 'href', '/notifications');
      emit(frame(entry(5), 5));
      cy.contains(`${REGION} a`, '2 more');
    });

    it('fits a 320 px screen with a long title and an unbroken body', () => {
      cy.viewport(320, 600);
      mountToasts();
      openStream();
      emit(
        frame(
          entry(1, {
            title: 'A very long card name that goes on and on imported',
            body: `${'x'.repeat(120)}`,
            level: 'error',
          }),
        ),
      );
      cy.get(TOAST).should(($toast) => {
        const box = $toast[0]?.getBoundingClientRect();
        expect(box?.left).to.be.at.least(0);
        expect(box?.right).to.be.at.most(320);
      });
      cy.contains(`${TOAST} button`, 'Close').should(($close) => {
        const box = $close[0]?.getBoundingClientRect();
        expect(box?.right).to.be.at.most(320);
        expect(box?.height).to.be.at.least(24);
      });
    });
  });

  describe('closing and following', () => {
    it('hides a toast on Close and leaves the count alone', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountToasts();
      openStream();
      emit(frame(entry(1), 1));
      emit(frame(entry(2), 2));
      cy.get('[data-cy=unread]').should('have.text', '2');
      cy.contains(TOAST, 'Card 2 imported').contains('button', 'Close').click();
      cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 1 imported');
      cy.get('[data-cy=unread]').should('have.text', '2');
      cy.get('@read.all').should('have.length', 0);
    });

    it("marks the entry read when its link is followed, and drops the toast", () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountToasts();
      openStream();
      emit(frame(entry(4)));
      holdNavigation();
      cy.contains(`${TOAST} a`, 'View job').click();
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [4] });
      cy.get('@read').its('request.headers').should('have.property', 'x-aim-csrf', 'csrf-token');
      cy.get(TOAST).should('not.exist');
    });

    it('still drops the toast when marking the entry read fails', () => {
      cy.intercept(READ, { statusCode: 500, body: { error: 'down' } }).as('read');
      mountToasts();
      openStream();
      emit(frame(entry(4)));
      holdNavigation();
      cy.contains(`${TOAST} a`, 'View job').click();
      cy.wait('@read');
      cy.get(TOAST).should('not.exist');
    });

    it('gives a card event "View cards" and an entry without a link no link at all', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1, { event: 'card.detected', href: '/cards' })));
      emit(frame(entry(2, { event: 'system.error', href: undefined, level: 'error' })));
      cy.contains(TOAST, 'Card 1 imported').contains('a', 'View cards').should('have.attr', 'href', '/cards');
      cy.contains(TOAST, 'Card 2 imported').find('a').should('not.exist');
    });
  });

  describe('time', () => {
    beforeEach(() => {
      // Timers only: the page's Date and the stub fetch are left alone.
      cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
    });

    it('hides an info toast after 8 seconds', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
      cy.tick(7_900);
      cy.get(TOAST).should('have.length', 1);
      cy.tick(200);
      cy.get(TOAST).should('not.exist');
    });

    it('does not hide it while the pointer is over it, and starts the 8 seconds again after', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      // Forced: Cypress's actionability checks wait on timers, which the clock holds.
      cy.get(TOAST).trigger('mouseover', { force: true });
      cy.tick(30_000);
      cy.get(TOAST).should('have.length', 1);
      cy.get(TOAST).trigger('mouseout', { force: true });
      cy.tick(7_900);
      cy.get(TOAST).should('have.length', 1);
      cy.tick(200);
      cy.get(TOAST).should('not.exist');
    });

    it('does not hide it while a control in it has the focus, and starts again once the focus leaves', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(`${TOAST} a`).focus();
      cy.tick(30_000);
      cy.get(TOAST).should('have.length', 1);
      cy.get(`${TOAST} a`).blur();
      cy.tick(7_900);
      cy.get(TOAST).should('have.length', 1);
      cy.tick(200);
      cy.get(TOAST).should('not.exist');
    });

    it('keeps the pause while the focus moves between the link and Close', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(`${TOAST} a`).focus();
      cy.get(`${TOAST} button`).focus();
      cy.tick(30_000);
      cy.get(TOAST).should('have.length', 1);
    });

    it('keeps warn and error toasts until they are closed', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1, { level: 'warn' })));
      emit(frame(entry(2, { level: 'error' })));
      cy.get(TOAST).should('have.length', 2);
      cy.tick(120_000);
      cy.get(TOAST).should('have.length', 2);
      cy.contains(TOAST, 'Card 2 imported').contains('button', 'Close').click();
      cy.get(TOAST).should('have.length', 1);
    });

    it('times each info toast from its own arrival', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
      cy.tick(5_000);
      emit(frame(entry(2), 2));
      cy.get(TOAST).should('have.length', 2);
      cy.tick(3_100);
      cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 2 imported');
      cy.tick(5_000);
      cy.get(TOAST).should('not.exist');
    });
  });

  describe('focus', () => {
    it('never takes the focus when a toast appears', () => {
      mountToasts();
      openStream();
      cy.contains('button', 'Page control').focus();
      (['info', 'warn', 'error'] as NotificationLevel[]).forEach((level, i) => {
        emit(frame(entry(i + 1, { level })));
      });
      cy.get(TOAST).should('have.length.at.least', 1);
      cy.focused().should('have.text', 'Page control');
    });
  });
});
