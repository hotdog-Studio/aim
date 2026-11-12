import { useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime.js';
import type { AimEvent } from '@aim/core/events';
import type { NotificationLevel, NotificationView } from '@aim/core/notifications';
import {
  FakeEventSource,
  holdStateFetches,
  installFakeEventSource,
  streamsOpened,
} from '../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../cypress/support/router.tsx';
import { emptyState } from '../hooks/applyEvent.ts';
import { EventsProvider, useUnreadCount } from '../hooks/EventsProvider.tsx';
import { INFO_HIDE_MS, Toasts } from './Toasts.tsx';

const READ = { method: 'POST', pathname: '/api/notifications/read' };
const REGION = '[data-toasts]';
const TOAST = `${REGION} [data-toast]`;
const POLITE = `${REGION} output[data-toasts-polite]`;
const ALERTS = `${REGION} [data-toasts-alerts]`;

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

function Page({ children }: Readonly<{ children?: ReactNode }>): ReactElement {
  return (
    <>
      <main id="main">
        <button>Page control</button>
        <output data-cy="unread">{useUnreadCount()}</output>
        {children}
      </main>
    </>
  );
}

function mountToasts(initialUnread = 0, pathname: string | null = '/', page: ReactNode = null): void {
  cy.mount(
    <WithRouter router={stubRouter()}>
      <PathnameContext.Provider value={pathname}>
        <EventsProvider initialUnread={initialUnread}>
          <Page>{page}</Page>
          <Toasts />
        </EventsProvider>
      </PathnameContext.Provider>
    </WithRouter>,
  );
}

/** A page that can go to another path, as following a link does: its button sets the pathname the toasts read. */
function mountNavigable(from: string, to: string): void {
  function Navigable(): ReactElement {
    const [pathname, setPathname] = useState(from);
    return (
      <WithRouter router={stubRouter()}>
        <PathnameContext.Provider value={pathname}>
          <EventsProvider initialUnread={0}>
            <Page>
              <button onClick={() => setPathname(to)}>Navigate</button>
            </Page>
            <Toasts />
          </EventsProvider>
        </PathnameContext.Provider>
      </WithRouter>
    );
  }
  cy.mount(<Navigable />);
}

const openStream = () => streamsOpened(1).then(() => FakeEventSource.latest().open());
const emit = (event: AimEvent) => cy.then(() => FakeEventSource.latest().emit(event));

/** Keeps a clicked link from leaving the component spec's page (the stub router has no pages to go to). */
const holdNavigation = () =>
  cy.get(`${TOAST} a`).then(($links) => {
    $links[0]?.addEventListener('click', (e) => e.preventDefault());
  });

/**
 * The pointer entering or leaving the toast, as the events React's onMouseEnter and onMouseLeave listen to.
 * Dispatched by hand: `trigger()` waits on timers, which the frozen clock holds.
 */
const pointer = (type: 'mouseover' | 'mouseout') =>
  cy.get(TOAST).then($toast => {
    $toast[0]?.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: null }));
  });

/**
 * What happened to the info toasts' 8 s timers since `fakeClock()` (ids of the faked setTimeout), in the order it
 * happened. `from` is where a clear came from, for the failure message only.
 */
type TimerEvent = { kind: 'start' | 'clear' | 'fire'; id: unknown; from?: string };
let infoLog: TimerEvent[] = [];

/**
 * Each started timer counts once, in the state it ended in: running, `cleared` (cleared before it fired) or `spent`
 * (cleared after it fired: React's cleanup after a toast hid itself cancels nothing). Only the events AFTER a timer's
 * start are its own: the faked clock numbers its timers from the same id in every test (the first is 1e12), so a clear
 * logged before the start (a stale cleanup of the previous test's page, or any other code clearing its own timer) is
 * not this timer's, and a second clear of the same id cancels nothing.
 */
function infoCounts(): { started: number; cleared: number; spent: number } {
  let started = 0;
  let cleared = 0;
  let spent = 0;
  infoLog.forEach((event, at) => {
    if (event.kind !== 'start') return;
    started += 1;
    const later = infoLog.slice(at + 1).filter((e) => e.id === event.id);
    if (!later.some((e) => e.kind === 'clear')) return;
    if (later.some((e) => e.kind === 'fire')) spent += 1;
    else cleared += 1;
  });
  return { started, cleared, spent };
}

/** A stack frame with the directories cut from inside its parentheses: `at fn (http://host/dir/file.js:1:2)` becomes `at fn (file.js:1:2)`. */
function shortFrame(frame: string): string {
  const trimmed = frame.trim();
  const open = trimmed.indexOf('(');
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return open >= 0 && slash > open ? trimmed.slice(0, open + 1) + trimmed.slice(slash + 1) : trimmed;
}

/** The log as text, for the message of a count that does not come right: who cleared which timer, in order. */
const describeInfoLog = (): string =>
  infoLog.map((e) => [e.kind, String(e.id), e.from ? '(' + e.from + ')' : ''].filter(Boolean).join(' ')).join('; ');

/**
 * A fake clock for timers only (the page's Date and the stub fetch are left alone), plus a log of the 8 s timers the
 * toasts start and clear. The toasts start and clear them in an effect after the render, which `cy.get(TOAST)` does not
 * wait for: a `cy.tick` that runs first moves the fake clock before the timer exists (R501: the timing cases wait on
 * the log, never on real time).
 */
function fakeClock(): void {
  cy.clock(Date.now(), ['setTimeout', 'clearTimeout']);
  cy.window({ log: false }).then((win) => {
    const log: TimerEvent[] = [];
    infoLog = log;
    const set = win.setTimeout;
    const clear = win.clearTimeout;
    win.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay !== INFO_HIDE_MS) return Reflect.apply(set, win, [handler, delay, ...args]);
      // The wrapper records the id as fired when the timer runs; the id exists only once `set` has returned.
      const timer: { id?: unknown } = {};
      const run: TimerHandler = (...handlerArgs: unknown[]) => {
        log.push({ kind: 'fire', id: timer.id });
        return typeof handler === 'function' ? handler(...handlerArgs) : undefined;
      };
      timer.id = Reflect.apply(set, win, [run, delay, ...args]);
      log.push({ kind: 'start', id: timer.id });
      return timer.id;
    }) as typeof win.setTimeout;
    win.clearTimeout = ((id?: number) => {
      const frames = (new Error('clear').stack ?? '').split('\n').slice(2, 4);
      log.push({ kind: 'clear', id, from: frames.map(shortFrame).join(' < ') });
      clear.call(win, id);
    }) as typeof win.clearTimeout;
  });
}

/**
 * Retries until the toasts have started `started` info timers, cleared `cleared` of them before they fired and cleared
 * `spent` after they fired, in all: the effect has run. A passive effect (and the one it triggers: a hover or focus
 * sets the stack's held state in an effect, and the clock stops in the next) runs after the paint, later under the
 * gate's load, so the window is 20 s (R501): a late effect is waited for, a wrong count never passes.
 */
const infoTimers = (started: number, cleared = 0, spent = 0) =>
  cy.wrap(null, { log: false, timeout: 20_000 }).should(() => {
    expect(infoCounts(), describeInfoLog()).to.deep.equal({ started, cleared, spent });
  });

describe('<Toasts>', () => {
  installFakeEventSource();
  holdStateFetches();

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
      cy.get(REGION).should('exist');
      cy.get(POLITE).should('be.empty');
      cy.get(ALERTS).should('be.empty');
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

    // formatDuration writes three forms ("51 s", "4 min 12 s", "1 h 02 min"); the span marks the duration alone, the text reads as the worker wrote it.
    for (const duration of ['51 s', '4 min 12 s', '1 h 02 min']) {
      it(`puts the duration "${duration}" of a body in a span of its own and leaves the text as it reads`, () => {
        mountToasts(0);
        openStream();
        emit(frame(entry(9, { body: `9 files (1.2 GB) in ${duration}.` })));
        cy.get(TOAST).find('p').should('contain.text', `9 files (1.2 GB) in ${duration}.`);
        cy.get(`${TOAST} p [data-volatile]`).should('have.length', 1).and('have.text', duration);
      });
    }

    it('marks nothing in a body that has no duration', () => {
      mountToasts(0);
      openStream();
      emit(frame(entry(9, { body: 'Immich is unreachable.' })));
      cy.get(TOAST).find('p').should('contain.text', 'Immich is unreachable.');
      cy.get(`${TOAST} [data-volatile]`).should('not.exist');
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

    it('clears the toasts on screen, and the "N more" line, when the user goes to the Notifications page', () => {
      mountNavigable('/', '/notifications');
      openStream();
      for (const id of [1, 2, 3, 4, 5]) emit(frame(entry(id), id));
      cy.get(TOAST).should('have.length', 3);
      cy.get('[data-toast-more]').should('contain.text', '2 more');
      cy.contains('button', 'Navigate').click();
      cy.get(TOAST).should('not.exist');
      cy.get('[data-toast-more]').should('not.exist');
      // Still on the page, a later entry raises none; the list shows it.
      emit(frame(entry(6), 6));
      cy.get('[data-cy=unread]').should('have.text', '6');
      cy.get(TOAST).should('not.exist');
    });

    it('keeps the toasts on screen when the user goes to another page', () => {
      mountNavigable('/', '/cards');
      openStream();
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
      cy.contains('button', 'Navigate').click();
      cy.get(TOAST).should('have.length', 1);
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
      // The polite live region is the stack's <output> (the native role "status"; Sonar S6819 asks for it
      // over role="status"), always mounted; an error toast is a role=alert above it, not inside it.
      cy.contains(POLITE + ' [data-toast]', 'Card 1 imported').should('not.have.attr', 'role');
      cy.contains(POLITE + ' [data-toast]', 'Card 2 imported');
      cy.contains(ALERTS + ' [data-toast]', 'Card 3 imported').should('have.attr', 'role', 'alert');
      cy.get(POLITE).find('[role=alert]').should('not.exist');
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

    it("marks the entry read when its link is middle-clicked, and leaves the browser to open the tab (item 25)", () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountToasts();
      openStream();
      emit(frame(entry(4)));
      let prevented: boolean | undefined;
      cy.document().then((doc) => {
        // Bubbling: this runs after the link's own handler.
        doc.addEventListener('auxclick', (e) => {
          prevented = e.defaultPrevented;
        });
      });
      cy.contains(`${TOAST} a`, 'View job').trigger('auxclick', { button: 1 });
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [4] });
      cy.get(TOAST).should('not.exist');
      cy.then(() => expect(prevented).to.equal(false));
    });

    it('does not mark the entry read on a right-button auxclick', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountToasts();
      openStream();
      emit(frame(entry(4)));
      cy.contains(`${TOAST} a`, 'View job').trigger('auxclick', { button: 2 });
      cy.get(TOAST).should('have.length', 1);
      cy.get('@read.all').should('have.length', 0);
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
      fakeClock();
    });

    it('hides an info toast after 8 seconds', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
      infoTimers(1);
      cy.tick(7_900);
      cy.get(TOAST).should('have.length', 1);
      cy.tick(200);
      cy.get(TOAST).should('not.exist');
    });

    it('does not hide it while the pointer is over it, and starts the 8 seconds again after', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      infoTimers(1);
      pointer('mouseover');
      infoTimers(1, 1);
      cy.tick(30_000);
      cy.get(TOAST).should('have.length', 1);
      pointer('mouseout');
      infoTimers(2, 1);
      cy.tick(7_900);
      cy.get(TOAST).should('have.length', 1);
      cy.tick(200);
      cy.get(TOAST).should('not.exist');
    });

    it('does not hide it while a control in it has the focus, and starts again once the focus leaves', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      infoTimers(1);
      cy.get(`${TOAST} a`).focus();
      infoTimers(1, 1);
      cy.tick(30_000);
      cy.get(TOAST).should('have.length', 1);
      cy.get(`${TOAST} a`).blur();
      infoTimers(2, 1);
      cy.tick(7_900);
      cy.get(TOAST).should('have.length', 1);
      cy.tick(200);
      cy.get(TOAST).should('not.exist');
    });

    it('keeps the pause while the focus moves between the link and Close', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      infoTimers(1);
      cy.get(`${TOAST} a`).focus();
      cy.get(`${TOAST} button`).focus();
      infoTimers(1, 1);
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

    // A toast collapsed into "N more" counts its 8 s from its arrival (item 27, R449 amended): a
    // warn toast on top keeps the stack full, and the oldest toast is the one that is collapsed.
    it('lets a collapsed info toast whose time is spent go without ever showing it', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1), 1)); // info: the oldest, collapsed once three newer toasts arrive
      [2, 3, 4].forEach((id) => emit(frame(entry(id, { level: 'warn' }), id)));
      cy.get(TOAST).should('have.length', 3);
      cy.get('[data-toast-more]').should('contain.text', '1 more');
      infoTimers(1);
      cy.tick(8_100);
      // Its time is up: it leaves the "N more" count too.
      cy.get('[data-toast-more]').should('not.exist');
      // The render that dropped it is done; its effect clears the spent id before the stack moves on.
      infoTimers(1, 0, 1);
      cy.contains(TOAST, 'Card 4 imported').contains('button', 'Close').click();
      // Card 1's 8 s ran out while it was collapsed: it does not take the freed place.
      cy.get(TOAST).should('have.length', 2);
      cy.contains(TOAST, 'Card 1 imported').should('not.exist');
      cy.get('[data-toast-more]').should('not.exist');
    });

    it('shows a collapsed info toast for what is left of its 8 s, counted from its arrival', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1), 1));
      cy.get(TOAST).should('have.length', 1);
      infoTimers(1); // its clock is running
      cy.tick(5_000);
      [2, 3, 4].forEach((id) => emit(frame(entry(id, { level: 'warn' }), id)));
      cy.get('[data-toast-more]').should('contain.text', '1 more');
      cy.contains(TOAST, 'Card 4 imported').contains('button', 'Close').click();
      cy.contains(TOAST, 'Card 1 imported').should('be.visible');
      // Neither the emits nor the Close restarted its clock: it is still the one timer from its arrival.
      infoTimers(1);
      cy.tick(2_800);
      cy.contains(TOAST, 'Card 1 imported').should('be.visible');
      cy.tick(300);
      cy.contains(TOAST, 'Card 1 imported').should('not.exist');
    });

    it('times each info toast from its own arrival', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
      infoTimers(1);
      cy.tick(5_000);
      emit(frame(entry(2), 2));
      cy.get(TOAST).should('have.length', 2);
      infoTimers(2);
      cy.tick(3_100);
      cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 2 imported');
      // The first toast's clock fired at 8 s, so the render that drops it clears a spent id (no pending timer is cleared):
      // that effect has run (and no clock was cleared and started anew, which would move the second toast's 8 s) before
      // the clock moves on (R572, 250).
      infoTimers(2, 0, 1);
      cy.tick(5_000);
      cy.get(TOAST).should('not.exist');
    });
  });

  describe('the live region', () => {
    it('is an <output> mounted from the start that the info and warn toasts arrive in, errors outside it', () => {
      mountToasts();
      openStream();
      cy.get(POLITE).should('be.empty').and('have.attr', 'aria-atomic', 'false').as('polite');
      emit(frame(entry(1, { level: 'info' })));
      emit(frame(entry(2, { level: 'warn' })));
      emit(frame(entry(3, { level: 'error' })));
      cy.get(TOAST).should('have.length', 3);
      // The same element that was there before the first toast, now holding the two polite ones.
      cy.get('@polite').should(($polite) => {
        expect($polite[0]?.isConnected, 'still mounted').to.equal(true);
        expect($polite.find('[data-toast]'), 'its toasts').to.have.length(2);
      });
      cy.get(POLITE).should('match', 'output').and('not.have.attr', 'role');
      cy.get(ALERTS).find('[data-toast]').should('have.length', 1).and('have.attr', 'role', 'alert');
      cy.get(POLITE).find('[role=alert]').should('not.exist');
      cy.get(ALERTS).closest('output').should('not.exist');
    });

    it('holds the "N more" line, so a growing count is announced too', () => {
      mountToasts();
      openStream();
      [1, 2, 3, 4].forEach((id) => emit(frame(entry(id, { level: 'warn' }), id)));
      cy.get(POLITE).find('[data-toast-more]').should('contain.text', '1 more');
    });
  });

  describe('the keyboard’s place when a toast is closed (WCAG 2.4.3)', () => {
    const closeOf = (title: string) => cy.contains(TOAST, title).contains('button', 'Close');

    /** Three warn toasts that stay: Card 3 on top, then 2, then 1. */
    function threeWarnings(): void {
      mountToasts();
      openStream();
      [1, 2, 3].forEach((id) => emit(frame(entry(id, { level: 'warn' }), id)));
      cy.get(TOAST).should('have.length', 3);
    }

    it("moves to the next toast's Close", () => {
      threeWarnings();
      closeOf('Card 2 imported').focus().click();
      cy.get(TOAST).should('have.length', 2);
      closeOf('Card 1 imported').should('have.focus');
    });

    it("moves to the last toast's Close when the last toast was closed", () => {
      threeWarnings();
      closeOf('Card 1 imported').focus().click();
      cy.get(TOAST).should('have.length', 2);
      closeOf('Card 2 imported').should('have.focus');
    });

    it('moves to the next toast when the top one is closed, across the error group above the polite one', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1, { level: 'warn' }), 1));
      emit(frame(entry(2, { level: 'error' }), 2));
      cy.get(TOAST).should('have.length', 2);
      closeOf('Card 2 imported').focus().click();
      cy.get(TOAST).should('have.length', 1);
      closeOf('Card 1 imported').should('have.focus');
    });

    it('falls back to the page’s main when the last toast closes, and leaves main out of the Tab order after', () => {
      mountToasts();
      openStream();
      emit(frame(entry(1, { level: 'error' })));
      cy.get(TOAST).should('have.length', 1);
      closeOf('Card 1 imported').focus().click();
      cy.get(TOAST).should('not.exist');
      cy.get('main#main').should('have.focus');
      cy.contains('button', 'Page control').focus();
      cy.get('main#main').should('not.have.attr', 'tabindex');
    });

    it('leaves the focus where it is when an info toast hides by its clock', () => {
      fakeClock();
      mountToasts();
      openStream();
      cy.contains('button', 'Page control').focus();
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
      infoTimers(1);
      cy.tick(8_100);
      cy.get(TOAST).should('not.exist');
      cy.contains('button', 'Page control').should('have.focus');
    });
  });

  describe('room to scroll a focused control clear of the stack (WCAG 2.4.11)', () => {
    const root = () => cy.get('html');

    it('appears with the first toast, grows with the stack and goes with the last', () => {
      mountToasts();
      openStream();
      root().should('not.have.attr', 'data-toasts-showing');
      emit(frame(entry(1, { level: 'warn' })));
      cy.get(TOAST).should('have.length', 1);
      root().should('have.attr', 'data-toasts-showing');
      root().should(($html) => {
        const win = $html[0]?.ownerDocument.defaultView as Window;
        const reserve = Number.parseFloat($html[0]?.style.getPropertyValue('--toasts-reserve') ?? '');
        const region = $html[0]?.ownerDocument.querySelector('[data-toasts]') as HTMLElement;
        // The stack's height, 16 px from the corner and a 16 px gap.
        expect(reserve).to.be.at.least(region.getBoundingClientRect().height + 32);
        expect(Number.parseFloat(win.getComputedStyle($html[0] as Element).scrollPaddingBottom)).to.equal(reserve);
        expect(Number.parseFloat(win.getComputedStyle($html[0]?.ownerDocument.body as Element).paddingBottom)).to.equal(reserve);
      });
      let one = 0;
      root().then(($html) => {
        one = Number.parseFloat($html[0]?.style.getPropertyValue('--toasts-reserve') ?? '');
      });
      emit(frame(entry(2, { level: 'warn' }), 2));
      cy.get(TOAST).should('have.length', 2);
      root().should(($html) => {
        expect(Number.parseFloat($html[0]?.style.getPropertyValue('--toasts-reserve') ?? '')).to.be.greaterThan(one);
      });
      cy.contains(TOAST, 'Card 2 imported').contains('button', 'Close').click();
      cy.contains(TOAST, 'Card 1 imported').contains('button', 'Close').click();
      cy.get(TOAST).should('not.exist');
      root().should('not.have.attr', 'data-toasts-showing');
      root().should(($html) => {
        const win = $html[0]?.ownerDocument.defaultView as Window;
        expect($html[0]?.style.getPropertyValue('--toasts-reserve')).to.equal('');
        expect(Number.parseFloat(win.getComputedStyle($html[0]?.ownerDocument.body as Element).paddingBottom)).to.equal(0);
      });
    });

    it('scrolls a focused last control of a long page to above the stack, not under it', () => {
      mountToasts(
        0,
        '/',
        <>
          <div style={{ height: 3000 }} />
          <button>Last control</button>
        </>,
      );
      openStream();
      emit(frame(entry(1, { level: 'error', body: 'A body long enough to take a line or two of the stack.' })));
      emit(frame(entry(2, { level: 'warn' }), 2));
      cy.get(TOAST).should('have.length', 2);
      cy.contains('button', 'Last control').focus();
      cy.contains('button', 'Last control').should(($button) => {
        const stack = $button[0]?.ownerDocument.querySelector('[data-toasts]') as HTMLElement;
        expect($button[0]?.getBoundingClientRect().bottom, 'the control ends above the stack').to.be.at.most(
          stack.getBoundingClientRect().top,
        );
      });
    });
  });

  // R484: on a viewport shorter than the stack a focused control cannot be scrolled clear of a
  // persistent toast, so up to 480 px of height one toast shows and the rest are "N more".
  describe('a short viewport (R484)', () => {
    const SHORT = [800, 400] as const;
    const TALL = [800, 800] as const;
    /**
     * Resizes the viewport while the toasts are shown and waits for the stack to follow, `count` toasts
     * on screen. The check reads the media query on every try: the test window is not drawn, and
     * it reports a change of the viewport to the page only once the query is read again.
     */
    const resize = (width: number, height: number, count: number) => {
      cy.viewport(width, height);
      cy.window().should((win) => {
        expect(win.matchMedia('(max-height: 480px)').matches).to.equal(height <= 480);
        expect(win.document.querySelectorAll(TOAST)).to.have.length(count);
      });
    };
    const reserve = () =>
      cy.get('html').then(($html) => Number.parseFloat($html[0]?.style.getPropertyValue('--toasts-reserve') ?? ''));

    it('shows one toast, the newest, and the rest as "N more" with the right count', () => {
      cy.viewport(...SHORT);
      mountToasts();
      openStream();
      for (const id of [1, 2, 3, 4]) emit(frame(entry(id, { level: 'warn' }), id));
      cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 4 imported');
      cy.contains(`${REGION} a`, '3 more').should('have.attr', 'href', '/notifications');
      emit(frame(entry(5, { level: 'error' }), 5));
      cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 5 imported');
      cy.contains(`${REGION} a`, '4 more');
    });

    it('shows no "N more" line for a single toast', () => {
      cy.viewport(...SHORT);
      mountToasts();
      openStream();
      emit(frame(entry(1)));
      cy.get(TOAST).should('have.length', 1);
      cy.get('[data-toast-more]').should('not.exist');
    });

    it('shows three on a tall viewport, as before', () => {
      cy.viewport(...TALL);
      mountToasts();
      openStream();
      for (const id of [1, 2, 3, 4]) emit(frame(entry(id, { level: 'warn' }), id));
      cy.get(TOAST).should('have.length', 3);
      cy.contains(`${REGION} a`, '1 more');
    });

    it('draws the line at 480 px: 480 is short, 481 is not', () => {
      cy.viewport(800, 481);
      mountToasts();
      openStream();
      for (const id of [1, 2]) emit(frame(entry(id, { level: 'warn' }), id));
      cy.get(TOAST).should('have.length', 2);
      resize(800, 480, 1);
      cy.get(TOAST).should('have.length', 1);
    });

    it('re-stacks when the viewport crosses the line while toasts are shown, either way', () => {
      cy.viewport(...TALL);
      mountToasts();
      openStream();
      for (const id of [1, 2, 3, 4]) emit(frame(entry(id, { level: 'warn' }), id));
      cy.get(TOAST).should('have.length', 3);
      resize(...SHORT, 1);
      cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 4 imported');
      cy.contains(`${REGION} a`, '3 more');
      resize(...TALL, 3);
      cy.get(TOAST).should('have.length', 3);
      cy.contains(`${REGION} a`, '1 more');
    });

    it('sizes the scroll room to the one toast shown', () => {
      cy.viewport(...TALL);
      mountToasts();
      openStream();
      for (const id of [1, 2, 3]) emit(frame(entry(id, { level: 'warn' }), id));
      cy.get(TOAST).should('have.length', 3);
      let three = 0;
      reserve().then((px) => {
        three = px;
      });
      resize(...SHORT, 1);
      cy.get('html').should(($html) => {
        const region = $html[0]?.ownerDocument.querySelector('[data-toasts]') as HTMLElement;
        const px = Number.parseFloat($html[0]?.style.getPropertyValue('--toasts-reserve') ?? '');
        expect(px).to.be.lessThan(three);
        expect(px).to.be.at.least(region.getBoundingClientRect().height + 32);
      });
    });

    it('scrolls a focused last control above the single toast, an error that stays until closed', () => {
      cy.viewport(...SHORT);
      mountToasts(
        0,
        '/',
        <>
          <div style={{ height: 3000 }} />
          <button>Last control</button>
        </>,
      );
      openStream();
      emit(frame(entry(1, { level: 'warn' })));
      emit(frame(entry(2, { level: 'error', body: 'A body long enough to take a line or two of the stack.' }), 2));
      cy.get(TOAST).should('have.length', 1);
      cy.contains('button', 'Last control').focus();
      cy.contains('button', 'Last control').should(($button) => {
        const stack = $button[0]?.ownerDocument.querySelector('[data-toasts]') as HTMLElement;
        expect($button[0]?.getBoundingClientRect().bottom, 'the control ends above the stack').to.be.at.most(
          stack.getBoundingClientRect().top,
        );
      });
    });

    it('closing the shown toast brings the next one up, and the focus goes to its Close', () => {
      cy.viewport(...SHORT);
      mountToasts();
      openStream();
      for (const id of [1, 2, 3]) emit(frame(entry(id, { level: 'warn' }), id));
      cy.contains(TOAST, 'Card 3 imported').contains('button', 'Close').click();
      cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 2 imported');
      cy.contains(`${REGION} a`, '1 more');
      cy.focused().should('have.text', 'Close Card 2 imported');
    });

    describe('time', () => {
      beforeEach(() => {
        fakeClock();
        cy.viewport(...SHORT);
      });

      it('hides the shown info toast after 8 seconds and leaves the others to the count', () => {
        mountToasts();
        openStream();
        emit(frame(entry(1, { level: 'warn' })));
        emit(frame(entry(2), 2));
        cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 2 imported');
        infoTimers(1);
        cy.tick(7_900);
        cy.get(TOAST).should('have.length', 1);
        cy.tick(200);
        cy.contains(TOAST, 'Card 2 imported').should('not.exist');
        cy.contains(TOAST, 'Card 1 imported').should('exist');
        cy.get('[data-toast-more]').should('not.exist');
      });

      it('does not hide the shown toast while the pointer is over it', () => {
        mountToasts();
        openStream();
        emit(frame(entry(1)));
        cy.get(TOAST).should('have.length', 1);
        infoTimers(1);
        pointer('mouseover');
        infoTimers(1, 1);
        cy.tick(20_000);
        cy.get(TOAST).should('have.length', 1);
        pointer('mouseout');
        infoTimers(2, 1);
        cy.tick(7_900);
        cy.get(TOAST).should('have.length', 1);
        cy.tick(200);
        cy.get(TOAST).should('not.exist');
      });

      it('counts a collapsed info toast from its arrival, and drops it from the count when its time is spent', () => {
        mountToasts();
        openStream();
        emit(frame(entry(1)));
        cy.get(TOAST).should('have.length', 1);
        infoTimers(1);
        cy.tick(5_000);
        emit(frame(entry(2, { level: 'warn' }), 2));
        cy.get('[data-toast-more]').should('contain.text', '1 more');
        infoTimers(1); // the collapse did not move its clock
        cy.tick(3_100);
        cy.get('[data-toast-more]').should('not.exist');
        cy.get(TOAST).should('have.length', 1).and('contain.text', 'Card 2 imported');
      });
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
