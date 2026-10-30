// Flow 8 (spec "E2E", phone viewport): the dashboard and a job's page fit a phone's width, the
// top bar wrapping so that every nav link stays on screen.
import type { JobItem } from '../support/commands.ts';
import { exportRoot } from '../support/stack.ts';

const out = exportRoot('08-mobile');
const NAV = ['Dashboard', 'Jobs', 'Cards', 'Settings'];
/** `cy.viewport('iphone-x')` is 375 × 812. */
const IPHONE_X_WIDTH = 375;

/** Nothing on the page is wider than the viewport, and every nav link is on screen. */
function fitsThePhone(): void {
  cy.window().should((win) => {
    const { scrollWidth, clientWidth } = win.document.documentElement;
    // clientWidth is innerWidth less a classic scrollbar (Electron's takes 15 px): the stricter
    // bound, so not even a scrollbar's width of overflow passes.
    expect(clientWidth, 'viewport width').to.be.at.most(win.innerWidth);
    expect(scrollWidth, 'page width').to.be.at.most(clientWidth);
  });
  cy.get('header nav a').should(($links) => {
    expect($links.toArray().map((a) => a.textContent)).to.deep.equal(NAV);
  });
  cy.get('header nav a').each(($link) => {
    cy.wrap($link)
      .should('be.visible')
      .and(($el) => {
        // The page's own window, not the spec's.
        const page = $el[0]?.ownerDocument.defaultView;
        const box = $el[0]?.getBoundingClientRect();
        expect(box?.left, `${$el.text()}: left edge`).to.be.at.least(0);
        expect(box?.right, `${$el.text()}: right edge`).to.be.at.most(page?.innerWidth ?? 0);
      });
  });
}

describe('phone viewport', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
    cy.viewport('iphone-x');
  });

  it('renders the dashboard and a job page without sideways scrolling, every nav link on screen', () => {
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('basic');
    cy.waitForJob().as('job', { type: 'static' }).its('status').should('eq', 'success');

    cy.visit('/');
    cy.window().its('innerWidth').should('eq', IPHONE_X_WIDTH);
    // A card, the status strip with the exporter's root and the recent jobs table: the page's widest content.
    cy.contains('li', 'basic').contains('[data-tone="ok"]', 'Safe to remove').should('be.visible');
    cy.contains(`${out.stack}/nas`).should('be.visible');
    cy.contains('h2', 'Recent jobs').closest('section').find('tbody tr').should('have.length', 1);
    fitsThePhone();

    cy.get<JobItem>('@job').then((job) => {
      cy.visit(`/jobs/${job.id}`);
      cy.contains('h1', `Job #${job.id}`).should('be.visible');
    });
    // The files table and the log have loaded.
    cy.get('tr[id^="file-"]').should('have.length', 7);
    cy.contains('h2', 'Log').closest('section').find('ol li').should('have.length.greaterThan', 0);
    fitsThePhone();
  });
});
