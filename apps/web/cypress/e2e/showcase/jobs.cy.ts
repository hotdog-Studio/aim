// Showcase: the Jobs catalogue (inventory rows 78-83): empty, a partial job with its retry, one row of every status, the filters,
// and pagination past ten pages (seeded history, counted back from the showcase's instant).
import type { JobItem } from '../../support/commands.ts';
import { insert, prepare, seed, shoot, showcaseRoot } from '../../support/showcase.ts';

describe('showcase: jobs', () => {
  it('empty', () => {
    prepare('jobs');
    cy.visit('/jobs');
    cy.contains('p', 'No imports yet').should('be.visible');
    shoot('jobs/empty', { base: true });
  });

  it('a partial job and the retry that succeeded', () => {
    const out = prepare('jobs');
    out.then((root) => cy.addFolderExporter('backup', `${root.stack}/backup`, { require_mountpoint: true }));
    insert('basic');
    cy.waitForJob().as('first', { type: 'static' }).its('status').should('eq', 'partial');
    cy.readSettings().then((settings) => {
      const exporters = settings.exporters.map((e) => (e.id === 'backup' ? { ...e, config: { ...e.config, require_mountpoint: false } } : e));
      cy.saveSettings({ ...settings, exporters });
    });
    cy.get<JobItem>('@first').then((first) => {
      cy.apiRequest('POST', `/api/jobs/${first.id}/retry`).its('status').should('eq', 202);
      cy.waitForJob({ after: first.id }).should('include', { status: 'success', retry_of: first.id });
    });
    cy.visit('/jobs');
    cy.get('tbody tr').should('have.length', 2);
    cy.get('tbody tr').first().contains('div', /^retry of #\d+$/).should('be.visible');
    cy.get('tbody tr').last().contains('[data-tone]', /^partial$/).should('be.visible');
    shoot('jobs/partial-and-retry', { unmask: ['[data-capture]'] });
  });

  it('a row in every status', () => {
    prepare('jobs', { general: { max_concurrent_jobs: 1 } });
    seed({
      jobs: [
        { volume: 'seed-a', status: 'success', count: 1, files: 4 },
        { volume: 'seed-b', status: 'partial', count: 1, files: 4 },
        { volume: 'seed-c', status: 'failed', count: 1, files: 4, message: 'Device removed' },
        { volume: 'seed-d', status: 'cancelled', count: 1, files: 4 },
        { volume: 'seed-e', status: 'interrupted', count: 1, files: 4 },
      ],
    });
    const out = showcaseRoot('jobs');
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: 2000 });
    cy.visit('/');
    insert('big');
    cy.contains('li', 'big').contains('[data-tone]', 'Importing').should('be.visible');
    insert('basic');
    cy.visit('/jobs');
    for (const status of ['running', 'success', 'partial', 'failed', 'cancelled']) {
      cy.contains('tbody [data-tone]', new RegExp(`^${status}$`)).should('exist');
    }
    shoot('jobs/every-status');
  });

  it('filters in force with matches, then with none', () => {
    prepare('jobs');
    seed({
      jobs: [
        { volume: 'seed-a', status: 'success', count: 3, files: 4 },
        { volume: 'seed-b', status: 'failed', count: 2, files: 4 },
      ],
    });
    cy.visit('/jobs');
    cy.contains('label', 'Status').find('select').select('failed');
    cy.contains('button', 'Apply').click();
    cy.get('tbody tr').should('have.length', 2);
    shoot('jobs/filter-with-matches');
    cy.contains('label', 'Filename').find('input').type('zzz-no-such-file');
    cy.contains('button', 'Apply').click();
    cy.contains('No matching imports').should('be.visible');
    shoot('jobs/filter-no-match');
  });

  it('pagination with the gap past ten pages', () => {
    prepare('jobs');
    seed({ jobs: [{ volume: 'seed-a', status: 'success', count: 600, files: 1 }] });
    cy.visit('/jobs?page=5');
    cy.get('tbody tr').should('have.length', 50);
    cy.get('nav[aria-label=Pages] li[aria-hidden=true]').should('exist');
    shoot('jobs/pagination-gap');
  });
});
