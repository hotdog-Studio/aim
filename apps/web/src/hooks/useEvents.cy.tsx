import type { ReactElement } from 'react';
import type { JobView, StateSnapshot } from '@aim/core/events';
import { FakeEventSource, installFakeEventSource, streamsOpened } from '../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../cypress/support/router.tsx';
import { ProgressBar } from '../components/ui/ProgressBar.tsx';
import { emptyState } from './applyEvent.ts';
import { useEvents } from './useEvents.ts';

const job = (files_done: number): JobView => ({
  id: 7,
  volume_id: 'SONY-1',
  status: 'running',
  phase: 'copying',
  files_done,
  files_total: 340,
  bytes_done: 0,
  bytes_total: 0,
  rate_bps: 0,
  eta_s: null,
  exporters: [],
});
const withJob = (files_done: number): StateSnapshot => ({ ...emptyState, jobs: [job(files_done)] });

/** Renders what the hook returns: the connection flag and the first job's progress. */
function Harness({
  initial,
  onUnauthorized,
  onSnapshot,
}: Readonly<{ initial: StateSnapshot; onUnauthorized?: () => void; onSnapshot?: (applied: boolean) => void }>): ReactElement {
  const live = useEvents(initial, { onUnauthorized, onSnapshot });
  const first = live.jobs[0];
  return (
    <div>
      <output data-cy="connected">{live.connected ? 'connected' : 'disconnected'}</output>
      {first && <ProgressBar value={first.files_done} max={first.files_total} />}
    </div>
  );
}

/** Mounts the harness and opens its stream once the hook has created it. */
function mountAndOpen(
  initial: StateSnapshot,
  { onUnauthorized, onSnapshot }: { onUnauthorized?: () => void; onSnapshot?: (applied: boolean) => void } = {},
): void {
  cy.mount(
    <WithRouter router={stubRouter()}>
      <Harness initial={initial} onUnauthorized={onUnauthorized} onSnapshot={onSnapshot} />
    </WithRouter>,
  );
  streamsOpened(1).then(() => {
    expect(FakeEventSource.latest().url).to.equal('/api/events');
    FakeEventSource.latest().open();
  });
}

describe('useEvents', () => {
  installFakeEventSource();

  it('fetches /api/state once after the stream opens and applies it', () => {
    cy.intercept('GET', '/api/state', { body: withJob(20) }).as('state');
    mountAndOpen(withJob(10), { onSnapshot: cy.stub().as('snapshot') });
    cy.wait('@state');
    cy.get('progress').should('have.prop', 'value', 20);
    cy.get('@snapshot').should('have.been.calledOnceWithExactly', true);
    cy.get('[data-cy=connected]').should('have.text', 'connected');
    cy.get('@state.all').should('have.length', 1);
  });

  it('moves the progress bar on a job message', () => {
    cy.intercept('GET', '/api/state', { body: withJob(20) }).as('state');
    mountAndOpen(withJob(10));
    cy.wait('@state');
    cy.get('progress').should('have.prop', 'value', 20);
    cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: job(118) }));
    cy.get('progress').should('have.prop', 'value', 118).and('have.prop', 'max', 340);
  });

  it('after an error, reconnects and fetches /api/state again on the new open', () => {
    cy.intercept('GET', '/api/state', { body: withJob(20) }).as('state');
    mountAndOpen(withJob(10));
    cy.wait('@state');
    cy.then(() => FakeEventSource.latest().fail());
    cy.get('[data-cy=connected]').should('have.text', 'disconnected');
    // The error is followed by one session probe (the same URL), then a reconnect after the 1 s backoff.
    cy.wait('@state');
    streamsOpened(2).then((streams) => {
      expect(streams[0]?.closed).to.equal(true);
      FakeEventSource.latest().open();
    });
    cy.wait('@state');
    cy.get('@state.all').should('have.length', 3);
    cy.get('[data-cy=connected]').should('have.text', 'connected');
  });

  it('stops reconnecting and hands over to onUnauthorized when the session has expired', () => {
    cy.intercept('GET', '/api/state', { statusCode: 401, body: { error: 'Not signed in' } }).as('state');
    cy.clock();
    mountAndOpen(withJob(10), { onUnauthorized: cy.stub().as('unauthorized') });
    cy.wait('@state');
    cy.get('@unauthorized').should('not.have.been.called');
    cy.then(() => FakeEventSource.latest().fail());
    cy.wait('@state');
    cy.get('@unauthorized').should('have.been.calledOnce');
    cy.tick(30_000); // well past every backoff step
    streamsOpened(1);
  });

  it('ignores a late /api/state snapshot once a state frame has arrived', () => {
    cy.intercept('GET', '/api/state', { body: withJob(20), delay: 300 }).as('state');
    cy.mount(
      <WithRouter router={stubRouter()}>
        <Harness initial={withJob(10)} onSnapshot={cy.stub().as('snapshot')} />
      </WithRouter>,
    );
    streamsOpened(1).then(() => {
      const es = FakeEventSource.latest();
      es.open();
      es.emit({ type: 'state', state: withJob(50) }); // the worker's stream starts with one
    });
    cy.get('progress').should('have.prop', 'value', 50);
    cy.wait('@state');
    // The hook reports the late answer dealt with, and not applied.
    cy.get('@snapshot').should('have.been.calledOnceWithExactly', false);
    cy.get('progress').should('have.prop', 'value', 50);
  });

  it('refreshes the page once for each job that leaves the live set', () => {
    const live = { ...withJob(10), queue: [8, 9] };
    cy.intercept('GET', '/api/state', { body: live }).as('state');
    mountAndOpen(live);
    cy.wait('@state');
    // Queued job 8 starts running: it stays live.
    cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: { ...emptyState, jobs: [job(10), { ...job(0), id: 8 }], queue: [9] } }));
    cy.get('progress').should('have.prop', 'value', 10);
    cy.get('@refresh').should('not.have.been.called');
    // Job 7 finishes: its job frame takes it out of the live set.
    cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: { ...job(340), status: 'success' } }));
    cy.get('progress').should('have.prop', 'value', 0); // job 8 is now the first
    cy.get('@refresh').should('have.been.calledOnce');
    // The next state frame does not have job 7 either: it left once.
    cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: { ...emptyState, jobs: [{ ...job(5), id: 8 }], queue: [9] } }));
    cy.get('progress').should('have.prop', 'value', 5);
    cy.get('@refresh').should('have.been.calledOnce');
    // Jobs 8 and 9 end together: one refresh each.
    cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: emptyState }));
    cy.get('progress').should('not.exist');
    cy.get('@refresh').should('have.been.calledThrice');
  });

  it('skips a malformed or unknown frame and keeps reading the stream', () => {
    cy.intercept('GET', '/api/state', { body: withJob(20) }).as('state');
    mountAndOpen(withJob(10));
    cy.wait('@state');
    cy.get('progress').should('have.prop', 'value', 20);
    cy.then(() => {
      const es = FakeEventSource.latest();
      es.emit('not json');
      es.emit('{"type":"bogus"}');
      es.emit({ type: 'job', job: job(42) });
    });
    cy.get('progress').should('have.prop', 'value', 42);
  });
});
