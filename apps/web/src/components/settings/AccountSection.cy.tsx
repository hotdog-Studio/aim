import { WindowProvider } from '../WindowContext.tsx';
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

// Design 6.4, D104: the app window is signed in with no user, so the section offers the browser sign-in instead.
describe('<AccountSection> in the app window', () => {
  function mountInWindow(browserUsername: string | null): void {
    cy.mount(
      <WindowProvider browserUsername={browserUsername}>
        <AccountSection username="" envUser={false} onCreated={cy.stub().as('created')} />
      </WindowProvider>,
    );
  }

  function fill(username: string, password: string, confirm: string): void {
    input('Username').type(username);
    input('Password').type(password);
    input('Confirm password').type(confirm);
  }

  it('offers the browser sign-in form while no user exists, and nothing about a password change or sessions', () => {
    mountInWindow(null);
    cy.contains('h3', 'Browser sign-in').should('be.visible');
    cy.contains('Signed in as').should('not.exist');
    cy.contains('Change password').should('not.exist');
    cy.contains('button', 'Log out everywhere').should('not.exist');
    cy.contains('Sign out all browsers').should('not.exist');
    input('Username').should('have.attr', 'type', 'text');
    input('Password').should('have.attr', 'type', 'password');
    input('Confirm password').should('have.attr', 'type', 'password');
    cy.contains('button', 'Create browser sign-in').should('be.visible');
    cy.contains('button', 'Clear thumbnails').should('be.visible');
  });

  it("checks the passwords with the setup page's messages before sending anything", () => {
    mountInWindow(null);
    spyFetch();
    fill('admin', 'long-enough-1', 'long-enough-2');
    cy.contains('button', 'Create browser sign-in').click();
    cy.get('[role=alert]').should('have.text', 'Passwords do not match');
    input('Password').clear().type('short');
    input('Confirm password').clear().type('short');
    cy.contains('button', 'Create browser sign-in').click();
    cy.get('[role=alert]').should('have.text', 'Password must be at least 8 characters');
    cy.get('@fetch').should('not.have.been.called');
    cy.get('@created').should('not.have.been.called');
  });

  it('creates the first user through the setup route, then tells the page', () => {
    cy.intercept('POST', '/api/auth/setup', { statusCode: 201, body: { username: 'admin' } }).as('setup');
    mountInWindow(null);
    fill('admin', 'long-enough-1', 'long-enough-1');
    cy.contains('button', 'Create browser sign-in').click();
    cy.wait('@setup').its('request.body').should('deep.equal', {
      username: 'admin',
      password: 'long-enough-1',
      confirm: 'long-enough-1',
    });
    cy.get('@created').should('have.been.calledOnce');
  });

  it("shows the server's refusal inline and stays on the form", () => {
    cy.intercept('POST', '/api/auth/setup', { statusCode: 409, body: { error: 'Setup is already complete' } }).as('setup');
    mountInWindow(null);
    fill('admin', 'long-enough-1', 'long-enough-1');
    cy.contains('button', 'Create browser sign-in').click();
    cy.wait('@setup');
    cy.get('[role=alert]').should('have.text', 'Setup is already complete');
    cy.get('@created').should('not.have.been.called');
    cy.contains('button', 'Create browser sign-in').should('be.enabled');
  });

  it('says browser sign-in is set up, and for which user', () => {
    mountInWindow('admin');
    cy.contains('h3', 'Browser sign-in').should('be.visible');
    cy.contains('p', 'Browser sign-in is set up for').should('contain.text', 'admin');
    cy.contains('Create browser sign-in').should('not.exist');
    cy.contains('AIM_USERNAME').should('not.exist');
    cy.contains('h3', 'Change password').should('not.exist');
    cy.contains('button', 'Log out everywhere').should('not.exist');
    cy.contains('Current password').should('not.exist');
  });

  it('warns that a password set for the AIM_USERNAME account is reset at the next start', () => {
    cy.mount(
      <WindowProvider browserUsername="admin">
        <AccountSection username="" envUser />
      </WindowProvider>,
    );
    cy.contains('This account comes from AIM_USERNAME. A password changed here is reset at the next restart.').should('be.visible');
  });

  it('changes the browser password with no current password: two fields, checked first, then one request with `new` alone', () => {
    cy.intercept('POST', '/api/auth/password', { statusCode: 204 }).as('password');
    mountInWindow('admin');
    spyFetch();
    cy.contains('h3', 'Change browser password').should('be.visible');
    cy.contains('label', 'Current password').should('not.exist');
    input('New password').should('have.attr', 'type', 'password');
    input('Confirm new password').should('have.attr', 'type', 'password');
    input('New password').type('short');
    input('Confirm new password').type('short');
    cy.contains('button', 'Change browser password').click();
    cy.contains('label', 'New password').parent().should('contain.text', 'Use at least 8 characters');
    input('New password').clear().type('long-enough-1');
    cy.contains('button', 'Change browser password').click();
    cy.contains('label', 'Confirm new password').parent().should('contain.text', 'The passwords do not match');
    cy.get('@fetch').should('not.have.been.called');
    input('Confirm new password').clear().type('long-enough-1');
    cy.contains('button', 'Change browser password').click();
    cy.wait('@password').its('request.body').should('deep.equal', { new: 'long-enough-1' });
    cy.get('output').should('contain.text', 'Password changed');
    input('New password').should('have.value', '');
  });

  it("shows the server's refusal of the browser password change, keeping what was typed", () => {
    cy.intercept('POST', '/api/auth/password', { statusCode: 400, body: { error: 'No browser sign-in is set up yet' } });
    mountInWindow('admin');
    input('New password').type('long-enough-1');
    input('Confirm new password').type('long-enough-1');
    cy.contains('button', 'Change browser password').click();
    cy.get('[role=alert]').should('contain.text', 'No browser sign-in is set up yet');
    input('New password').should('have.value', 'long-enough-1');
    cy.contains('Password changed').should('not.exist');
  });

  it('signs every browser out only after the inline confirm, with one request that is logout?all=1', () => {
    cy.intercept({ method: 'POST', pathname: '/api/auth/logout', query: { all: '1' } }, { statusCode: 204 }).as('logout');
    mountInWindow('admin');
    spyFetch();
    cy.contains('button', 'Sign out all browsers').should('have.class', 'text-red-700').click();
    cy.contains('button', 'Cancel').click();
    cy.get('@fetch').should('not.have.been.called');
    cy.contains('button', 'Sign out all browsers').click();
    cy.contains('Sign out every browser? This window stays signed in.').should('be.visible');
    cy.contains('button', 'Yes, sign out all browsers').click();
    cy.wait('@logout');
    cy.get('output').should('contain.text', 'Every browser is signed out');
  });

  it('shows a failed sign-out inline and keeps the confirm', () => {
    cy.intercept('POST', '/api/auth/logout*', { statusCode: 403, body: { error: 'CSRF token mismatch' } }).as('logout');
    mountInWindow('admin');
    cy.contains('button', 'Sign out all browsers').click();
    cy.contains('button', 'Yes, sign out all browsers').click();
    cy.wait('@logout');
    cy.get('[role=alert]').should('contain.text', 'CSRF token mismatch');
    cy.contains('button', 'Yes, sign out all browsers').should('be.visible');
    cy.contains('Every browser is signed out').should('not.exist');
  });

  it('offers neither while no browser user exists', () => {
    mountInWindow(null);
    cy.contains('Change browser password').should('not.exist');
    cy.contains('Sign out all browsers').should('not.exist');
  });

  it('is what it was in a browser, with no window context', () => {
    cy.mount(<AccountSection username="admin" envUser={false} />);
    cy.contains('Signed in as').should('contain.text', 'admin');
    cy.contains('Browser sign-in').should('not.exist');
  });

  it('still says login is disabled under AIM_AUTH=off, in the window or not', () => {
    cy.mount(
      <WindowProvider browserUsername={null}>
        <AccountSection username="anonymous" envUser={false} authDisabled />
      </WindowProvider>,
    );
    cy.contains('p', 'Login is disabled').should('be.visible');
    cy.contains('Browser sign-in').should('not.exist');
  });
});
