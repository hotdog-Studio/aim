import { useState } from 'react';
import type { ReactElement } from 'react';
import { DEFAULT_EXTENSIONS, OLD_DEFAULT_EXTENSIONS, defaultSettings, missingDefaultExtensions } from '@aim/core/settings';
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

describe('<ImportBehaviour> default types the list leaves out (Task 93)', () => {
  const HINT = 'Your list leaves out types AIM now imports by default:';

  it('names exactly the missing types, in the default order', () => {
    cy.mount(<Section general={{ ...defaultSettings().general, extensions: 'jpg, .DNG, mp4,mxf,x3f' }} onSend={cy.stub()} />);
    const missing =
      'jpeg, heic, heif, png, cr2, cr3, nef, arw, raf, orf, rw2, mov, mts, m2ts, insv, insp, braw, r3d, crm, nev, avi, mkv, 3gp, 360, ' +
      'hif, mpo, gpr, iiq, 3fr, fff, pef, nrw, srw, rwl, wav, bwf, flac, mp3, m4a';
    cy.contains('p', HINT).should('have.text', `${HINT} ${missing}`);
    cy.contains('button', 'Add them').should('be.visible');
  });

  it('names the new pro types for the earlier default list', () => {
    cy.mount(<Section general={{ ...defaultSettings().general, extensions: OLD_DEFAULT_EXTENSIONS }} onSend={cy.stub()} />);
    cy.contains('p', HINT).should('contain.text', 'mxf, braw, r3d, crm, nev, avi, mkv, 3gp, 360, hif, mpo, gpr, iiq, 3fr, fff, pef, nrw, srw, rwl, x3f, wav, bwf, flac, mp3, m4a');
  });

  it('shows no hint for the current default, or for a list with extra types', () => {
    cy.mount(<Section general={defaultSettings().general} onSend={cy.stub()} />);
    cy.contains('label', 'Extensions').should('exist');
    cy.contains(HINT).should('not.exist');
    cy.contains('button', 'Add them').should('not.exist');
    cy.mount(<Section general={{ ...defaultSettings().general, extensions: `${DEFAULT_EXTENSIONS},ari` }} onSend={cy.stub()} />);
    cy.contains('label', 'Extensions').should('exist');
    cy.contains(HINT).should('not.exist');
  });

  it('adds them to the field on the button, unsaved until sent, and the hint goes', () => {
    const added = `jpg,dng,${missingDefaultExtensions('jpg,dng').join(',')}`;
    cy.mount(<Section general={{ ...defaultSettings().general, extensions: 'jpg,dng' }} onSend={cy.stub().as('send')} />);
    cy.contains('button', 'Add them').click();
    cy.contains('label', 'Extensions').find('input').should('have.value', added);
    cy.contains(HINT).should('not.exist');
    cy.get('@send').should('not.have.been.called');
    cy.contains('button', 'Send').click();
    cy.get('@send').its('lastCall.args.0.extensions').should('equal', added);
  });

  it('adds them after a trailing comma without doubling it, and keeps the focus on the field', () => {
    cy.mount(<Section general={{ ...defaultSettings().general, extensions: ' jpg, ' }} onSend={cy.stub()} />);
    cy.contains('button', 'Add them').click();
    cy.contains('label', 'Extensions').find('input').should('have.value', `jpg,${missingDefaultExtensions('jpg').join(',')}`).and('have.focus');
  });

  it('fills an empty list with the whole default, no leading comma', () => {
    cy.mount(<Section general={{ ...defaultSettings().general, extensions: '' }} onSend={cy.stub()} />);
    cy.contains('button', 'Add them').click();
    cy.contains('label', 'Extensions').find('input').should('have.value', DEFAULT_EXTENSIONS);
  });

  it('follows an edit of the field', () => {
    cy.mount(<Section general={defaultSettings().general} onSend={cy.stub()} />);
    cy.contains('label', 'Extensions').find('input').clear().type('jpg,mxf');
    cy.contains('p', HINT).should('contain.text', 'braw').and('not.contain.text', 'mxf');
    cy.contains('label', 'Extensions').find('input').clear().type(DEFAULT_EXTENSIONS);
    cy.contains(HINT).should('not.exist');
  });
});
