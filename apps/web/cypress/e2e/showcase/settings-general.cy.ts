// Showcase: Settings, the general and layout parts (inventory rows 124, 125, 134, 135, 141-143, 145, 146): every section with a
// folder exporter, a field error, the layout presets, the root browser, refused and odd saves, and the Account section.
import { insert, prepare, setGeneral, shoot } from '../../support/showcase.ts';

/** The section under the h2 `title`. */
const section = (title: string) => cy.contains('h2', title).closest('section');

/** Settings with a folder exporter `nas` that has seen one import (so the layout previews real files). */
function settingsAfterImport(): void {
  prepare('settings');
  insert('basic');
  cy.waitForJob().its('status').should('eq', 'success');
  cy.visit('/settings');
  cy.get('li[aria-label="nas"]').as('nas').contains('p', 'Preview of 5 sample files').should('be.visible');
}

describe('showcase: settings general', () => {
  it('every section, the layout editor previewing the last import', () => {
    settingsAfterImport();
    for (const title of ['Import behaviour', 'Sources', 'Pipeline', 'Notifications', 'Account']) cy.contains('h2', title).should('be.visible');
    shoot('settings-general/all-sections', { base: true });
  });

  it('a field error: a poll interval out of range', () => {
    prepare('settings');
    cy.visit('/settings');
    section('Import behaviour').as('general');
    cy.get('@general').contains('label', 'Poll interval (seconds)').find('input').as('poll').clear().type('99');
    cy.get('@general').contains('button', 'Save').click();
    cy.get('@general').find('[role=alert]').should('contain.text', 'Not saved.');
    cy.get('@poll').should('have.attr', 'aria-invalid', 'true');
    shoot('settings-general/field-error');
  });

  it('the layout presets: Card mirror', () => {
    settingsAfterImport();
    cy.get('@nas').contains('label', 'Preset').find('select').select('Card mirror');
    cy.get('@nas').contains('h4', 'Preview').should('be.visible');
    shoot('settings-general/layout-card-mirror');
  });

  it('the layout presets: Year / Month', () => {
    settingsAfterImport();
    cy.get('@nas').contains('label', 'Preset').find('select').select('Year / Month');
    cy.get('@nas').contains('li', /^10\//).should('be.visible');
    shoot('settings-general/layout-year-month');
  });

  it('a token palette insert into the folder template', () => {
    settingsAfterImport();
    cy.get('@nas').contains('label', 'Folder template').find('input').should('be.visible');
    cy.get('@nas').contains('button', /^\{YYYY\}$/).click();
    shoot('settings-general/layout-token-insert');
  });

  it('the root browser: folders, then no subfolders', () => {
    settingsAfterImport();
    cy.get('@nas').contains('span', /^Root$/).closest('label').as('rootField');
    cy.get('@rootField').parent().contains('button', 'Browse').click();
    cy.get('@nas').find('[data-dirs]').contains('not a mountpoint').should('be.visible');
    shoot('settings-general/root-browser');
    // Browse is a toggle that lists the folder typed when it opens: close it, type, open it again.
    cy.get('@rootField').parent().contains('button', 'Browse').click();
    cy.get('@rootField').find('input').clear().type('/import/exists');
    cy.get('@rootField').parent().contains('button', 'Browse').click();
    cy.get('@nas').find('[data-dirs]').contains('No subfolders').should('be.visible');
    shoot('settings-general/root-browser-empty');
  });

  it('the root browser: a folder that is not there, and one outside the allowed roots', () => {
    settingsAfterImport();
    cy.get('@nas').contains('span', /^Root$/).closest('label').as('rootField');
    cy.get('@rootField').find('input').clear().type('/import/does-not-exist');
    cy.get('@rootField').parent().contains('button', 'Browse').click();
    cy.get('@nas').find('[data-dirs]').contains('No such folder').should('be.visible');
    shoot('settings-general/root-browser-no-such-folder');
    cy.get('@rootField').parent().contains('button', 'Browse').click();
    cy.get('@rootField').find('input').clear().type('/etc');
    cy.get('@rootField').parent().contains('button', 'Browse').click();
    cy.get('@nas').find('[data-dirs]').contains('Path is outside the allowed roots').should('be.visible');
    shoot('settings-general/root-browser-outside');
  });

  it('a save refused: a root inside the config folder', () => {
    prepare('settings');
    cy.visit('/settings');
    cy.get('li[aria-label="nas"]').contains('span', /^Root$/).closest('label').find('input').clear().type('/config/photos');
    section('Pipeline').as('pipeline');
    cy.get('@pipeline').contains('button', 'Save').click();
    cy.get('@pipeline').find('[role=alert]').should('contain.text', 'Not saved');
    shoot('settings-general/save-refused');
  });

  it('"Saved, but the worker did not reload"', () => {
    prepare('settings');
    cy.visit('/settings');
    cy.intercept('PUT', '/api/settings', (req) => {
      req.continue((res) => {
        res.body = { ok: true, reloaded: false };
      });
    });
    section('Import behaviour').as('general');
    cy.get('@general').contains('label', 'Poll interval (seconds)').find('input').clear().type('7');
    cy.get('@general').contains('button', 'Save').click();
    cy.get('@general').contains(/did not reload/i).should('be.visible');
    shoot('settings-general/saved-not-reloaded');
  });

  it('"Settings changed elsewhere; reloaded"', () => {
    prepare('settings');
    cy.visit('/settings');
    cy.intercept('PUT', '/api/settings', { statusCode: 409, body: { error: 'Settings changed elsewhere; reloaded' } });
    section('Import behaviour').as('general');
    cy.get('@general').contains('label', 'Poll interval (seconds)').find('input').clear().type('7');
    cy.get('@general').contains('button', 'Save').click();
    cy.contains('Settings changed elsewhere').should('be.visible');
    shoot('settings-general/changed-elsewhere');
  });

  it('Account: passwords that do not match, then a wrong current password', () => {
    prepare('settings');
    cy.visit('/settings');
    section('Account').as('account');
    cy.get('@account').contains('label', 'Current password').find('input').type('not-the-password');
    cy.get('@account').contains('label', 'New password').find('input').type('a-new-password-1');
    cy.get('@account').contains('label', 'Confirm new password').find('input').type('a-new-password-2');
    cy.get('@account').contains('button', /change password/i).click();
    cy.get('@account').find('[role=alert], [aria-invalid=true]').should('exist');
    shoot('settings-general/account-mismatch');
    cy.get('@account').contains('label', 'Confirm new password').find('input').clear().type('a-new-password-1');
    cy.get('@account').contains('button', /change password/i).click();
    cy.get('@account').find('[role=alert]').should('exist');
    shoot('settings-general/account-wrong-current');
  });

  it('Account: "Log out everywhere" confirm', () => {
    prepare('settings');
    cy.visit('/settings');
    section('Account').as('account');
    cy.get('@account').contains('button', 'Log out everywhere').click();
    cy.get('@account').contains('button', /^Yes/).should('be.visible');
    shoot('settings-general/account-logout-everywhere');
  });

  it('the offer to add the default types a customised list leaves out', () => {
    prepare('settings');
    setGeneral({ extensions: 'jpg,dng' });
    cy.visit('/settings');
    cy.contains('Your list leaves out types AIM now imports by default').should('be.visible');
    shoot('settings-general/extensions-offer');
  });
});
