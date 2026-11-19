import type { ReactElement } from 'react';
import type { JobView, StateSnapshot } from '@aim/core/events';
import { FakeEventSource, holdStateFetches, installFakeEventSource, streamsOpened } from '../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../cypress/support/router.tsx';
import { ProgressBar } from '../components/ui/ProgressBar.tsx';
import { emptyState } from './applyEvent.ts';
import { useEvents } from './useEvents.ts';
import type { EventsOptions } from './useEvents.ts';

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

type HarnessOptions = Pick<EventsOptions, 'onUnauthorized' | 'onSnapshot' | 'jobId'>;

/** Renders what the hook returns: the connection flag and the first job's progress. */
function Harness({ initial, onUnauthorized, onSnapshot, jobId }: Readonly<{ initial: StateSnapshot } & HarnessOptions>): ReactElement {
  const live = useEvents(initial, { onUnauthorized, onSnapshot, jobId });
  const first = live.jobs[0];
  return (
    <div>
      <output data-cy="connected">{live.connected ? 'connected' : 'disconnected'}</output>
      <output data-cy="jobs">{live.jobs.length}</output>
      <output data-cy="devices">{live.devices.length}</output>
      {first && <ProgressBar value={first.files_done} max={first.files_total} label="First job" />}
    </div>
  );
}

/** Mounts the harness and opens its stream once the hook has created it. */
function mountAndOpen(initial: StateSnapshot, { onUnauthorized, onSnapshot, jobId }: HarnessOptions = {}): void {
  cy.mount(
    <WithRouter router={stubRouter()}>
      <Harness initial={initial} onUnauthorized={onUnauthorized} onSnapshot={onSnapshot} jobId={jobId} />
    </WithRouter>,
  );
  streamsOpened(1).then(() => {
    expect(FakeEventSource.latest().url).to.equal('/api/events');
    FakeEventSource.latest().open();
  });
}

describe('useEvents', () => {
  installFakeEventSource();
  holdStateFetches();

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
    cy.tick(1_000); // the session probe waits a second after the error (design 6.7)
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

  it('without a jobId, refreshes the page once for each job that leaves the live set (the dashboard)', () => {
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

  describe('with a jobId (a live job page, R132)', () => {
    it('refreshes once when the first snapshot lacks that job: it ended before the stream opened', () => {
      cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [{ ...job(3), id: 8 }] } }).as('state');
      mountAndOpen(emptyState, { jobId: 7 });
      cy.wait('@state');
      cy.get('progress').should('have.prop', 'value', 3); // job 8's: the snapshot was applied
      cy.get('@refresh').should('have.been.calledOnce');
      // Job 7 ended once; job 8 leaving is not this page's concern.
      cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: emptyState }));
      cy.get('progress').should('not.exist');
      cy.get('@refresh').should('have.been.calledOnce');
    });

    it('takes a first state frame without that job as its end, and no frame that leaves the jobs alone', () => {
      // The /api/state answer is held until the state frame has been dealt with: late by construction, not by a delay.
      const held = Promise.withResolvers<void>();
      cy.intercept('GET', '/api/state', (req) => held.promise.then(() => req.reply({ body: emptyState }))).as('state');
      cy.mount(
        <WithRouter router={stubRouter()}>
          <Harness initial={emptyState} jobId={7} onSnapshot={cy.stub().as('snapshot')} />
        </WithRouter>,
      );
      streamsOpened(1).then(() => {
        const es = FakeEventSource.latest();
        es.open();
        es.emit({ type: 'device', device: { id: 'SONY-1', state: 'importing', sourceKind: 'fake', sourceName: 'Fake cards', capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true }, hasRules: false, jobId: 7 } });
      });
      cy.get('[data-cy=devices]').should('have.text', '1');
      cy.get('@refresh').should('not.have.been.called');
      cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: emptyState })); // the worker's stream starts with one
      cy.get('[data-cy=devices]').should('have.text', '0');
      cy.get('@refresh').should('have.been.calledOnce');
      cy.get('@snapshot').should('not.have.been.called');
      cy.then(() => held.resolve());
      cy.wait('@state');
      // The late answer is dealt with and not applied, and nothing more ends.
      cy.get('@snapshot').should('have.been.calledOnceWithExactly', false);
      cy.get('@refresh').should('have.been.calledOnce');
    });

    it('refreshes when that job leaves the live set, not when another job does', () => {
      cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [job(10), { ...job(0), id: 8 }], queue: [9] } }).as('state');
      mountAndOpen(emptyState, { jobId: 7 });
      cy.wait('@state');
      cy.get('[data-cy=jobs]').should('have.text', '2');
      cy.then(() => {
        const es = FakeEventSource.latest();
        es.emit({ type: 'job', job: { ...job(5), id: 8, status: 'success' } });
        es.emit({ type: 'state', state: { ...emptyState, jobs: [job(20)] } }); // queued job 9 cancelled
      });
      cy.get('[data-cy=jobs]').should('have.text', '1');
      cy.get('progress').should('have.prop', 'value', 20);
      cy.get('@refresh').should('not.have.been.called');
      cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: { ...job(340), status: 'partial' } }));
      cy.get('[data-cy=jobs]').should('have.text', '0');
      cy.get('@refresh').should('have.been.calledOnce');
    });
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
