// Showcase: camera and phone rows on the Dashboard (inventory rows 47-50, 52), through the fake gphoto2 of the demo stack.
import { cardRow, prepare, shoot } from '../../support/showcase.ts';

const APPEARS = { timeout: 30_000 };

describe('showcase: dashboard camera', () => {
  it('a camera detected, named from its summary', () => {
    prepare('camera', { sources: ['camera'], general: { auto_import: false } });
    cy.visit('/');
    cy.plugCamera({ parts: [{ card: 'basic' }], listed: 'Nikon DSC Z 6_2' });
    cardRow('Nikon Z 6_2').contains('[data-tone]', /^Waiting$/, APPEARS).should('be.visible');
    shoot('dashboard-camera/detected');
  });

  it('a camera importing: the downloading phase', () => {
    prepare('camera', { sources: ['camera'] });
    cy.visit('/');
    cy.plugCamera({ parts: [{ card: 'basic' }], listed: 'Nikon DSC Z 6_2', delay: 4 });
    cardRow('Nikon Z 6_2').contains('p', /^downloading · \d\/5 · /, APPEARS).should('be.visible');
    shoot('dashboard-camera/downloading');
  });

  it('a camera done, safe to remove', () => {
    prepare('camera', { sources: ['camera'] });
    cy.visit('/');
    cy.plugCamera({ parts: [{ card: 'basic' }], listed: 'Nikon DSC Z 6_2', delay: 0 });
    cardRow('Nikon Z 6_2').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 90_000 }).should('be.visible');
    shoot('dashboard-camera/done');
  });

  it('a camera busy or locked', () => {
    prepare('camera', { sources: ['camera'] });
    cy.visit('/');
    cy.plugCamera({ parts: [{ card: 'basic' }], busy: true });
    cardRow('Nikon Z 6_2').contains('[data-tone="fail"]', 'Camera busy or locked', APPEARS).should('be.visible');
    shoot('dashboard-camera/busy');
  });

  it("a phone over MTP, named by its own model", () => {
    prepare('camera', { sources: ['camera'] });
    cy.visit('/');
    cy.plugCamera({
      maker: 'Google',
      model: 'Pixel 8',
      listed: 'USB PTP Class Camera',
      serial: 'PX8000123',
      parts: [{ card: 'second-camera' }, { card: 'nodcim', to: 'Download' }],
    });
    cardRow('Google Pixel 8').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 90_000 }).should('be.visible');
    shoot('dashboard-camera/phone');
  });
});
