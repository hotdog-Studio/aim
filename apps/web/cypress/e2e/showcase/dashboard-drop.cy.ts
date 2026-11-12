// Showcase: stored drop folders on the Dashboard (inventory rows 53-55). Rows 56 and 57 (top-level files, `.aim-ready`) are not
// produced: the showcase's drop task copies whole folders only (see the report).
import { dropInto, prepare, shoot, showcaseRoot } from '../../support/showcase.ts';

describe('showcase: dashboard drop folders', () => {
  it('a dropped folder settling', () => {
    prepare('drop', { sources: ['inbox'], general: { drop_settle_s: 3600 } });
    cy.visit('/');
    dropInto('inbox', 'nodcim', 'phone');
    cy.contains('li span', /^phone$/, { timeout: 30_000 }).closest('li').contains('p', 'Settling…').should('be.visible');
    shoot('dashboard-drop/settling');
  });

  it('a dropped folder importing', () => {
    const out = showcaseRoot('drop');
    prepare('drop', { sources: ['inbox'] });
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: 2000 });
    cy.visit('/');
    dropInto('inbox', 'big', 'trip');
    cy.contains('li span', /^trip$/, { timeout: 30_000 }).closest('li').contains('[data-tone]', 'Importing', { timeout: 40_000 }).should('be.visible');
    shoot('dashboard-drop/importing');
  });

  it('a dropped folder imported: Import and Ignore, nothing to unmount', () => {
    prepare('drop', { sources: ['inbox'] });
    cy.visit('/');
    dropInto('inbox', 'nodcim', 'phone');
    cy.contains('li span', /^phone$/, { timeout: 30_000 }).closest('li').as('row');
    cy.get('@row').contains('[data-tone="ok"]', 'Imported', { timeout: 60_000 }).should('be.visible');
    cy.get('@row').contains('button', 'Unmount').should('not.exist');
    shoot('dashboard-drop/imported');
  });

  it('a folder moved aside after import', () => {
    prepare('drop', { sources: ['moved'] });
    cy.visit('/');
    dropInto('moved', 'basic', 'trip');
    cy.contains('li span', /^trip$/, { timeout: 30_000 }).closest('li').contains('[data-tone="ok"]', 'Imported', { timeout: 60_000 }).should('be.visible');
    shoot('dashboard-drop/moved-after-import');
  });
});
