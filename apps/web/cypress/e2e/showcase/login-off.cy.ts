// Showcase: login off (inventory row 8). scripts/showcase.mjs runs this spec alone on a restart of the stack with AIM_AUTH=off
// (docker-compose.demo.hooks.yml reads AIM_SHOWCASE_AUTH), after the other specs: no Log out, no user name, the bell stays (R441).
import { shoot } from '../../support/showcase.ts';

describe('showcase: login off', () => {
  it('a page with no login: no Log out, no user name, the bell stays', () => {
    cy.visit('/');
    cy.get('header a[href="/notifications"]').should('be.visible');
    cy.contains('header button, header a', 'Log out').should('not.exist');
    cy.contains('header span', 'tom').should('not.exist');
    shoot('login-off/dashboard', { base: true });
  });

  it('the Jobs page with no login', () => {
    cy.visit('/jobs');
    cy.contains('h1', 'Jobs').should('be.visible');
    cy.contains('header button, header a', 'Log out').should('not.exist');
    shoot('login-off/jobs');
  });
});
