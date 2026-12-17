import type { AimEvent, NotificationsQuery, StateSnapshot } from '@aim/core/events';
import type { NotificationDelivery, NotificationView } from '@aim/core/notifications';
import {
  FakeEventSource,
  holdStateFetches,
  installFakeEventSource,
  streamsOpened,
} from '../../../cypress/support/fake-event-source.ts';
import { installBridge, removeBridge } from '../../../cypress/support/desktop-bridge.ts';
import { WithRouter, stubRouter } from '../../../cypress/support/router.tsx';
import { emptyState } from '../../hooks/applyEvent.ts';
import { EventsProvider } from '../../hooks/EventsProvider.tsx';
import { NotificationList } from './NotificationList.tsx';

const READ = { method: 'POST', pathname: '/api/notifications/read' };

const delivery = (patch: Partial<NotificationDelivery> = {}): NotificationDelivery => ({
  notifier_id: 'phone',
  name: 'Phone',
  type: 'ntfy',
  ok: true,
  ts: '2026-11-06T14:02:11.000Z',
  ...patch,
});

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

const query = (patch: Partial<NotificationsQuery> = {}): NotificationsQuery => ({
  show: 'all',
  page: 1,
  per_page: 50,
  ...patch,
});

const frame = (notification: NotificationView, update = false): AimEvent => ({
  type: 'notification',
  notification,
  unread: 1,
  update,
});

function mountList(items: NotificationView[], q: NotificationsQuery = query(), tz = 'UTC'): void {
  cy.mount(
    <WithRouter router={stubRouter()}>
      <EventsProvider initialUnread={items.filter((n) => !n.read).length}>
        <NotificationList items={items} query={q} tz={tz} />
      </EventsProvider>
    </WithRouter>,
  );
}

const emit = (event: AimEvent) => cy.then(() => FakeEventSource.latest().emit(event));
const openStream = () => streamsOpened(1).then(() => FakeEventSource.latest().open());

/** The list items, by the entry's title. */
const row = (title: string): string => `li:has(span.font-semibold:contains("${title}"))`;

/**
 * Says what `document.visibilityState` is and tells the page it changed. The specs of the list's other
 * behaviours run on a hidden document (the page marks nothing then), so a mark they click is the only one.
 */
const visibility = (state: 'visible' | 'hidden') =>
  cy.document().then((doc) => {
    Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => state });
    doc.dispatchEvent(new Event('visibilitychange'));
  });

/** Says whether the document has the focus (`document.hasFocus()`); with `true` the window is also told it got it, as the browser does when the focus comes back. */
const focus = (has: boolean) =>
  cy.window().then((win) => {
    Object.defineProperty(win.document, 'hasFocus', { configurable: true, value: () => has });
    if (has) win.dispatchEvent(new Event('focus'));
  });

/** Keeps a clicked link from leaving the component spec's page (the stub router has no pages to go to). */
const holdNavigation = () =>
  cy.get('a').then(($links) => {
    $links[0]?.addEventListener('click', (e) => e.preventDefault());
  });

describe('<NotificationList>', () => {
  installFakeEventSource();
  holdStateFetches();

  beforeEach(() => {
    visibility('hidden');
    cy.intercept('GET', '/api/state', { body: emptyState satisfies StateSnapshot });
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

  describe('an entry', () => {
    it('puts the duration in its body in a span of its own, the text unchanged', () => {
      mountList([entry(5, { body: '5 files (13.7 KB) in 2 min 05 s.' })]);
      cy.get(row('Card 5 imported')).find('p').should('contain.text', '5 files (13.7 KB) in 2 min 05 s.');
      cy.get(`${row('Card 5 imported')} p [data-volatile]`).should('have.length', 1).and('have.text', '2 min 05 s');
    });

    it('shows each level as a badge with its word, then title, body and the exact time', () => {
      mountList([
        entry(3, { level: 'error', title: 'Card C import failed', body: 'Device removed.' }),
        entry(2, { level: 'warn', title: 'Card B import partial' }),
        entry(1),
      ]);
      cy.get(`${row('Card C import failed')} [data-tone]`)
        .should('have.text', 'error')
        .and('have.attr', 'data-tone', 'fail');
      cy.get(`${row('Card B import partial')} [data-tone]`)
        .should('have.text', 'warn')
        .and('have.attr', 'data-tone', 'warn');
      cy.get(`${row('Card 1 imported')} [data-tone]`)
        .should('have.text', 'info')
        .and('have.attr', 'data-tone', 'info');
      cy.get(row('Card C import failed')).should('contain.text', 'Device removed.');
      cy.get(`${row('Card 1 imported')} time`)
        .first()
        .should('have.attr', 'datetime', '2026-11-06T14:02:00.000Z')
        .and('have.text', '2026-11-06 14:02')
        .and('have.class', 'font-mono');
      cy.get('ul.space-y-1 > li').should('have.length', 3);
    });

    it('shows the time in the zone it was given', () => {
      mountList([entry(1)], query(), 'Europe/Berlin');
      cy.get('time')
        .first()
        .should('have.text', '2026-11-06 15:02')
        .and('have.attr', 'datetime', '2026-11-06T14:02:00.000Z');
    });

    it('says how long ago it was once mounted', () => {
      cy.clock(Date.parse('2026-11-06T14:07:00.000Z'), ['Date']);
      mountList([entry(1)]);
      cy.get(row('Card 1 imported')).should('contain.text', '(5 min ago)');
    });

    it("starts one timer for every entry's age, not one per entry (item 26)", () => {
      cy.window().then((win) => {
        cy.spy(win, 'setInterval').as('interval');
      });
      mountList([entry(3), entry(2), entry(1)]);
      cy.get('li').should('have.length', 3).and('contain.text', ' ago)');
      cy.get('@interval').then((spy) => {
        const minutely = (spy as unknown as sinon.SinonSpy).getCalls().filter((call) => call.args[1] === 60_000);
        expect(minutely).to.have.length(1);
      });
    });

    it("moves every entry's age on with the minute clock", () => {
      cy.clock(Date.parse('2026-11-06T14:07:00.000Z'), ['Date', 'setInterval', 'clearInterval']);
      mountList([entry(3), entry(2), entry(1)]);
      cy.get('li').should('have.length', 3).and('contain.text', '(5 min ago)');
      cy.tick(60_000);
      cy.get('li').should('have.length', 3).and('contain.text', '(6 min ago)').and('not.contain.text', '(5 min ago)');
    });

    it('links to the job or the cards, and has no link when it has no href', () => {
      mountList([
        entry(3, { title: 'Card detected', event: 'card.detected', href: '/cards' }),
        entry(2, { title: 'Low disk', event: 'system.error', level: 'error', href: undefined }),
        entry(1),
      ]);
      cy.get(`${row('Card 1 imported')} a`)
        .should('have.attr', 'href', '/jobs/1')
        .and('contain.text', 'View job');
      cy.get(`${row('Card detected')} a`)
        .should('have.attr', 'href', '/cards')
        .and('contain.text', 'View cards');
      cy.get(`${row('Low disk')} a`).should('not.exist');
    });

    it('greys a read entry and offers Mark read only on an unread one', () => {
      mountList([entry(2, { read: true }), entry(1)]);
      cy.get(`${row('Card 2 imported')} span.font-semibold`).should('have.class', 'text-zinc-600');
      cy.get(`${row('Card 2 imported')} p`).should('have.class', 'text-zinc-600');
      cy.get(row('Card 2 imported')).contains('button', 'Mark read').should('not.exist');
      cy.get(`${row('Card 1 imported')} span.font-semibold`).should(
        'not.have.class',
        'text-zinc-600',
      );
      cy.get(row('Card 1 imported')).contains('button', 'Mark read').should('be.visible');
    });
  });

  describe('deliveries', () => {
    it('lists one line per instance behind "Deliveries", closed at first: sent, failed and sending', () => {
      mountList([
        entry(1, {
          deliveries: [
            delivery(),
            delivery({
              notifier_id: 'desk',
              name: 'Desk',
              type: 'webhook',
              ok: false,
              error: 'Timed out after 10 s',
              ts: '2026-11-06T14:02:21.000Z',
            }),
            delivery({
              notifier_id: 'gotify',
              name: 'Gotify',
              type: 'gotify',
              ok: null,
              ts: undefined,
            }),
          ],
        }),
      ]);
      cy.get('details').should('not.have.attr', 'open');
      cy.contains('summary', 'Deliveries').click();
      cy.get('details').should('have.attr', 'open');
      cy.get('details li').should('have.length', 3);
      cy.get('details li')
        .eq(0)
        .should('contain.text', 'Phone')
        .and('contain.text', 'ntfy')
        .and('contain.text', 'sent 14:02:11');
      cy.get('details li')
        .eq(0)
        .find('time')
        .should('have.attr', 'datetime', '2026-11-06T14:02:11.000Z')
        .and('have.class', 'font-mono');
      cy.get('details li')
        .eq(1)
        .should('contain.text', 'Desk')
        .and('contain.text', 'failed: Timed out after 10 s');
      cy.get('details li').eq(2).should('contain.text', 'Gotify').and('contain.text', 'sending…');
    });

    it('gives the date when a delivery happened on another day than the entry', () => {
      mountList([entry(1, { deliveries: [delivery({ ts: '2026-11-07T00:00:05.000Z' })] })]);
      cy.contains('summary', 'Deliveries').click();
      cy.get('details li').should('contain.text', 'sent 2026-11-07 00:00:05');
    });

    it('says "Shown here only" for an entry no instance took, with nothing to open', () => {
      mountList([entry(1)]);
      cy.contains('Shown here only').should('be.visible');
      cy.get('details').should('not.exist');
    });
  });

  describe('empty', () => {
    it('says "No unread notifications" on the Unread list', () => {
      mountList([], query({ show: 'unread' }));
      cy.contains('p', 'No unread notifications').should('be.visible');
      cy.contains('button', 'Mark all read').should('not.exist');
    });

    it('says "No notifications yet" on All', () => {
      mountList([], query({ show: 'all' }));
      cy.contains('p', 'No notifications yet').should('be.visible');
    });

    it('says "No matching notifications" when the event filter found none', () => {
      mountList([], query({ event: 'system.error' }));
      cy.contains('p', 'No matching notifications').should('be.visible');
    });
  });

  describe('marking read', () => {
    it('"Mark read" posts the entry id with the CSRF header, then greys the entry and drops the button', () => {
      cy.intercept(READ, { body: { unread: 1 } }).as('read');
      mountList([entry(2), entry(1)]);
      cy.get(row('Card 1 imported')).contains('button', 'Mark read').click();
      cy.wait('@read').then(({ request }) => {
        expect(request.headers['x-aim-csrf']).to.equal('csrf-token');
        expect(request.body).to.deep.equal({ ids: [1] });
      });
      cy.get(`${row('Card 1 imported')} span.font-semibold`).should('have.class', 'text-zinc-600');
      cy.get(row('Card 1 imported')).contains('button', 'Mark read').should('not.exist');
      cy.get(row('Card 2 imported')).contains('button', 'Mark read').should('exist');
    });

    it('shows a refusal and keeps the entry unread', () => {
      cy.intercept(READ, { statusCode: 503, body: { error: 'Import service restarting' } }).as(
        'read',
      );
      mountList([entry(1)]);
      cy.contains('button', 'Mark read').click();
      cy.wait('@read');
      cy.get('[role=alert]').should('contain.text', 'Import service restarting');
      cy.contains('button', 'Mark read').should('be.enabled');
    });

    it('"Mark all read" posts the newest id shown and greys every entry up to it', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(7), entry(5, { read: true }), entry(3)]);
      openStream();
      cy.contains('button', 'Mark all read').click();
      cy.wait('@read').then(({ request }) => {
        expect(request.headers['x-aim-csrf']).to.equal('csrf-token');
        expect(request.body).to.deep.equal({ up_to: 7 });
      });
      cy.get('span.font-semibold').should('have.length', 3).and('have.class', 'text-zinc-600');
      // The worker's answer reaches the bell as this frame; with nothing unread left the button goes.
      emit({ type: 'notifications_read', unread: 0 });
      cy.contains('button', 'Mark all read').should('not.exist');
      cy.contains('button', 'Mark read').should('not.exist');
    });

    it('"Mark all read" under an event filter posts the event with the newest id (C5-04, D11)', () => {
      cy.intercept(READ, { body: { unread: 5 } }).as('read');
      mountList(
        [entry(40, { event: 'job.problem' }), entry(12, { event: 'job.problem' })],
        query({ event: 'job.problem' }),
      );
      cy.contains('button', 'Mark all read').click();
      cy.wait('@read').its('request.body').should('deep.equal', { up_to: 40, event: 'job.problem' });
      cy.contains('button', 'Mark all read').should('not.exist');
    });

    it('"Mark all read" is not offered when everything shown is read', () => {
      mountList([entry(2, { read: true }), entry(1, { read: true })]);
      cy.contains('li', 'Card 2 imported').should('be.visible');
      cy.contains('button', 'Mark all read').should('not.exist');
    });

    it("following an entry's link marks it read", () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(4)]);
      holdNavigation();
      cy.contains('a', 'View job').click();
      cy.wait('@read')
        .its('request.body')
        .should('deep.equal', { ids: [4] });
      cy.get(`${row('Card 4 imported')} span.font-semibold`).should('have.class', 'text-zinc-600');
    });

    it("a middle-click on an entry's link marks it read and leaves the browser to open the tab (item 25)", () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(4)]);
      let prevented: boolean | undefined;
      cy.document().then((doc) => {
        // Bubbling: this runs after the link's own handler.
        doc.addEventListener('auxclick', (e) => {
          prevented = e.defaultPrevented;
        });
      });
      cy.contains('a', 'View job').trigger('auxclick', { button: 1 });
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [4] });
      cy.get(`${row('Card 4 imported')} span.font-semibold`).should('have.class', 'text-zinc-600');
      cy.then(() => expect(prevented).to.equal(false));
    });

    it('a second mark started while one is in flight keeps its own busy state when the first ends (item 24)', () => {
      const held = new Map<number, PromiseWithResolvers<void>>([
        [1, Promise.withResolvers<void>()],
        [2, Promise.withResolvers<void>()],
      ]);
      cy.intercept(READ, (req) => {
        const [id] = (req.body as { ids: number[] }).ids;
        return held.get(id!)!.promise.then(() => req.reply({ body: { unread: 1 } }));
      }).as('read');
      mountList([entry(2), entry(1)]);
      cy.get(row('Card 1 imported')).contains('button', 'Mark read').click();
      cy.get(row('Card 2 imported')).contains('button', 'Mark read').click();
      cy.get(row('Card 1 imported')).find('button[aria-busy=true]').should('exist');
      cy.get(row('Card 2 imported')).find('button[aria-busy=true]').should('exist');
      cy.then(() => held.get(1)!.resolve());
      cy.get(`${row('Card 1 imported')} span.font-semibold`).should('have.class', 'text-zinc-600');
      // The first answer must not clear the second's busy state.
      cy.get(row('Card 2 imported')).find('button[aria-busy=true]').should('exist');
      cy.then(() => held.get(2)!.resolve());
      cy.get(`${row('Card 2 imported')} span.font-semibold`).should('have.class', 'text-zinc-600');
      cy.get('button[aria-busy=true]').should('not.exist');
    });

    it('does not mark a read entry again when its link is followed', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(4, { read: true })]);
      holdNavigation();
      cy.contains('a', 'View job').click();
      cy.get('@read.all').should('have.length', 0);
    });
  });

  describe('opening the page reads what it shows', () => {
    beforeEach(() => {
      visibility('visible');
    });

    it('marks the unread entries it shows read, once, with the CSRF header, and leaves them looking as they did', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(3), entry(2, { read: true }), entry(1)]);
      cy.wait('@read').then(({ request }) => {
        expect(request.headers['x-aim-csrf']).to.equal('csrf-token');
        expect(request.body).to.deep.equal({ ids: [3, 1] });
      });
      // Not greyed: the person still sees the unread entry they came to read.
      cy.get(`${row('Card 3 imported')} span.font-semibold`).should('not.have.class', 'text-zinc-600');
      cy.get(row('Card 3 imported')).should('have.attr', 'data-read', 'false');
      cy.get(`${row('Card 1 imported')} span.font-semibold`).should('not.have.class', 'text-zinc-600');
      cy.get('@read.all').should('have.length', 1);
    });

    it('offers no Mark read for entries it has marked', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(2), entry(1)]);
      cy.wait('@read');
      cy.contains('button', 'Mark read').should('not.exist');
    });

    it('keeps "Mark all read" on page 1 while the bell counts, sends the newest id shown, and drops it when the count reaches 0', () => {
      cy.intercept(READ, { body: { unread: 3 } }).as('read');
      mountList([entry(2), entry(1)]);
      openStream();
      cy.wait('@read');
      // The marks on opening went through, but 3 more are unread elsewhere: the bell says so, and so does the button.
      emit({ type: 'notifications_read', unread: 3 });
      cy.contains('button', 'Mark all read').should('be.visible');
      cy.contains('button', 'Mark all read').click();
      cy.wait('@read').its('request.body').should('deep.equal', { up_to: 2 });
      cy.get('span.font-semibold').should('have.class', 'text-zinc-600');
      // Still counted: the button stays until the count says nothing is unread.
      cy.contains('button', 'Mark all read').should('be.visible');
      emit({ type: 'notifications_read', unread: 0 });
      cy.contains('button', 'Mark all read').should('not.exist');
    });

    it('offers no "Mark all read" once the bell counts nothing and every entry shown was marked', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(2), entry(1)]);
      openStream();
      cy.wait('@read');
      emit({ type: 'notifications_read', unread: 0 });
      cy.contains('button', 'Mark all read').should('not.exist');
    });

    it('offers "Mark all read" on page 2 and under an event filter only for an entry the list itself holds unread', () => {
      cy.intercept(READ, { body: { unread: 5 } }).as('read');
      mountList([entry(2), entry(1)], query({ page: 2 }));
      openStream();
      cy.wait('@read');
      emit({ type: 'notifications_read', unread: 5 });
      cy.contains('li', 'Card 2 imported').should('be.visible');
      cy.contains('button', 'Mark all read').should('not.exist');
    });

    it('offers "Mark all read" under an event filter only for an entry the list itself holds unread', () => {
      cy.intercept(READ, { body: { unread: 5 } }).as('read');
      mountList([entry(2), entry(1)], query({ event: 'job.finished' }));
      openStream();
      cy.wait('@read');
      emit({ type: 'notifications_read', unread: 5 });
      cy.contains('li', 'Card 2 imported').should('be.visible');
      cy.contains('button', 'Mark all read').should('not.exist');
    });

    it('sends nothing when everything shown is read, or nothing is shown', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(2, { read: true })]);
      cy.contains('li', 'Card 2 imported').should('be.visible');
      cy.get('@read.all').should('have.length', 0);
    });

    it('does not empty an Unread list under the reader', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(2), entry(1)], query({ show: 'unread' }));
      cy.wait('@read');
      cy.get('ul.space-y-1 > li').should('have.length', 2);
      cy.contains('No unread notifications').should('not.exist');
    });

    it('marks an entry that arrives live while the page is in view', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(1)]);
      openStream();
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [1] });
      emit(frame(entry(9)));
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [9] });
      cy.get(`${row('Card 9 imported')} span.font-semibold`).should('not.have.class', 'text-zinc-600');
      cy.get('@read.all').should('have.length', 2);
    });

    it('sends the mark for an entry that arrives live as an automatic request (it must not slide a session), and the marks on opening and on becoming seen as the person\'s', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      visibility('hidden');
      mountList([entry(1)]);
      openStream();
      visibility('visible');
      cy.wait('@read').its('request.headers').should('not.have.property', 'x-aim-automatic');
      emit(frame(entry(9)));
      cy.wait('@read').then(({ request }) => {
        expect(request.body).to.deep.equal({ ids: [9] });
        expect(request.headers['x-aim-automatic']).to.equal('1');
      });
    });

    it('marks an entry the event filter hides never: it is not in the list', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(1)], query({ event: 'job.finished' }));
      openStream();
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [1] });
      emit(frame(entry(2, { event: 'system.error', level: 'error', title: 'System error' })));
      emit(frame(entry(3)));
      cy.contains('li', 'Card 3 imported').should('be.visible');
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [3] });
      cy.contains('li', 'System error').should('not.exist');
      cy.get('@read.all').should('have.length', 2);
    });

    it('does not send an entry again when a delivery outcome changes the list', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      const sending = entry(2, { deliveries: [delivery({ ok: null, ts: undefined })] });
      mountList([sending]);
      openStream();
      cy.wait('@read');
      emit(frame({ ...sending, deliveries: [delivery()] }, true));
      cy.contains('summary', 'Deliveries').click();
      cy.get('details li').should('contain.text', 'sent 14:02:11');
      cy.get('@read.all').should('have.length', 1);
    });

    it('marks nothing while the document is hidden, and the entries shown when it is seen', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      visibility('hidden');
      mountList([entry(2), entry(1)]);
      openStream();
      emit(frame(entry(3)));
      cy.contains('li', 'Card 3 imported').should('be.visible');
      cy.get('@read.all').should('have.length', 0);
      cy.contains('button', 'Mark read').should('exist');
      visibility('visible');
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [3, 2, 1] });
      cy.get('@read.all').should('have.length', 1);
    });

    // The app's window is made with backgroundThrottling off, so a window hidden to the tray very likely still says `visible`: in the app, "seen" also needs the focus.
    describe('in the desktop app (the bridge is there)', () => {
      beforeEach(() => {
        installBridge();
      });

      afterEach(() => {
        removeBridge();
      });

      it('marks nothing while the window says visible but has no focus (hidden to the tray), and marks what it shows when the focus comes', () => {
        cy.intercept(READ, { body: { unread: 0 } }).as('read');
        focus(false);
        mountList([entry(2), entry(1)]);
        openStream();
        emit(frame(entry(3)));
        cy.contains('li', 'Card 3 imported').should('be.visible');
        cy.get('@read.all').should('have.length', 0);
        cy.contains('button', 'Mark read').should('exist');
        focus(true);
        cy.wait('@read').its('request.body').should('deep.equal', { ids: [3, 2, 1] });
        cy.get('@read.all').should('have.length', 1);
      });

      it('marks what it shows on opening when the window is in front: visible and focused', () => {
        cy.intercept(READ, { body: { unread: 0 } }).as('read');
        focus(true);
        mountList([entry(1)]);
        cy.wait('@read').its('request.body').should('deep.equal', { ids: [1] });
      });
    });

    it('in a browser tab the focus does not matter: a visible document marks what it shows, as it always did', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      focus(false);
      mountList([entry(1)]);
      cy.wait('@read').its('request.body').should('deep.equal', { ids: [1] });
    });

    it('leaves an entry unread, with its button, when the mark is refused, and says nothing', () => {
      cy.intercept(READ, { statusCode: 503, body: { error: 'Import service restarting' } }).as('read');
      mountList([entry(1)]);
      cy.wait('@read');
      cy.contains('button', 'Mark read').should('be.enabled');
      cy.contains('button', 'Mark all read').should('be.visible');
      cy.get('[role=alert]').should('not.exist');
      cy.get(`${row('Card 1 imported')} span.font-semibold`).should('not.have.class', 'text-zinc-600');
    });

    it('does not send an entry whose link is followed after it was marked on opening', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(4)]);
      cy.wait('@read');
      holdNavigation();
      cy.contains('a', 'View job').click();
      cy.get('@read.all').should('have.length', 1);
    });

    it('"Mark all read" stays for an entry whose mark did not go through, and greys the rest as asked', () => {
      cy.intercept(READ, (req) => {
        const body = req.body as { ids?: number[] };
        if (body.ids !== undefined) req.reply({ statusCode: 503, body: { error: 'down' } });
        else req.reply({ body: { unread: 0 } });
      }).as('read');
      mountList([entry(2), entry(1)]);
      cy.wait('@read');
      cy.contains('button', 'Mark all read').click();
      cy.wait('@read').its('request.body').should('deep.equal', { up_to: 2 });
      cy.get('span.font-semibold').should('have.class', 'text-zinc-600');
    });

    it('after a reconnect keeps an entry whose mark was answered while the list was being fetched', () => {
      const LIST = { method: 'GET', pathname: '/api/notifications' };
      const markAnswered = Promise.withResolvers<void>();
      const listAnswered = Promise.withResolvers<void>();
      cy.intercept(READ, (req) => markAnswered.promise.then(() => req.reply({ body: { unread: 0 } }))).as('read');
      cy.intercept(LIST, (req) => listAnswered.promise.then(() => req.reply({ body: { items: [], total: 0, page: 1, per_page: 50 } }))).as('list');
      mountList([entry(2), entry(1)], query({ show: 'unread' }));
      openStream();
      cy.then(() => FakeEventSource.latest().fail());
      streamsOpened(2).then(() => FakeEventSource.latest().open());
      // The list is asked for while the mark is still out; the mark is answered, then the list says the server holds nothing unread.
      cy.then(() => markAnswered.resolve());
      cy.wait('@read');
      cy.contains('button', 'Mark read').should('not.exist');
      cy.then(() => listAnswered.resolve());
      cy.wait('@list');
      cy.get('ul.space-y-1 > li').should('have.length', 2);
      cy.contains('No unread notifications').should('not.exist');
    });

    it('after a reconnect keeps the entries it marked on Unread, although the server holds none now', () => {
      const LIST = { method: 'GET', pathname: '/api/notifications' };
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      cy.intercept(LIST, { body: { items: [], total: 0, page: 1, per_page: 50 } }).as('list');
      mountList([entry(2), entry(1)], query({ show: 'unread' }));
      openStream();
      cy.wait('@read');
      cy.then(() => FakeEventSource.latest().fail());
      streamsOpened(2).then(() => FakeEventSource.latest().open());
      cy.wait('@list');
      cy.get('ul.space-y-1 > li').should('have.length', 2);
      cy.contains('No unread notifications').should('not.exist');
    });
  });

  describe('live', () => {
    it('puts a new entry on top of page 1 of All, without a reload', () => {
      mountList([entry(1)], query({ show: 'all' }));
      openStream();
      emit(frame(entry(2)));
      cy.get('ul.space-y-1 > li').should('have.length', 2);
      cy.get('ul.space-y-1 > li').first().should('contain.text', 'Card 2 imported');
    });

    it('keeps the list at the page size, dropping the oldest as a new entry arrives (decision 3)', () => {
      mountList([entry(3), entry(2), entry(1)], query({ show: 'all', per_page: 3 }));
      openStream();
      emit(frame(entry(4)));
      cy.get('ul.space-y-1 > li').should('have.length', 3);
      cy.get('ul.space-y-1 > li').first().should('contain.text', 'Card 4 imported');
      cy.contains('li', 'Card 1 imported').should('not.exist');
    });

    it('puts an unread entry on top of page 1 of Unread, and clears the empty text', () => {
      mountList([], query({ show: 'unread' }));
      openStream();
      cy.contains('No unread notifications').should('be.visible');
      emit(frame(entry(2)));
      cy.contains('li', 'Card 2 imported').should('be.visible');
      cy.contains('No unread notifications').should('not.exist');
    });

    it('sends the newest id shown for "Mark all read", an entry that arrived live included', () => {
      cy.intercept(READ, { body: { unread: 0 } }).as('read');
      mountList([entry(1)], query({ show: 'all' }));
      openStream();
      emit(frame(entry(9)));
      cy.contains('li', 'Card 9 imported').should('be.visible');
      cy.contains('button', 'Mark all read').click();
      cy.wait('@read').its('request.body').should('deep.equal', { up_to: 9 });
    });

    it('does not add an entry to page 2', () => {
      mountList([entry(1)], query({ page: 2 }));
      openStream();
      emit(frame(entry(2)));
      cy.get('ul.space-y-1 > li').should('have.length', 1);
      cy.contains('li', 'Card 2 imported').should('not.exist');
    });

    it('does not add an entry the event filter excludes, and adds one it matches', () => {
      mountList([entry(1)], query({ event: 'job.finished' }));
      openStream();
      emit(frame(entry(2, { event: 'system.error', level: 'error', title: 'System error' })));
      emit(frame(entry(3)));
      cy.contains('li', 'Card 3 imported').should('be.visible');
      cy.contains('li', 'System error').should('not.exist');
    });

    it('shows a delivery going from sending to sent when its outcome arrives', () => {
      const sending = entry(2, { deliveries: [delivery({ ok: null, ts: undefined })] });
      mountList([sending], query());
      openStream();
      cy.contains('summary', 'Deliveries').click();
      cy.get('details li').should('contain.text', 'sending…');
      emit(
        frame(
          { ...sending, deliveries: [delivery({ ok: true, ts: '2026-11-06T14:02:11.000Z' })] },
          true,
        ),
      );
      cy.get('details li')
        .should('contain.text', 'sent 14:02:11')
        .and('not.contain.text', 'sending…');
      cy.get('ul.space-y-1 > li').should('have.length', 1);
    });

    it("shows a new entry's pending deliveries at once", () => {
      mountList([], query());
      openStream();
      emit(frame(entry(2, { deliveries: [delivery({ ok: null, ts: undefined })] })));
      cy.contains('summary', 'Deliveries').click();
      cy.get('details li').should('contain.text', 'sending…');
    });

    describe('after the stream reconnects (Task 127b)', () => {
      const LIST = { method: 'GET', pathname: '/api/notifications' };
      const reconnect = () => {
        cy.then(() => FakeEventSource.latest().fail());
        streamsOpened(2).then(() => FakeEventSource.latest().open());
      };

      it('fetches its current query again and shows the answer, but not on the first open', () => {
        cy.intercept(LIST, {
          body: { items: [entry(5), entry(4, { read: true })], total: 2, page: 1, per_page: 50 },
        }).as('list');
        mountList([entry(1)], query({ show: 'all', event: 'job.finished' }));
        openStream();
        cy.contains('li', 'Card 1 imported').should('be.visible');
        cy.get('@list.all').should('have.length', 0);
        reconnect();
        cy.wait('@list').then(({ request }) => {
          expect(request.url).to.match(/\/api\/notifications\?show=all&event=job\.finished&page=1&per_page=50$/);
          // A reconnect's resync is the page's own, no person's: it must not slide the session (D60).
          expect(request.headers['x-aim-automatic']).to.equal('1');
        });
        cy.get('ul.space-y-1 > li').should('have.length', 2);
        cy.contains('li', 'Card 1 imported').should('not.exist');
        cy.get(`${row('Card 4 imported')} span.font-semibold`).should('have.class', 'text-zinc-600');
      });

      it('empties an Unread list that the server now holds nothing for (another tab read it all)', () => {
        cy.intercept(LIST, { body: { items: [], total: 0, page: 1, per_page: 50 } }).as('list');
        mountList([entry(2), entry(1)], query({ show: 'unread' }));
        openStream();
        cy.contains('li', 'Card 2 imported').should('be.visible');
        reconnect();
        cy.wait('@list');
        cy.contains('p', 'No unread notifications').should('be.visible');
        cy.get('li').should('not.exist');
      });

      it('keeps what it shows when the fetch fails', () => {
        cy.intercept(LIST, { statusCode: 503, body: { error: 'down' } }).as('list');
        mountList([entry(1)], query({ show: 'all' }));
        openStream();
        reconnect();
        cy.wait('@list');
        cy.contains('li', 'Card 1 imported').should('be.visible');
        cy.get('[role=alert]').should('not.exist');
      });
    });

    it('leaves the list as it is on a notifications_read frame (the bell counts it, the list greys by its own actions)', () => {
      mountList([entry(2), entry(1)]);
      openStream();
      emit({ type: 'notifications_read', unread: 0 });
      emit(frame(entry(3)));
      cy.contains('li', 'Card 3 imported').should('be.visible');
      cy.get('button').filter(':contains("Mark read")').should('have.length', 3);
    });
  });
});
