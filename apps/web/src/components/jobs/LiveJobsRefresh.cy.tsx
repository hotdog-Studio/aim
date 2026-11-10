import type { JobView } from '@aim/core/events';
import { FakeEventSource, holdStateFetches, installFakeEventSource, streamsOpened } from '../../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../../cypress/support/router.tsx';
import { emptyState } from '../../hooks/applyEvent.ts';
import { LiveJobsRefresh } from './LiveJobsRefresh.tsx';

const running = (id: number): JobView => ({
  id,
  volume_id: `CARD-${id}`,
  status: 'running',
  phase: 'copying',
  files_done: 1,
  files_total: 2,
  bytes_done: 0,
  bytes_total: 0,
  rate_bps: 0,
  eta_s: null,
  exporters: [],
});

describe('<LiveJobsRefresh>', () => {
  installFakeEventSource();
  holdStateFetches();

  it('refreshes the list once for each listed job that ends, one that ended before the stream opened too', () => {
    // Job 6 was queued when the page rendered; the worker has finished it since.
    cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [running(5)] } }).as('state');
    cy.mount(
      <WithRouter router={stubRouter()}>
        <LiveJobsRefresh jobIds={[5, 6]} />
      </WithRouter>,
    );
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    cy.wait('@state');
    cy.get('@refresh').should('have.been.calledOnce');
    cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: { ...running(5), status: 'success', files_done: 2 } }));
    cy.get('@refresh').should('have.been.calledTwice');
  });

  it('refreshes nothing while the listed jobs run', () => {
    cy.intercept('GET', '/api/state', { body: { ...emptyState, jobs: [running(5)] } }).as('state');
    cy.mount(
      <WithRouter router={stubRouter()}>
        <LiveJobsRefresh jobIds={[5]} />
      </WithRouter>,
    );
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    cy.wait('@state');
    cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: { ...running(5), files_done: 2 } }));
    cy.get('@refresh').should('not.have.been.called');
  });
});
