// Showcase: login off (inventory row 8). scripts/showcase.mjs runs this spec alone on a restart of the stack with AIM_AUTH=off
// (docker-compose.demo.hooks.yml reads AIM_SHOWCASE_AUTH), after the other specs: no Log out, no user name, the bell stays (R441).
// Every state starts from a reset stack, so its pictures do not depend on the spec that ran before.
import { shoot } from '../../support/showcase.ts';

/** Login is off, so the reset needs no session: the anonymous one's CSRF token is "off" (R65). */
function resetLoginOff(): void {
  cy.task('dropClear', undefined, { log: false });
  cy.task('cameraUnplug', undefined, { log: false });
  cy.task('resetStack', { session: { cookie: '', csrf: 'off' }, intervalMs: 250, timeoutMs: 30_000 }, { log: false, timeout: 80_000 }).then((answer) => {
    expect((answer as { status: number }).status, 'POST /api/test/reset').to.eq(204);
  });
}

describe('showcase: login off', () => {
  beforeEach(() => {
    resetLoginOff();
  });

  it('a page with no login: no Log out, no user name, the bell stays', () => {
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    cy.get('header a[href="/notifications"]').should('be.visible');
    cy.contains('header button, header a', 'Log out').should('not.exist');
    cy.contains('header span', 'tom').should('not.exist');
    shoot('login-off/dashboard', { base: true });
  });

  it('the Jobs page with no login', () => {
    cy.visit('/jobs');
    cy.contains('h1', 'Jobs').should('be.visible');
    cy.contains('p', 'No imports yet').should('be.visible');
    cy.contains('header button, header a', 'Log out').should('not.exist');
    shoot('login-off/jobs');
  });
});
