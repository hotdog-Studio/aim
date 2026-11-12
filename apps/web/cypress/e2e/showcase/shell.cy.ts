// Showcase: what every page shares (inventory rows 11-13, 15-18, 20, 105): the theme toggle, the bell, toasts and the two 404 pages.
// Rows 9 and 10 (the top bar in every look) are in every spec's pictures; row 19 (the tab icon) and row 21 are not shot (see the
// report). Row 26 (Service down) is produced by real outages: the stack's container is killed under the open page, or paused.
import type { Look } from '../../support/looks.ts';
import { addDemo, insert, prepare, seed, shoot } from '../../support/showcase.ts';

/** 640x400 (1280x800 at 200 % zoom), where a toast stack shows one toast. */
const ZOOM: readonly Look[] = [
  { viewport: 'zoom', scheme: 'light' },
  { viewport: 'zoom', scheme: 'dark' },
];
const BELL = 'header a[href="/notifications"]';

/** A flaky transform on photos: the first file it is given throws, so the job ends partial from a transform alone. */
function addFlaky(): void {
  addDemo('transforms', 'proxy', { id: 'flaky', type: 'flaky-transform', name: 'Flaky transform', apply_to: { kinds: ['photo'] }, config: {} });
}

describe('showcase: shell', () => {
  it('the theme toggle forced to Dark', () => {
    prepare('shell');
    cy.visit('/');
    cy.contains('button', /^Dark$/).click();
    cy.contains('button', /^Dark$/).should('have.attr', 'aria-pressed', 'true');
    shoot('shell/theme-forced-dark');
  });

  it('the bell with unread notifications', () => {
    prepare('shell');
    seed({ notifications: [{ count: 3, event: 'job.finished', read: false, title: 'A job finished', body: 'A seeded entry.' }] });
    cy.visit('/');
    cy.get(BELL).should('have.attr', 'title', 'Notifications, 3 unread');
    shoot('shell/bell-unread');
  });

  it('the bell at 99+', () => {
    prepare('shell');
    seed({ notifications: [{ count: 120, event: 'job.finished', read: false, title: 'A job finished', body: 'A seeded entry.' }] });
    cy.visit('/');
    cy.get(BELL).should('have.attr', 'title', 'Notifications, 120 unread');
    cy.get(BELL).should('contain.text', '99+');
    shoot('shell/bell-99-plus');
  });

  it('an info toast for a finished job', () => {
    prepare('shell');
    cy.visit('/');
    insert('basic');
    cy.contains('[data-toast]', 'basic imported', { timeout: 60_000 }).contains('[data-tone]', 'info').should('be.visible');
    shoot('shell/toast-info', { toasts: true, windowOnly: true });
  });

  it('a warn toast and an error toast, the error on top', () => {
    prepare('shell');
    addFlaky();
    cy.visit('/');
    insert('basic');
    cy.contains('[data-toast]', 'basic', { timeout: 60_000 }).contains('[data-tone]', 'warn').should('be.visible');
    insert('many');
    cy.contains('[data-toast]', 'many', { timeout: 120_000 }).should('be.visible');
    cy.contains('li', 'many').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 120_000 }).should('be.visible');
    shoot('shell/toast-warn', { toasts: true, windowOnly: true, blackout: ['[data-toast] p'] });
  });

  it('three toasts and "N more"', () => {
    prepare('shell', { general: { max_concurrent_jobs: 4 } });
    addFlaky();
    cy.visit('/');
    for (const card of ['basic', 'second-camera', 'noexif', 'many', 'dupes']) insert(card);
    for (const card of ['basic', 'second-camera', 'noexif', 'many', 'dupes']) cy.contains('li', card).contains('[data-tone="ok"]', 'Safe to remove', { timeout: 120_000 }).should('be.visible');
    cy.get('[data-toast-more]').should('be.visible');
    cy.get('[data-toast]').should('have.length', 3);
    shoot('shell/toasts-three-and-more', { toasts: true, windowOnly: true });
  });

  it('a short viewport: one toast and "N more"', () => {
    prepare('shell', { general: { max_concurrent_jobs: 4 } });
    addFlaky();
    cy.visit('/');
    for (const card of ['basic', 'second-camera', 'noexif', 'many', 'dupes']) insert(card);
    for (const card of ['basic', 'second-camera', 'noexif', 'many', 'dupes']) cy.contains('li', card).contains('[data-tone="ok"]', 'Safe to remove', { timeout: 120_000 }).should('be.visible');
    cy.viewport(640, 400);
    cy.get('[data-toast-more]').should('exist');
    cy.get('[data-toast]').should('have.length', 1);
    shoot('shell/toast-short-viewport', { toasts: true, windowOnly: true, blackout: ['[data-toast] p', '[data-toast-more]'], looks: ZOOM });
  });

  it('a page that does not exist', () => {
    prepare('shell');
    cy.visit('/no-such-page', { failOnStatusCode: false });
    cy.title().should('equal', 'Page not found · AIM');
    shoot('shell/not-found', { base: true });
  });

  it('a job id that is no job', () => {
    prepare('shell');
    cy.visit('/jobs/999999', { failOnStatusCode: false });
    cy.contains('p', 'No such job.').should('be.visible');
    shoot('shell/job-not-found', { base: true });
  });

  // The badge follows the page's event stream (Dashboard: `live.reached ? live.connected : serviceOk`). A killed worker ends the stream
  // at once (the browser sees the reset). A paused or frozen one leaves it open and silent; the hub takes 45 s without a frame (the
  // worker pings every 15 s) as a lost stream.
  describe('the service goes away', () => {
    // A failed test must not leave the stack dead or paused for the specs after it.
    afterEach(() => {
      cy.task('stackUnpause', undefined, { log: false });
      cy.task('restartStack', { timeoutMs: 120_000 }, { log: false, timeout: 130_000 });
    });

    /** Visits the dashboard with the page's EventSource recorded, so a spec can wait for the stream itself to be open. */
    function visitRecordingStreams(): void {
      cy.visit('/', {
        onBeforeLoad(win) {
          const Real = win.EventSource;
          const made: EventSource[] = [];
          (win as unknown as { __streams: EventSource[] }).__streams = made;
          class Recording extends Real {
            constructor(url: string | URL, init?: EventSourceInit) {
              super(url, init);
              made.push(this);
            }
          }
          win.EventSource = Recording;
        },
      });
    }

    /** The server renders "ok" before any stream exists: only an OPEN stream (readyState 1) makes the badge's "ok" the stream's own. */
    function streamOpen(): void {
      cy.window({ log: false }).should((win) => {
        const made = (win as unknown as { __streams?: EventSource[] }).__streams ?? [];
        expect(made.some((es) => es.readyState === 1), 'an open event stream').to.equal(true);
      });
      cy.contains('Service').find('[data-tone]').should('have.text', 'ok');
    }

    it('the status strip reads "Service down" once the worker is gone', () => {
      prepare('shell');
      visitRecordingStreams();
      streamOpen();
      cy.task('stackKill', undefined, { log: false });
      cy.contains('Service').find('[data-tone]').should('have.text', 'down').and('have.attr', 'data-tone', 'fail');
      shoot('shell/service-down');
    });

    it('the status strip reads "Service down" when the worker hangs and the stream goes silent', () => {
      prepare('shell');
      visitRecordingStreams();
      streamOpen();
      cy.task('stackPause', undefined, { log: false });
      // The hub's watchdog: 45 s without a frame; the page has no error to go by, the stream is open and quiet.
      cy.contains('Service').find('[data-tone]', { timeout: 60_000 }).should('have.text', 'down').and('have.attr', 'data-tone', 'fail');
      shoot('shell/service-hung');
    });
  });
});
