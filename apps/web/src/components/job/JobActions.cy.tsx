import { JobActions } from './JobActions.tsx';

const job = { id: 9, files_failed: 2, files_partial: 0 };

describe('<JobActions>', () => {
  it('cannot retry a job with nothing failed or partial', () => {
    cy.intercept('POST', '/api/jobs/9/retry', cy.spy().as('retry'));
    cy.mount(<JobActions job={{ ...job, files_failed: 0 }} />);
    cy.contains('button', 'Retry failed').should('be.disabled');
    cy.mount(<JobActions job={{ ...job, files_failed: null, files_partial: null }} />);
    cy.contains('button', 'Retry failed').should('be.disabled');
    cy.get('@retry').should('not.have.been.called');
  });

  it('retries the failed and partial files and hands over the new job', () => {
    cy.intercept('POST', '/api/jobs/9/retry', { statusCode: 202, body: { job_id: 10 } }).as('retry');
    cy.mount(<JobActions job={{ ...job, files_failed: 0, files_partial: 1 }} onRetried={cy.stub().as('retried')} />);
    cy.contains('button', 'Retry failed').click();
    cy.wait('@retry');
    cy.get('@retried').should('have.been.calledOnceWithExactly', 10);
  });

  it('shows why a retry was refused and lets it be tried again', () => {
    cy.intercept('POST', '/api/jobs/9/retry', { statusCode: 409, body: { error: 'Import in progress' } }).as('retry');
    cy.mount(<JobActions job={job} onRetried={cy.stub().as('retried')} />);
    cy.contains('button', 'Retry failed').click();
    cy.wait('@retry');
    cy.get('[role=alert]').should('have.text', 'Import in progress');
    cy.contains('button', 'Retry failed').should('be.enabled');
    cy.get('@retried').should('not.have.been.called');
  });

  it('offers no destination folder when no folder exporter wrote one', () => {
    cy.mount(<JobActions job={job} />);
    cy.contains('Open destination folder').should('not.exist');
  });

  it('shows the destination folder inline, read-only, and copies it', () => {
    cy.mount(<JobActions job={job} destination="/photos/2026/10" />);
    cy.get('input').should('not.exist');
    cy.contains('button', 'Open destination folder').should('have.attr', 'aria-expanded', 'false').click();
    cy.contains('button', 'Open destination folder').should('have.attr', 'aria-expanded', 'true');
    cy.get('input[readonly]').should('have.value', '/photos/2026/10').and('have.class', 'font-mono');
    cy.window().then((win) => {
      cy.stub(win.navigator.clipboard, 'writeText').as('copy').resolves();
    });
    cy.contains('button', 'Copy').click();
    cy.get('@copy').should('have.been.calledOnceWithExactly', '/photos/2026/10');
    cy.contains('Copied').should('be.visible');
    cy.contains('button', 'Open destination folder').click();
    cy.get('input').should('not.exist');
  });

  it('selects the path to copy by hand when the clipboard refuses', () => {
    cy.mount(<JobActions job={job} destination="/photos/2026/10" />);
    cy.contains('button', 'Open destination folder').click();
    cy.window().then((win) => {
      cy.stub(win.navigator.clipboard, 'writeText').rejects(new Error('denied'));
    });
    cy.contains('button', 'Copy').click();
    cy.get('input[readonly]').should(($input) => {
      const input = $input[0] as HTMLInputElement;
      expect([input.selectionStart, input.selectionEnd]).to.deep.equal([0, '/photos/2026/10'.length]);
    });
    cy.contains('Press Ctrl+C to copy').should('be.visible');
  });
});
