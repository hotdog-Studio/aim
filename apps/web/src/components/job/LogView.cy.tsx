import { useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime.js';
import type { JobView } from '@aim/core/events';
import { FakeEventSource, holdStateFetches, installFakeEventSource, streamsOpened } from '../../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../../cypress/support/router.tsx';
import { emptyState } from '../../hooks/applyEvent.ts';
import type { JobLogEntry } from '../../server/queries.ts';
import { LogView } from './LogView.tsx';

const LOG = { method: 'GET', pathname: '/api/jobs/1/log' };

/** The job page's log as rendered under the App Router (a live log follows the event stream, which refreshes the page). */
function log(router: AppRouterInstance, live: boolean) {
  return (
    <WithRouter router={router}>
      <LogView jobId={1} live={live} tz="UTC" />
    </WithRouter>
  );
}

/**
 * The job page, live when it loaded. A refresh renders it again from the database, where the job
 * has ended by then, so its log is no longer live.
 */
function JobPage({ router }: Readonly<{ router: AppRouterInstance }>): ReactElement {
  const [live, setLive] = useState(true);
  const page = useMemo(
    () => ({
      ...router,
      refresh: () => {
        router.refresh();
        setLive(false);
      },
    }),
    [router],
  );
  return log(page, live);
}

const runningJob: JobView = {
  id: 1,
  volume_id: 'SONY-1',
  status: 'running',
  phase: 'copying',
  files_done: 1,
  files_total: 2,
  bytes_done: 0,
  bytes_total: 0,
  rate_bps: 0,
  eta_s: null,
  exporters: [],
};
/** The worker's state while job 1 runs: what `/api/state` answers a live job page. */
const stillRunning = { ...emptyState, jobs: [runningJob] };

/** Whether the log box is scrolled to its end. */
function atBottom($box: JQuery): boolean {
  const box = $box[0]!;
  return Math.abs(box.scrollTop + box.clientHeight - box.scrollHeight) <= 1;
}

/**
 * Where the log box stood at its last scroll event. The component learns where the box is only
 * from that event (onScroll), and the browser fires it at its next frame, not when the box moves:
 * a line committed in between is placed by where the box was before. A test that moves the box
 * waits for the event before it sends the next line (R202).
 */
interface Scrolls {
  atBottom?: boolean;
}

/**
 * The live log, with every scroll event in it recorded in `scrolls` from the first on, the box's own
 * first scroll to its end included. Scroll events do not bubble, so this listens in the capture
 * phase, in the same dispatch as the component's onScroll.
 */
function watchedLog(scrolls: Scrolls) {
  return (
    <div
      onScrollCapture={(e) => {
        scrolls.atBottom = atBottom(Cypress.$(e.target as HTMLElement));
      }}
    >
      {log(stubRouter(), true)}
    </div>
  );
}

/**
 * Spies on the page's fetch from here on. A poll calls fetch inside the timer callback, so the
 * spy has counted it when `cy.tick` returns; the intercept only sees the request later.
 */
function spyFetch(): void {
  cy.window().then((win) => {
    cy.spy(win, 'fetch').as('fetch');
  });
}

const scanning = { rowid: 1, job_id: 1, ts: '2026-10-27T18:42:10.000Z', level: 'info', line: 'Scanning DCIM' } satisfies JobLogEntry;
const suspicious = {
  rowid: 2,
  job_id: 1,
  ts: '2026-10-27T18:42:11.500Z',
  level: 'warn',
  line: '2 of 340 files have a suspicious or missing capture date',
} satisfies JobLogEntry;
const copied = { rowid: 3, job_id: 1, ts: '2026-10-27T18:42:12.000Z', level: 'info', line: 'Copied DSC04512.ARW' } satisfies JobLogEntry;

describe('<LogView>', () => {
  installFakeEventSource();
  holdStateFetches();

  it('renders the fetched lines in mono, in the container’s zone, with the download link', () => {
    cy.intercept(LOG, { body: [scanning, suspicious] }).as('log');
    cy.mount(<LogView jobId={1} live={false} tz="Europe/Berlin" />);
    cy.wait('@log').its('request.url').should('not.include', 'after=');
    cy.get('li').then((items) => {
      expect([...items].map((li) => li.textContent)).to.deep.equal([
        '2026-10-27 19:42:10 [info] Scanning DCIM',
        '2026-10-27 19:42:11 [warn] 2 of 340 files have a suspicious or missing capture date',
      ]);
    });
    cy.contains('li', 'Scanning DCIM').should('have.css', 'font-family').and('match', /monospace/);
    cy.contains('li', 'Scanning DCIM').parent().should('have.class', 'font-mono').and('have.class', 'whitespace-pre-wrap');
    cy.contains('a', 'Download log').should('have.attr', 'href', '/api/jobs/1/log?format=text');
  });

  it('neither streams nor polls when the job is not live', () => {
    cy.intercept(LOG, { body: [scanning] }).as('log');
    cy.clock(Date.now(), ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']);
    cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
    cy.wait('@log');
    spyFetch();
    cy.tick(20_000);
    cy.get('@fetch').should('not.have.been.called');
    cy.wrap(FakeEventSource).its('instances').should('have.length', 0);
  });

  it("reads another job's log plainly after a first one: a change of job is a person's navigation, not a re-read (D60)", () => {
    cy.intercept(LOG, { body: [scanning] }).as('log');
    cy.intercept({ method: 'GET', pathname: '/api/jobs/2/log' }, { body: [scanning] }).as('log2');
    cy.clock(Date.now(), ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']);
    const router = stubRouter();
    const show = (jobId: number) => (
      <WithRouter router={router}>
        <LogView jobId={jobId} live={false} tz="UTC" />
      </WithRouter>
    );
    cy.mount(show(1)).then(({ rerender }) => {
      cy.wait('@log').its('request.headers').should('not.have.property', 'x-aim-automatic');
      rerender(show(2));
    });
    cy.wait('@log2').its('request.headers').should('not.have.property', 'x-aim-automatic');
  });

  it('says so when the job logged nothing, and shows a failed fetch inline', () => {
    cy.intercept(LOG, { body: [] });
    cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
    cy.contains('No log lines').should('be.visible');
    cy.intercept(LOG, { statusCode: 500, body: { error: 'Database is locked' } });
    cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
    cy.get('[role=alert]').should('contain.text', 'Database is locked');
  });

  it('says in a plain sentence, not an alert, that a job removed while its page was open is gone', () => {
    cy.intercept(LOG, { statusCode: 404, body: { error: 'Job not found' } });
    cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
    cy.contains('This job is gone: a check that finds nothing new leaves no job.').should('be.visible');
    cy.get('[role=alert]').should('not.exist');
    cy.contains('Loading…').should('not.exist');
  });

  it('keeps the newest line in view', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ ...scanning, rowid: i + 1, line: `line ${i + 1}` }));
    cy.intercept(LOG, { body: many });
    cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
    cy.contains('li', 'line 200')
      .parents('[data-log]')
      .should(($box) => {
        const box = $box[0]!;
        expect(box.scrollHeight).to.be.greaterThan(box.clientHeight);
        expect(box.scrollTop + box.clientHeight).to.be.closeTo(box.scrollHeight, 1);
      });
  });

  // A long log scrolls inside its box, and the box holds nothing a keyboard can focus: without a Tab stop of its own it cannot be
  // scrolled without a mouse (axe's scrollable-region-focusable, serious; the showcase's job-page/reasons-read-error).
  describe('as a scroll box for keyboard users', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ ...scanning, rowid: i + 1, line: `line ${i + 1}` }));

    for (const scheme of ['light', 'dark'] as const) {
      it(`passes axe with a log long enough to scroll, ${scheme}`, () => {
        cy.intercept(LOG, { body: many });
        cy.emulateColorScheme(scheme);
        cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
        cy.contains('li', 'line 200');
        cy.get('[data-log]').should(($box) => expect($box[0]!.scrollHeight).to.be.greaterThan($box[0]!.clientHeight));
        cy.checkA11y();
      });
    }

    it('is a region named "Job log" and a Tab stop after the download link, with a visible focus ring', () => {
      cy.intercept(LOG, { body: many });
      cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
      cy.contains('li', 'line 200');
      cy.get('[data-log]').should('have.attr', 'role', 'region').and('have.attr', 'aria-label', 'Job log').and('have.attr', 'tabindex', '0');
      cy.tabThrough({ atLeast: 2 }).should('deep.equal', ['Download log', 'Job log']);
    });

    it('does not take the focus by itself, and keeps following the end of a log it is not focused on', () => {
      cy.intercept(LOG, { body: many });
      cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
      cy.contains('li', 'line 200').parents('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
      cy.get('[data-log]').should('not.have.focus');
      cy.focused().should('not.exist');
    });
  });

  describe('while the job is live', () => {
    it('shows this job’s streamed lines at once as pending, polls ?after= every 5 s and settles them', () => {
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, (req) => req.reply(req.query.after ? [suspicious, copied] : [scanning, suspicious])).as('log');
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(log(stubRouter(), true));
      // The page's first read is a person's load and slides the session; each poll is the timer's and does not (D60).
      cy.wait('@log').its('request.headers').should('not.have.property', 'x-aim-automatic');
      cy.get('li').should('have.length', 2);
      streamsOpened(1).then(() => {
        const es = FakeEventSource.latest();
        es.open();
        es.emit({ type: 'log', job_id: 1, ts: copied.ts, level: copied.level, line: copied.line });
        es.emit({ type: 'log', job_id: 2, ts: copied.ts, level: 'info', line: 'Another job' });
      });
      cy.contains('li', 'Copied DSC04512.ARW').should('have.attr', 'data-pending', 'true');
      cy.contains('Another job').should('not.exist');

      cy.tick(5000);
      // The cursor is the last stored line's ts; the poll's copy of that line is not shown twice.
      cy.wait('@log').then(({ request }) => {
        expect(request.url).to.include(`after=${encodeURIComponent(suspicious.ts)}`);
        expect(request.headers['x-aim-automatic']).to.equal('1');
      });
      cy.contains('li', 'Copied DSC04512.ARW').should('not.have.attr', 'data-pending');
      cy.get('li').then((items) => {
        expect([...items].map((li) => li.textContent)).to.deep.equal([
          '2026-10-27 18:42:10 [info] Scanning DCIM',
          '2026-10-27 18:42:11 [warn] 2 of 340 files have a suspicious or missing capture date',
          '2026-10-27 18:42:12 [info] Copied DSC04512.ARW',
        ]);
      });
      cy.tick(5000);
      cy.wait('@log').its('request.url').should('include', `after=${encodeURIComponent(copied.ts)}`);
      cy.get('li').should('have.length', 3);
    });

    it('re-reads the whole log without sliding the session when the job ends in an open tab (D60)', () => {
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, { body: [scanning] }).as('log');
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      const router = stubRouter();
      cy.mount(log(router, true)).then(({ rerender }) => {
        streamsOpened(1);
        // The page's own load: a person's, so it carries no marker.
        cy.wait('@log').its('request.headers').should('not.have.property', 'x-aim-automatic');
        rerender(log(router, false)); // the job ended: no person did anything
      });
      cy.wait('@log').then(({ request }) => {
        expect(request.url).to.not.include('after=');
        expect(request.headers['x-aim-automatic']).to.equal('1');
      });
    });

    it('stops polling and closes the stream once the job is no longer live', () => {
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, { body: [scanning] }).as('log');
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      const router = stubRouter();
      cy.mount(log(router, true)).then(({ rerender }) => {
        streamsOpened(1);
        cy.wait('@log');
        rerender(log(router, false));
      });
      cy.wait('@log').its('request.url').should('not.include', 'after='); // the whole log, read once more
      cy.wrap(FakeEventSource).its('instances.0.closed').should('equal', true);
      spyFetch();
      cy.tick(20_000);
      cy.get('@fetch').should('not.have.been.called');
      cy.get('@log.all').should('have.length', 2);
    });

    it('marks a streamed line that the stored log never gets as Live only', () => {
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, (req) => req.reply(req.query.after ? [scanning, copied] : [scanning])).as('log');
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(log(stubRouter(), true));
      cy.wait('@log');
      streamsOpened(1).then(() => {
        const es = FakeEventSource.latest();
        es.open();
        // A queue-level line: the worker sends it over the stream only, with no job_log row.
        es.emit({ type: 'log', job_id: 1, ts: '2026-10-27T18:42:11.000Z', level: 'error', line: 'Job queue error: database is locked' });
        es.emit({ type: 'log', job_id: 1, ts: copied.ts, level: copied.level, line: copied.line });
      });
      // Until a read has had the chance to bring them, both are just not stored yet.
      cy.contains('li', 'Job queue error').should('have.attr', 'data-pending', 'true').and('have.attr', 'title', 'Not stored yet');
      cy.contains('Live only').should('not.exist');
      cy.tick(5000);
      cy.wait('@log');
      cy.contains('li', 'Copied DSC04512.ARW').should('not.have.attr', 'data-pending');
      // The read sent after it came back without it: it is not in the stored log, so a reload loses it.
      cy.contains('li', 'Job queue error')
        .should('have.attr', 'data-pending', 'true')
        .and('have.class', 'text-zinc-500')
        .find('span:not([data-volatile])')
        .should('have.text', 'Live only');
      // The only other span is each line's time, which the showcase masks (SH-15).
      cy.get('li span:not([data-volatile])').should('have.length', 1);
    });

    it('scrolls to new lines only while the box is scrolled to the bottom', () => {
      const many = Array.from({ length: 200 }, (_, i) => ({ ...scanning, rowid: i + 1, line: `line ${i + 1}` }));
      const line = (text: string) => ({ type: 'log', job_id: 1, ts: '2026-10-27T18:43:00.000Z', level: 'info', line: text }) as const;
      const scrolls: Scrolls = {};
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, { body: many });
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(watchedLog(scrolls));
      streamsOpened(1).then(() => FakeEventSource.latest().open());
      cy.contains('li', 'line 200').parents('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
      // Someone reading older lines is not pulled down by a new one.
      cy.get('[data-log]').scrollTo('top');
      cy.wrap(scrolls).its('atBottom').should('equal', false);
      cy.then(() => FakeEventSource.latest().emit(line('new while reading')));
      cy.contains('li', 'new while reading');
      cy.get('[data-log]').should(($box) => expect($box[0]!.scrollTop).to.equal(0));
      // Back at the bottom, the next line is followed again.
      cy.get('[data-log]').scrollTo('bottom');
      cy.wrap(scrolls).its('atBottom').should('equal', true);
      cy.then(() => FakeEventSource.latest().emit(line('new at the bottom')));
      cy.contains('li', 'new at the bottom');
      cy.get('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
    });

    it('still follows new lines after the window shrinks while the box is at the bottom', () => {
      const many = Array.from({ length: 200 }, (_, i) => ({ ...scanning, rowid: i + 1, line: `line ${i + 1}` }));
      const line = (text: string) => ({ type: 'log', job_id: 1, ts: '2026-10-27T18:43:00.000Z', level: 'info', line: text }) as const;
      const scrolls: Scrolls = {};
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, { body: many });
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(watchedLog(scrolls));
      streamsOpened(1).then(() => FakeEventSource.latest().open());
      cy.contains('li', 'line 200').parents('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
      // The box's own scroll to its end reaches the component a frame later: shrink it before that and the event reads the smaller box.
      cy.wrap(scrolls).its('atBottom').should('equal', true);
      // A smaller window shrinks the box (max-h-[60vh]); the browser keeps its scrollTop, so the end is now below the fold.
      cy.get('[data-log]').invoke('prop', 'clientHeight').then((before) => {
        cy.viewport(1280, 400);
        cy.get('[data-log]').invoke('prop', 'clientHeight').should('be.lessThan', before);
      });
      cy.then(() => FakeEventSource.latest().emit(line('after the shrink')));
      cy.contains('li', 'after the shrink');
      cy.get('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
    });

    it('keeps following when a line and a shrink land in the same frame (R203)', () => {
      const many = Array.from({ length: 200 }, (_, i) => ({ ...scanning, rowid: i + 1, line: `line ${i + 1}` }));
      const line = (text: string) => ({ type: 'log', job_id: 1, ts: '2026-10-27T18:43:00.000Z', level: 'info', line: text }) as const;
      const scrolls: Scrolls = {};
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, { body: many });
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(watchedLog(scrolls));
      streamsOpened(1).then(() => FakeEventSource.latest().open());
      cy.contains('li', 'line 200').parents('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
      cy.wrap(scrolls).its('atBottom').should('equal', true);
      // The box shrinks right after the next line's commit: an observer of the list runs after React's
      // commit and the follow in its layout effect, before the browser's next frame sends that follow's
      // scroll event.
      cy.get('[data-log]').then(($box) => {
        const box = $box[0]!;
        const shrink = new MutationObserver(() => {
          shrink.disconnect();
          box.style.maxHeight = `${box.clientHeight / 2}px`;
        });
        shrink.observe(box.querySelector('ol')!, { childList: true });
        delete scrolls.atBottom;
        FakeEventSource.latest().emit(line('before the shrink'));
      });
      // The follow's own scroll event arrives in the smaller box, whose end is below the fold by then.
      cy.wrap(scrolls).its('atBottom').should('equal', false);
      cy.then(() => FakeEventSource.latest().emit(line('after the shrink')));
      cy.contains('li', 'after the shrink');
      cy.get('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
    });

    it('follows again once scrolled back to the bottom after a stored row took a streamed line’s place (R203)', () => {
      const many = Array.from({ length: 200 }, (_, i) => ({ ...scanning, rowid: i + 1, line: `line ${i + 1}` }));
      const ts = '2026-10-27T18:43:00.000Z';
      const stored = { ...scanning, rowid: 201, ts, line: 'stored later' } satisfies JobLogEntry;
      const line = (text: string) => ({ type: 'log', job_id: 1, ts, level: 'info', line: text }) as const;
      const scrolls: Scrolls = {};
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, (req) => req.reply(req.query.after ? [stored] : many));
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(watchedLog(scrolls));
      streamsOpened(1).then(() => FakeEventSource.latest().open());
      cy.contains('li', 'line 200').parents('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
      cy.wrap(scrolls).its('atBottom').should('equal', true);
      cy.then(() => {
        delete scrolls.atBottom;
        FakeEventSource.latest().emit(line('stored later'));
      });
      cy.contains('li', 'stored later').should('have.attr', 'data-pending', 'true');
      cy.wrap(scrolls).its('atBottom').should('equal', true); // the follow's scroll to it
      // The poll brings its row: the same line in the same place, so the follow finds the box where it
      // wants it and no scroll event comes of it.
      cy.tick(5000);
      cy.contains('li', 'stored later').should('not.have.attr', 'data-pending');
      cy.get('[data-log]').scrollTo('top');
      cy.wrap(scrolls).its('atBottom').should('equal', false);
      cy.get('[data-log]').scrollTo('bottom');
      cy.wrap(scrolls).its('atBottom').should('equal', true);
      cy.then(() => FakeEventSource.latest().emit(line('back at the bottom')));
      cy.contains('li', 'back at the bottom');
      cy.get('[data-log]').should(($box) => expect(atBottom($box)).to.equal(true));
    });

    it('refreshes the job page once this job leaves the live set, and not when another job does (R132)', () => {
      const other: JobView = { ...runningJob, id: 2, volume_id: 'GOPRO-1' };
      cy.intercept('GET', '/api/state', { body: stillRunning });
      cy.intercept(LOG, { body: [scanning] }).as('log');
      cy.mount(log(stubRouter(), true));
      cy.wait('@log');
      streamsOpened(1).then(() => {
        const es = FakeEventSource.latest();
        es.open();
        es.emit({ type: 'state', state: { ...emptyState, jobs: [runningJob, other] } });
      });
      cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: { ...other, status: 'success', files_done: 2 } }));
      cy.get('@refresh').should('not.have.been.called');
      cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: { ...runningJob, status: 'success', files_done: 2 } }));
      cy.get('@refresh').should('have.been.calledOnce'); // exactly once: job 2 did not count
    });

    it('refreshes once and stops polling when the job ended before the stream’s first frame (R132)', () => {
      cy.intercept('GET', '/api/state', { body: emptyState }).as('state'); // job 1 is no longer in the worker's hands
      cy.intercept(LOG, { body: [scanning] }).as('log');
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(<JobPage router={stubRouter()} />);
      cy.wait('@log');
      streamsOpened(1).then(() => FakeEventSource.latest().open());
      cy.wait('@state');
      cy.get('@refresh').should('have.been.calledOnce');
      // The page rendered again without a live log: the stream is closed and the whole log read once more.
      cy.wrap(FakeEventSource).its('instances.0.closed').should('equal', true);
      cy.wait('@log').its('request.url').should('not.include', 'after=');
      spyFetch();
      cy.tick(20_000);
      cy.get('@fetch').should('not.have.been.called');
      cy.get('@refresh').should('have.been.calledOnce');
      streamsOpened(1);
    });
  });
});
