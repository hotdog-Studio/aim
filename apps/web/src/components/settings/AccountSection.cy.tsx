import { AccountSection } from './AccountSection.tsx';

/** Spies on the page's own fetch: a request the section never makes is then provably absent. */
function spyFetch(): void {
  cy.window().then((win) => {
    cy.spy(win, 'fetch').as('fetch');
  });
}

function mount(envUser = false): void {
  cy.mount(<AccountSection username="admin" envUser={envUser} onLoggedOut={cy.stub().as('loggedOut')} />);
}

const input = (label: string) => cy.contains('label', label).find('input');

function fillPassword(current: string, next: string, confirm: string): void {
  input('Current password').type(current);
  input('New password').type(next);
  input('Confirm new password').type(confirm);
}

describe('<AccountSection>', () => {
  it('names the account, and says when AIM_USERNAME will reset its password', () => {
    mount();
    cy.contains('h2', 'Account and storage').should('be.visible');
    cy.contains('Signed in as').should('contain.text', 'admin');
    cy.contains('AIM_USERNAME').should('not.exist');
    mount(true);
    cy.contains('This account comes from AIM_USERNAME. A password changed here is reset at the next restart.')
      .should('have.class', 'text-amber-700');
  });

  it('says login is disabled under AIM_AUTH=off, with no password or sessions to manage, and keeps Clear thumbnails', () => {
    cy.mount(<AccountSection username="anonymous" envUser={false} authDisabled />);
    cy.contains('h2', 'Account and storage').should('be.visible');
    cy.contains('p', 'Login is disabled').should('have.text', 'Login is disabled (AIM_AUTH=off).');
    cy.contains('Signed in as').should('not.exist');
    cy.contains('Change password').should('not.exist');
    cy.contains('button', 'Log out everywhere').should('not.exist');
    cy.contains('button', 'Clear thumbnails').should('be.visible');
  });

  it('checks the new password before sending anything', () => {
    mount();
    spyFetch();
    for (const label of ['Current password', 'New password', 'Confirm new password']) {
      input(label).should('have.attr', 'type', 'password');
    }
    fillPassword('old-password', 'short', 'short');
    cy.contains('button', 'Change password').click();
    cy.contains('label', 'New password').parent().should('contain.text', 'Use at least 8 characters');
    input('New password').clear().type('long-enough-1');
    cy.contains('button', 'Change password').click();
    cy.contains('label', 'Confirm new password').parent().should('contain.text', 'The passwords do not match');
    cy.get('@fetch').should('not.have.been.called');
  });

  it('changes the password, then clears the form', () => {
    cy.intercept('POST', '/api/auth/password', { statusCode: 204 }).as('password');
    mount();
    fillPassword('old-password', 'long-enough-1', 'long-enough-1');
    cy.contains('button', 'Change password').click();
    cy.wait('@password').its('request.body').should('deep.equal', { current: 'old-password', new: 'long-enough-1' });
    cy.get('output').should('contain.text', 'Password changed');
    input('Current password').should('have.value', '');
    input('New password').should('have.value', '');
  });

  it('shows why the server refused the change, keeping what was typed', () => {
    cy.intercept('POST', '/api/auth/password', { statusCode: 400, body: { error: 'Current password is wrong' } });
    mount();
    fillPassword('wrong-password', 'long-enough-1', 'long-enough-1');
    cy.contains('button', 'Change password').click();
    cy.get('[role=alert]').should('contain.text', 'Current password is wrong');
    input('Current password').should('have.value', 'wrong-password');
    cy.contains('Password changed').should('not.exist');
  });

  it('logs out everywhere only after the inline confirm', () => {
    cy.intercept({ method: 'POST', pathname: '/api/auth/logout', query: { all: '1' } }, { statusCode: 204 }).as('logout');
    mount();
    spyFetch();
    cy.contains('button', 'Log out everywhere').should('have.class', 'text-red-700').click();
    cy.contains('button', 'Cancel').click();
    cy.get('@fetch').should('not.have.been.called');
    cy.contains('button', 'Log out everywhere').click();
    cy.contains('Log out on every device, this one too?').should('be.visible');
    cy.contains('button', 'Yes, log out everywhere').click();
    cy.wait('@logout');
    cy.get('@loggedOut').should('have.been.calledOnce');
  });

  it('clears the thumbnails after the inline confirm, and shows a failure inline', () => {
    cy.intercept('POST', '/api/thumbs/clear', { statusCode: 503, body: { error: 'Import service restarting' } }).as('clear');
    mount();
    cy.contains('button', 'Clear thumbnails').click();
    cy.contains('button', 'Yes, clear').click();
    cy.wait('@clear');
    cy.get('[role=alert]').should('contain.text', 'Import service restarting');
    cy.intercept('POST', '/api/thumbs/clear', { statusCode: 204 }).as('cleared');
    cy.contains('button', 'Yes, clear').click();
    cy.wait('@cleared');
    cy.get('output').should('contain.text', 'Thumbnails cleared');
    cy.contains('button', 'Yes, clear').should('not.exist');
  });
});
