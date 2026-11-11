import { JobActions } from './JobActions.tsx';

const job = { id: 9, files_failed: 2, files_retryable: 2, volume_id: 'SONY-1' };
const nas = { exporterId: 'nas', name: 'NAS', path: '/photos/2026/10' };

describe('<JobActions>', () => {
  it('offers no retry of an upload, whose files only the browser has, and says to upload them again (R242)', () => {
    cy.intercept('POST', '/api/jobs/9/retry', cy.spy().as('retry'));
    cy.mount(<JobActions job={{ ...job, volume_id: 'upload-0f1e2d3c4b5a69788796a5b4c3d2e1f0' }} />);
    cy.contains('button', 'Retry failed').should('be.disabled').and('have.attr', 'title', 'Upload the files again');
    // Nothing retryable either: the upload's hint still wins over the card's.
    cy.mount(<JobActions job={{ ...job, files_retryable: 0, volume_id: 'upload-0f1e2d3c4b5a69788796a5b4c3d2e1f0' }} />);
    cy.contains('button', 'Retry failed').should('be.disabled').and('have.attr', 'title', 'Upload the files again');
    cy.get('@retry').should('not.have.been.called');
  });

  it('retries a job without a volume like any other', () => {
    cy.mount(<JobActions job={{ ...job, volume_id: null }} />);
    cy.contains('button', 'Retry failed').should('be.enabled').and('not.have.attr', 'title');
  });

  it('cannot retry a job with nothing retryable', () => {
    cy.intercept('POST', '/api/jobs/9/retry', cy.spy().as('retry'));
    cy.mount(<JobActions job={{ ...job, files_failed: 0, files_retryable: 0 }} />);
    cy.contains('button', 'Retry failed').should('be.disabled');
    cy.mount(<JobActions job={{ ...job, files_failed: null, files_retryable: 0 }} />);
    cy.contains('button', 'Retry failed').should('be.disabled');
    cy.get('@retry').should('not.have.been.called');
  });

  it('says why there is nothing to retry for a job partial only from transform failures (R141)', () => {
    // Its message reads '2 transform failures', yet every file was imported: no file row to retry.
    cy.intercept('POST', '/api/jobs/9/retry', cy.spy().as('retry'));
    cy.mount(<JobActions job={{ ...job, files_failed: 0, files_retryable: 0 }} />);
    cy.contains('button', 'Retry failed').should('be.disabled').and('have.attr', 'title', 'No failed or partial files to retry');
    cy.get('@retry').should('not.have.been.called');
  });

  it('cannot retry a job whose only failures are card read errors, and says so (R141)', () => {
    // The worker never retries a read error: its retry would answer 409 Nothing to retry.
    cy.intercept('POST', '/api/jobs/9/retry', cy.spy().as('retry'));
    cy.mount(<JobActions job={{ ...job, files_failed: 2, files_retryable: 0 }} />);
    cy.contains('button', 'Retry failed')
      .should('be.disabled')
      .and('have.attr', 'title', 'Nothing to retry: card read errors are not retryable');
    cy.get('@retry').should('not.have.been.called');
  });

  it('retries the failed and partial files and hands over the new job', () => {
    cy.intercept('POST', '/api/jobs/9/retry', { statusCode: 202, body: { job_id: 10 } }).as('retry');
    cy.mount(<JobActions job={{ ...job, files_failed: 0, files_retryable: 1 }} onRetried={cy.stub().as('retried')} />);
    cy.contains('button', 'Retry failed').should('not.have.attr', 'title');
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

  it('disables Retry for a job that was already retried and links the latest retry (D7)', () => {
    cy.intercept('POST', '/api/jobs/9/retry', cy.spy().as('retry'));
    cy.mount(<JobActions job={{ ...job, retried_as: 12 }} />);
    cy.contains('button', 'Retry failed').should('be.disabled').and('have.attr', 'title', 'Already retried: retry the latest one');
    cy.contains('Retried as').find('a').should('have.text', '#12').and('have.attr', 'href', '/jobs/12');
    cy.get('@retry').should('not.have.been.called');
    // The upload hint still wins for an upload's job.
    cy.mount(<JobActions job={{ ...job, retried_as: 12, volume_id: 'upload-0f1e2d3c4b5a69788796a5b4c3d2e1f0' }} />);
    cy.contains('button', 'Retry failed').should('have.attr', 'title', 'Upload the files again');
  });

  it("keeps Retry enabled with no retry of the job, and shows the worker's 409 for a retry it refuses as older (D7)", () => {
    cy.intercept('POST', '/api/jobs/9/retry', { statusCode: 409, body: { error: 'Retried as #12' } }).as('retry');
    cy.mount(<JobActions job={{ ...job, retried_as: null }} />);
    cy.contains('Retried as').should('not.exist');
    cy.contains('button', 'Retry failed').should('be.enabled').click();
    cy.wait('@retry');
    cy.get('[role=alert]').should('have.text', 'Retried as #12');
  });

  it('offers no destination folder when no folder exporter wrote one', () => {
    cy.mount(<JobActions job={job} />);
    cy.contains('Open destination folder').should('not.exist');
    cy.mount(<JobActions job={job} destinations={[]} />);
    cy.contains('Open destination folder').should('not.exist');
  });

  it('shows the destination folder inline, read-only, and copies it', () => {
    cy.mount(<JobActions job={job} destinations={[nas]} />);
    cy.get('input').should('not.exist');
    // One folder exporter: one button, worded as it always was.
    cy.get('button').then((buttons) => [...buttons].map((b) => b.textContent)).should('deep.equal', ['Retry failed', 'Open destination folder']);
    cy.contains('button', 'Open destination folder').should('have.attr', 'aria-expanded', 'false').click();
    cy.contains('button', 'Open destination folder').should('have.attr', 'aria-expanded', 'true');
    cy.get('input[readonly]')
      .should('have.value', '/photos/2026/10')
      .and('have.class', 'font-mono')
      .and('have.attr', 'aria-label', 'Destination folder');
    cy.window().then((win) => {
      cy.stub(win.navigator.clipboard, 'writeText').as('copy').resolves();
    });
    cy.contains('button', 'Copy').click();
    cy.get('@copy').should('have.been.calledOnceWithExactly', '/photos/2026/10');
    cy.contains('Copied').should('be.visible');
    cy.contains('button', 'Open destination folder').click();
    cy.get('input').should('not.exist');
  });

  it('offers one folder per folder exporter, named after it, and shows one at a time', () => {
    const usb = { exporterId: 'usb', name: 'USB backup', path: '/mnt/usb/2026' };
    cy.mount(<JobActions job={job} destinations={[nas, usb]} />);
    cy.contains('button', 'Open destination folder (NAS)').should('have.attr', 'aria-expanded', 'false');
    cy.contains('button', 'Open destination folder (USB backup)').click();
    cy.get('input[readonly]').should('have.value', '/mnt/usb/2026').and('have.attr', 'aria-label', 'Destination folder (USB backup)');
    cy.contains('button', 'Open destination folder (NAS)').click();
    cy.contains('button', 'Open destination folder (USB backup)').should('have.attr', 'aria-expanded', 'false');
    cy.get('input[readonly]').should('have.length', 1).and('have.value', '/photos/2026/10');
    cy.contains('button', 'Open destination folder (NAS)').should('have.attr', 'aria-expanded', 'true').click();
    cy.get('input').should('not.exist');
  });

  it('fits a phone screen: the destination buttons wrap, and a long path stays in its field', () => {
    // Underscores give the browser no place to break a line.
    const long = `/srv/photos/${'Holiday_'.repeat(10)}2026`;
    const destinations = [
      nas,
      { exporterId: 'usb', name: 'USB backup drive in the cupboard', path: long },
      { exporterId: 'cold', name: 'Cold storage', path: '/cold' },
    ];
    cy.viewport(320, 640);
    cy.mount(
      <div className="mx-auto max-w-5xl px-4">
        <JobActions job={job} destinations={destinations} />
      </div>,
    );
    cy.contains('button', 'Open destination folder (USB backup drive in the cupboard)').click();
    cy.get('input[readonly]').should('have.value', long);
    cy.contains('button', 'Copy').should('be.visible');
    cy.get('button, input').each(($el) => {
      expect($el[0]!.getBoundingClientRect().right).to.be.at.most(320 - 16); // inside the page's gutter
    });
    cy.document().should((doc) => {
      expect(doc.documentElement.scrollWidth).to.be.at.most(doc.documentElement.clientWidth);
    });
  });

  it('selects the path to copy by hand when the clipboard refuses', () => {
    cy.mount(<JobActions job={job} destinations={[nas]} />);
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
