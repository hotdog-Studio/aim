import { installBridge, removeBridge } from '../../../cypress/support/desktop-bridge.ts';
import { pressEscape } from '../../../cypress/support/escape.ts';
import { downloadJson } from '../../lib/download.ts';
import { SaveSettingsFile } from './SaveSettingsFile.tsx';

const POST = { method: 'POST', pathname: '/api/settings/file' };
const FILE = { head: { kind: 'aim-settings', format: 1, secrets: false }, body: { settings: {}, left_out: {}, cards: [] } };
const NAME = 'aim-settings-2026-12-28.json';
const WITH_KEYS = 'With passwords and keys, locked with a password';
const WITHOUT_KEYS = 'Without passwords and keys';

function mountWindow(): void {
  cy.mount(<SaveSettingsFile open onClose={cy.stub().as('close')} />);
}

/** The download is made with a Blob URL and a clicked link: stubbed, so nothing is saved and the spec can see both. */
function stubDownload(): void {
  cy.window().then((win) => {
    cy.stub(win.URL, 'createObjectURL').as('create').returns('blob:aim-test');
    cy.stub(win.URL, 'revokeObjectURL').as('revoke');
    cy.stub(win.HTMLAnchorElement.prototype, 'click').as('click');
  });
}

function typePasswords(first: string, second: string): void {
  cy.contains('label', /^Password$/).find('input').type(first);
  cy.contains('label', 'Password again').find('input').type(second);
}

describe('<SaveSettingsFile>', () => {
  beforeEach(() => {
    removeBridge();
    cy.intercept(POST, { body: { name: NAME, file: FILE, left_out: [], left_out_fields: [] } }).as('save');
  });

  it('offers the two ways to save, the first chosen, and asks for no password until the second is', () => {
    mountWindow();
    cy.contains('h3', 'Save settings to a file').should('be.visible');
    cy.contains('label', WITHOUT_KEYS).find('input').should('be.checked');
    cy.contains('The file still names your servers and folders.').should('be.visible');
    cy.contains('label', WITH_KEYS).find('input').should('not.be.checked');
    cy.contains('label', 'Password').should('not.exist');
    cy.contains('label', WITH_KEYS).find('input').check();
    cy.contains('label', /^Password$/).should('be.visible');
    cy.contains('label', 'Password again').should('be.visible');
    cy.contains('label', /^Password$/).find('input').should('have.attr', 'type', 'password').and('have.attr', 'autocomplete', 'new-password');
  });

  it('saves without keys with { secrets: false }, and downloads the answer’s file under the answer’s name', () => {
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.wait('@save').its('request.body').should('deep.equal', { secrets: false });
    cy.get('@create').should('have.been.calledOnce');
    cy.get('@create')
      .its('firstCall.args.0')
      .then(async (blob: Blob) => {
        expect(blob.type).to.equal('application/json');
        expect(JSON.parse(await blob.text())).to.deep.equal(FILE);
      });
    // The link is taken away after its click, so it is read as the element it was, not looked up in the page.
    cy.get('@click').then((click) => {
      const link = (click as unknown as { firstCall: { thisValue: HTMLAnchorElement } }).firstCall.thisValue;
      expect(link.download).to.equal(NAME);
      expect(link.getAttribute('href')).to.equal('blob:aim-test');
      expect(link.isConnected).to.equal(false);
    });
    cy.get('@revoke').should('have.been.calledOnceWith', 'blob:aim-test');
    cy.contains(`Saved as ${NAME}`).should('be.visible');
    cy.contains('dialog button', 'Close').click();
    cy.get('@close').should('have.been.calledOnce');
  });

  it('lets the object URL go only in a later turn, after the link was clicked, so no browser cancels the download', () => {
    stubDownload();
    cy.get('@revoke').then((revoke) => {
      downloadJson(NAME, FILE);
      expect(revoke, 'revoked in the same turn as the click').to.have.property('callCount', 0);
    });
    cy.get('@revoke').should('have.been.calledOnceWith', 'blob:aim-test');
    cy.get('@click').then((click) => {
      cy.get('@revoke').then((revoke) => {
        expect(click).to.have.been.calledBefore(revoke as never);
      });
    });
  });

  it('moves the focus to the line that says it is saved, when the button that had it goes', () => {
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.contains(`Saved as ${NAME}`).should('be.visible');
    cy.focused().should('have.text', `Saved as ${NAME}`);
  });

  it('in the desktop app says to choose where to save, in the window that opens, and not that it is saved', () => {
    installBridge();
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.contains(`Choose where to save ${NAME} in the window that opens.`).should('be.visible');
    cy.focused().should('have.text', `Choose where to save ${NAME} in the window that opens.`);
    cy.contains('Saved as').should('not.exist');
    cy.contains('dialog button', 'Close').click();
    cy.get('@close').should('have.been.calledOnce');
  });

  it('in a browser, where the download starts at once, keeps saying it is saved', () => {
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.contains(`Saved as ${NAME}`).should('be.visible');
    cy.contains('Choose where to save').should('not.exist');
  });

  it('saves with keys with the password, once it is long enough and typed twice', () => {
    stubDownload();
    mountWindow();
    cy.contains('label', WITH_KEYS).find('input').check();
    typePasswords('long enough', 'long enough');
    cy.contains('button', 'Save').click();
    cy.wait('@save').its('request.body').should('deep.equal', { secrets: true, password: 'long enough' });
    cy.get('@create').should('have.been.calledOnce');
    cy.contains(`Saved as ${NAME}`).should('be.visible');
  });

  it('refuses a short password and two that differ, saying so by the field, and sends nothing', () => {
    stubDownload();
    mountWindow();
    cy.contains('label', WITH_KEYS).find('input').check();
    typePasswords('short', 'short');
    cy.contains('button', 'Save').click();
    cy.contains('Use at least 8 characters').should('be.visible');
    cy.contains('label', /^Password$/).find('input').should('have.attr', 'aria-invalid', 'true');
    cy.contains('label', /^Password$/).find('input').clear().type('long enough');
    cy.contains('label', 'Password again').find('input').clear().type('long enough!');
    cy.contains('button', 'Save').click();
    cy.contains('The passwords do not match').should('be.visible');
    cy.contains('Use at least 8 characters').should('not.exist');
    cy.get('@save.all').should('have.length', 0);
    cy.get('@create').should('not.have.been.called');
  });

  it('lists what the file left out, because this AIM could not describe it', () => {
    cy.intercept(POST, { body: { name: NAME, file: FILE, left_out: ['Old one (gone)', 'Other (missing)'], left_out_fields: [] } }).as('save');
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.contains(`Saved as ${NAME}`).should('be.visible');
    cy.contains('li', 'Old one (gone)').should('be.visible');
    cy.contains('li', 'Other (missing)').should('be.visible');
    cy.contains('left out of the file').should('be.visible');
  });

  it('lists the links and names it left out because they can work as a password, apart from the types it could not describe', () => {
    cy.intercept(POST, { body: { name: NAME, file: FILE, left_out: ['Old one (gone)'], left_out_fields: ['Home hook (webhook): URL', 'Phone alerts (ntfy): Topic'] } }).as('save');
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.contains(`Saved as ${NAME}`).should('be.visible');
    cy.contains('a link or a name can work as a password. Loading the file asks for them:').should('be.visible');
    cy.contains('li', 'Home hook (webhook): URL').should('be.visible');
    cy.contains('li', 'Phone alerts (ntfy): Topic').should('be.visible');
    cy.contains('because this AIM cannot describe their type:').should('be.visible');
    cy.contains('li', 'Old one (gone)').should('be.visible');
  });

  it('cannot be closed while the file is being made: Cancel is off, Escape does nothing, and the file is still downloaded once, with the window still there', () => {
    // The answer comes after a delay, long enough to try the window in the meantime and short enough to stay inside a command's time.
    cy.intercept(POST, { delay: 2500, body: { name: NAME, file: FILE, left_out: [], left_out_fields: [] } }).as('save');
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.contains('dialog button', 'Cancel').should('be.disabled');
    pressEscape();
    pressEscape();
    cy.get('dialog[open]').should('be.visible');
    cy.get('@close').should('not.have.been.called');
    cy.wait('@save');
    cy.contains(`Saved as ${NAME}`).should('be.visible');
    cy.get('@create').should('have.been.calledOnce');
    cy.get('dialog[open]').should('be.visible');
    pressEscape();
    cy.get('@close').should('have.been.calledOnce');
  });

  it('says nothing is left out when nothing was', () => {
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.contains(`Saved as ${NAME}`).should('be.visible');
    cy.contains('left out of the file').should('not.exist');
  });

  it('shows what the server said when it refuses, downloads nothing, and lets the person try again', () => {
    cy.intercept(POST, { statusCode: 503, body: { error: 'Import service restarting' } }).as('save');
    stubDownload();
    mountWindow();
    cy.contains('button', 'Save').click();
    cy.get('[role=alert]').should('contain.text', 'Import service restarting');
    // The Save button was disabled while the request ran, so the focus is on the line that says what came of it.
    cy.focused().should('have.attr', 'role', 'alert').and('contain.text', 'Import service restarting');
    cy.get('@create').should('not.have.been.called');
    cy.contains('button', 'Save').should('be.enabled');
  });

  it('closes on Cancel, and sends nothing', () => {
    mountWindow();
    cy.contains('label', WITH_KEYS).find('input').check();
    typePasswords('long enough', 'long enough');
    cy.contains('dialog button', 'Cancel').click();
    cy.get('@close').should('have.been.calledOnce');
    cy.get('@save.all').should('have.length', 0);
  });

  for (const scheme of ['light', 'dark'] as const) {
    it(`passes axe with the refused password fields and with a refused save, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      cy.intercept(POST, { statusCode: 503, body: { error: 'Import service restarting' } }).as('save');
      stubDownload();
      mountWindow();
      cy.contains('label', WITH_KEYS).find('input').check();
      typePasswords('short', 'other');
      cy.contains('button', 'Save').click();
      cy.contains('Use at least 8 characters').should('be.visible');
      cy.checkA11y();
      cy.contains('label', /^Password$/).find('input').clear().type('long enough');
      cy.contains('label', 'Password again').find('input').clear().type('long enough');
      cy.contains('button', 'Save').click();
      cy.get('[role=alert]').should('contain.text', 'Import service restarting');
      cy.checkA11y();
    });

    it(`passes axe with the password fields and with the left-out list, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      cy.intercept(POST, { body: { name: NAME, file: FILE, left_out: ['Old one (gone)'], left_out_fields: [] } }).as('save');
      stubDownload();
      mountWindow();
      cy.contains('label', WITH_KEYS).find('input').check();
      cy.checkA11y();
      typePasswords('long enough', 'long enough');
      cy.contains('button', 'Save').click();
      cy.contains('li', 'Old one (gone)').should('be.visible');
      cy.checkA11y();
    });
  }
});
