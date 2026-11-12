// Showcase: stored sources that only the demo stack can show (inventory rows 51, 58, 60, 61): a network camera that cannot be reached,
// a continuous drop folder, the rclone remote source, and a drop-in source with no capabilities.
import type { AppSettings } from '@aim/core/settings';
import { dropInto, prepare, shoot } from '../../support/showcase.ts';

describe('showcase: stored sources', () => {
  it('a network camera that cannot be reached', () => {
    prepare('sources', { sources: ['camera'] });
    cy.readSettings().then((settings) => {
      const sources = settings.sources.map((s) => (s.id === 'camera' ? { ...s, config: { ...s.config, network_cameras: ['192.0.2.55'] } } : s));
      cy.saveSettings({ ...settings, sources } as AppSettings);
    });
    cy.visit('/');
    cy.contains('li', '192.0.2.55', { timeout: 60_000 }).contains('Camera not reachable').should('be.visible');
    shoot('sources/network-camera-unreachable');
  });

  it('a continuous drop folder receiving', () => {
    prepare('sources', { sources: ['inbox'], general: { drop_settle_s: 3600 } });
    cy.visit('/');
    dropInto('inbox', 'nodcim', 'phone');
    cy.contains('li', 'phone', { timeout: 30_000 }).contains(/Receiving|Settling/).should('be.visible');
    shoot('sources/drop-continuous');
  });

  it('a folder on the rclone remote', () => {
    prepare('sources', { sources: ['remote'] });
    cy.visit('/');
    cy.task('remoteDrop', { name: 'zoom-recorder' });
    cy.contains('li', 'zoom-recorder', { timeout: 120_000 }).should('be.visible');
    cy.contains('li', 'zoom-recorder').contains('[data-tone="ok"]', /Imported|Safe to remove/, { timeout: 120_000 }).should('be.visible');
    shoot('sources/rclone-remote');
  });

  it('a drop-in source with no capabilities: a plain folder, imported, nothing to unmount', () => {
    prepare('sources');
    cy.readSettings().then((settings) => {
      const plain = { id: 'plain', type: 'dir-source', name: 'Plain folder', enabled: true, order: settings.sources.length, config: { dir: '/import/plain' } };
      cy.saveSettings({ ...settings, sources: [...settings.sources, plain] } as AppSettings);
    });
    cy.visit('/');
    cy.task('plainPlug', { name: 'basic' });
    cy.contains('li', 'basic', { timeout: 60_000 }).as('row');
    cy.get('@row').contains('Plain folder').should('be.visible');
    cy.get('@row').contains('[data-tone="ok"]', 'Imported', { timeout: 60_000 }).should('be.visible');
    cy.get('@row').contains('button', 'Unmount').should('not.exist');
    shoot('sources/drop-in-source');
  });
});
