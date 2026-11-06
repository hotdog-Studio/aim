import { useState } from 'react';
import type { ReactElement } from 'react';
import { defaultSettings } from '@aim/core/settings';
import type { GeneralSettings } from '@aim/core/settings';
import { generalFormOf, generalFrom } from '../../lib/settings-form.ts';
import { ImportBehaviour } from './ImportBehaviour.tsx';

const PATIENCE = 'Upload patience (seconds)';

/** What a send holds: the general settings but inbox_events, which the Notifications section owns (R338). */
const formKeysOf = (general: GeneralSettings): Partial<GeneralSettings> =>
  Object.fromEntries(Object.entries(general).filter(([key]) => key !== 'inbox_events'));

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
    cy.get('@send').its('lastCall.args.0').should('not.have.property', 'inbox_events');
    cy.contains('label', PATIENCE).find('input').clear().type('900');
    cy.contains('button', 'Send').click();
    cy.get('@send').its('lastCall.args.0').should('deep.equal', { ...formKeysOf(general), upload_resume_window_s: 900 });
  });

  it('shows an error at general.upload_resume_window_s under its field', () => {
    const form = generalFormOf(defaultSettings().general);
    const errors = [{ path: 'general.upload_resume_window_s', message: 'Too small: expected number to be >=60' }];
    cy.mount(<ImportBehaviour form={{ ...form, upload_resume_window_s: '30' }} errors={errors} onChange={cy.stub()} />);
    cy.contains('label', PATIENCE).find('input').should('have.attr', 'aria-invalid', 'true');
    cy.contains('label', PATIENCE).parent().should('contain.text', 'Too small: expected number to be >=60');
  });
});

describe('<ImportBehaviour> drop folder times (R282)', () => {
  const DROP = [
    { label: 'Drop folder settle (seconds)', key: 'drop_settle_s', stored: 120, min: '5', max: '3600' },
    { label: 'Drop folder rescan (seconds)', key: 'drop_rescan_s', stored: 900, min: '30', max: '86400' },
  ] as const;

  for (const { label, key, stored, min, max } of DROP) {
    it(`shows the stored ${key} in seconds, with the schema's range`, () => {
      cy.mount(<Section general={{ ...defaultSettings().general, [key]: stored }} onSend={cy.stub()} />);
      cy.contains('label', label)
        .find('input')
        .should('have.value', String(stored))
        .and('have.attr', 'type', 'number')
        .and('have.attr', 'min', min)
        .and('have.attr', 'max', max);
      cy.contains('label', label).parent().should('contain.text', `${min}–${max}`);
    });
  }

  it('sends edited drop times back as numbers, and keeps the stored ones when untouched', () => {
    const general = { ...defaultSettings().general, drop_settle_s: 120, drop_rescan_s: 900 };
    cy.mount(<Section general={general} onSend={cy.stub().as('send')} />);
    cy.contains('button', 'Send').click();
    cy.get('@send').its('lastCall.args.0').should('deep.equal', formKeysOf(general));
    cy.contains('label', 'Drop folder settle (seconds)').find('input').clear().type('30');
    cy.contains('label', 'Drop folder rescan (seconds)').find('input').clear().type('600');
    cy.contains('button', 'Send').click();
    cy.get('@send').its('lastCall.args.0').should('deep.equal', { ...formKeysOf(general), drop_settle_s: 30, drop_rescan_s: 600 });
  });
});
