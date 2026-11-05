import { useState } from 'react';
import type { ReactElement } from 'react';
import { defaultSettings } from '@aim/core/settings';
import type { GeneralSettings } from '@aim/core/settings';
import { generalFormOf, generalFrom } from '../../lib/settings-form.ts';
import { ImportBehaviour } from './ImportBehaviour.tsx';

const PATIENCE = 'Upload patience (seconds)';

/** The section as the Settings page holds it: the form in state, and what a save would send. */
function Section({ general, onSend }: Readonly<{ general: GeneralSettings; onSend(sent: Partial<GeneralSettings>): void }>): ReactElement {
  const [form, setForm] = useState(() => generalFormOf(general));
  return (
    <>
      <ImportBehaviour form={form} errors={[]} onChange={setForm} />
      <button type="button" onClick={() => onSend(generalFrom(form))}>
        Send
      </button>
    </>
  );
}

describe('<ImportBehaviour> upload patience', () => {
  it("shows the stored patience in seconds, with the schema's range", () => {
    cy.mount(<Section general={{ ...defaultSettings().general, upload_resume_window_s: 3600 }} onSend={cy.stub()} />);
    cy.contains('label', PATIENCE)
      .find('input')
      .should('have.value', '3600')
      .and('have.attr', 'type', 'number')
      .and('have.attr', 'min', '60')
      .and('have.attr', 'max', '86400');
    cy.contains('label', PATIENCE).parent().should('contain.text', '60–86400');
  });

  it('sends an edited patience back as a number, and keeps the stored one when untouched', () => {
    const general = defaultSettings().general;
    cy.mount(<Section general={general} onSend={cy.stub().as('send')} />);
    cy.contains('button', 'Send').click();
    cy.get('@send').should('have.been.calledOnceWith', Cypress.sinon.match({ upload_resume_window_s: 1800 }));
    cy.contains('label', PATIENCE).find('input').clear().type('900');
    cy.contains('button', 'Send').click();
    cy.get('@send').its('lastCall.args.0').should('deep.equal', { ...general, upload_resume_window_s: 900 });
  });

  it('shows an error at general.upload_resume_window_s under its field', () => {
    const form = generalFormOf(defaultSettings().general);
    const errors = [{ path: 'general.upload_resume_window_s', message: 'Too small: expected number to be >=60' }];
    cy.mount(<ImportBehaviour form={{ ...form, upload_resume_window_s: '30' }} errors={errors} onChange={cy.stub()} />);
    cy.contains('label', PATIENCE).find('input').should('have.attr', 'aria-invalid', 'true');
    cy.contains('label', PATIENCE).parent().should('contain.text', 'Too small: expected number to be >=60');
  });
});
