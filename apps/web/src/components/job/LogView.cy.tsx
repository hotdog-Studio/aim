import { FakeEventSource, installFakeEventSource, streamsOpened } from '../../../cypress/support/fake-event-source.ts';
import { emptyState } from '../../hooks/applyEvent.ts';
import type { JobLogEntry } from '../../server/queries.ts';
import { LogView } from './LogView.tsx';

const LOG = { method: 'GET', pathname: '/api/jobs/1/log' };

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

  it('says so when the job logged nothing, and shows a failed fetch inline', () => {
    cy.intercept(LOG, { body: [] });
    cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
    cy.contains('No log lines').should('be.visible');
    cy.intercept(LOG, { statusCode: 404, body: { error: 'Job not found' } });
    cy.mount(<LogView jobId={1} live={false} tz="UTC" />);
    cy.get('[role=alert]').should('contain.text', 'Job not found');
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

  describe('while the job is live', () => {
    it('shows this job’s streamed lines at once as pending, polls ?after= every 5 s and settles them', () => {
      cy.intercept('GET', '/api/state', { body: emptyState });
      cy.intercept(LOG, (req) => req.reply(req.query.after ? [suspicious, copied] : [scanning, suspicious])).as('log');
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(<LogView jobId={1} live tz="UTC" />);
      cy.wait('@log');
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
      cy.wait('@log').its('request.url').should('include', `after=${encodeURIComponent(suspicious.ts)}`);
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

    it('stops polling and closes the stream once the job is no longer live', () => {
      cy.intercept('GET', '/api/state', { body: emptyState });
      cy.intercept(LOG, { body: [scanning] }).as('log');
      cy.clock(Date.now(), ['setInterval', 'clearInterval']);
      cy.mount(<LogView jobId={1} live tz="UTC" />).then(({ rerender }) => {
        streamsOpened(1);
        cy.wait('@log');
        rerender(<LogView jobId={1} live={false} tz="UTC" />);
      });
      cy.wait('@log').its('request.url').should('not.include', 'after='); // the whole log, read once more
      cy.wrap(FakeEventSource).its('instances.0.closed').should('equal', true);
      spyFetch();
      cy.tick(20_000);
      cy.get('@fetch').should('not.have.been.called');
      cy.get('@log.all').should('have.length', 2);
    });
  });
});
