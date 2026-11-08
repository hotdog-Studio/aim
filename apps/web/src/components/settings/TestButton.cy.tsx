import { useState } from 'react';
import type { ReactElement } from 'react';
import type { TestResult } from '@aim/core/plugins';
import { ApiError } from '../../lib/api.ts';
import { TestButton } from './TestButton.tsx';

/** An instance's form in little: a config field, and the Test button for that config. */
function Instance({ run }: Readonly<{ run(): Promise<TestResult> }>): ReactElement {
  const [url, setUrl] = useState('http://immich.lan');
  return (
    <div>
      <input aria-label="Url" value={url} onChange={(e) => setUrl(e.target.value)} />
      <TestButton run={run} subject={{ url }} />
    </div>
  );
}

describe('<TestButton>', () => {
  it('shows ok and the message from a resolved test', () => {
    cy.mount(<TestButton run={() => Promise.resolve({ ok: true, message: 'Connected' })} />);
    cy.contains('[data-tone]', 'ok').should('not.exist');
    cy.contains('button', 'Test').click();
    cy.contains('[data-tone=ok]', 'ok').parent().should('contain.text', 'Connected');
  });

  it('hands every answer to onResult, a refused test as the failure it is shown as (R597)', () => {
    const answered: TestResult = { ok: true, message: 'Jellyfin 10.10.3, 2 libraries', options: { libraries: [{ value: 'a1', label: 'Home videos' }] } };
    const onResult = cy.stub().as('onResult');
    cy.mount(<TestButton run={() => Promise.resolve(answered)} onResult={onResult} />);
    cy.contains('button', 'Test').click();
    cy.get('@onResult').its('lastCall.args.0').should('deep.equal', answered);
    cy.mount(<TestButton run={() => Promise.reject(new TypeError('Failed to fetch'))} onResult={onResult} />);
    cy.contains('button', 'Test').click();
    cy.get('@onResult').its('lastCall.args.0').should('deep.equal', { ok: false, message: 'Cannot reach AIM. Try again.' });
  });

  it('shows a failure and a warning inline', () => {
    const result: TestResult = { ok: false, message: 'Path does not exist', warning: 'Server is v2, client v1' };
    cy.mount(<TestButton run={() => Promise.resolve(result)} />);
    cy.contains('button', 'Test').click();
    cy.contains('[data-tone=fail]', 'failed').parent().should('contain.text', 'Path does not exist');
    cy.contains('Server is v2, client v1').should('have.class', 'text-amber-700');
  });

  it('shows a refused or unanswered test as a failure, with the fields the worker named', () => {
    const refused = new ApiError(400, 'Bad Request', [{ path: 'url', message: 'Invalid URL' }]);
    cy.mount(<TestButton run={() => Promise.reject(refused)} />);
    cy.contains('button', 'Test').click();
    cy.contains('[data-tone=fail]', 'failed').parent().should('contain.text', 'url: Invalid URL');
    cy.mount(<TestButton run={() => Promise.reject(new TypeError('Failed to fetch'))} />);
    cy.contains('button', 'Test').click();
    cy.contains('[data-tone=fail]', 'failed').parent().should('contain.text', 'Cannot reach AIM. Try again.');
  });

  it('is busy while the test runs, and clears the last result when it runs again', () => {
    let finish: (r: TestResult) => void = () => undefined;
    const run = cy
      .stub()
      .onFirstCall()
      .resolves({ ok: true, message: 'Connected' })
      .onSecondCall()
      .callsFake(() => new Promise<TestResult>((resolve) => (finish = resolve)));
    cy.mount(<TestButton run={run} />);
    cy.contains('button', 'Test').click();
    cy.contains('Connected').should('be.visible');
    cy.contains('button', 'Test').click();
    cy.contains('button', 'Test').should('be.disabled').and('have.attr', 'aria-busy', 'true');
    cy.contains('Connected').should('not.exist');
    cy.then(() => finish({ ok: true, message: 'Connected again' }));
    cy.contains('button', 'Test').should('be.enabled');
    cy.contains('Connected again').should('be.visible');
  });

  it('drops a result once what it tested changes, also when the edit came while it ran', () => {
    let finish: (r: TestResult) => void = () => undefined;
    const run = cy.stub().callsFake(() => new Promise<TestResult>((resolve) => (finish = resolve)));
    cy.mount(<Instance run={run} />);
    cy.contains('button', 'Test').click();
    cy.then(() => finish({ ok: true, message: 'Connected' }));
    cy.contains('Connected').should('be.visible');
    cy.get('input[aria-label="Url"]').type('x');
    cy.contains('Connected').should('not.exist');
    cy.get('input[aria-label="Url"]').type('{backspace}'); // back to what was tested
    cy.contains('Connected').should('be.visible');
    cy.contains('button', 'Test').click();
    cy.get('input[aria-label="Url"]').type('/2');
    cy.then(() => finish({ ok: false, message: 'Not found' }));
    cy.contains('button', 'Test').should('be.enabled');
    cy.contains('Not found').should('not.exist');
  });
});
