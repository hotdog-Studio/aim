import { LoginForm } from './LoginForm.tsx';

const fill = (username: string, password: string): void => {
  cy.get('input[name=username]').type(username);
  cy.get('input[name=password]').type(password);
};

describe('<LoginForm mode="login">', () => {
  it('shows the 401 message inline and posts remember: false by default', () => {
    cy.intercept('POST', '/api/auth/login', { statusCode: 401, body: { error: 'Invalid username or password' } }).as(
      'login',
    );
    cy.mount(<LoginForm mode="login" />);
    cy.get('input[name=confirm]').should('not.exist');
    fill('admin', 'wrong-password');
    cy.contains('button', 'Sign in').click();
    cy.wait('@login').its('request.body').should('deep.equal', {
      username: 'admin',
      password: 'wrong-password',
      remember: false,
    });
    cy.get('[role=alert]').should('have.text', 'Invalid username or password');
  });

  it('shows the server message when rate-limited (429)', () => {
    cy.intercept('POST', '/api/auth/login', {
      statusCode: 429,
      body: { error: 'Too many attempts. Try again in 15 min', retry_after_s: 900 },
    }).as('login');
    cy.mount(<LoginForm mode="login" />);
    fill('admin', 'wrong-password');
    cy.contains('button', 'Sign in').click();
    cy.wait('@login');
    cy.get('[role=alert]').should('contain', 'Too many attempts');
  });

  it('posts remember: true when "Remember me" is checked', () => {
    cy.intercept('POST', '/api/auth/login', { statusCode: 401, body: { error: 'Invalid username or password' } }).as(
      'login',
    );
    cy.mount(<LoginForm mode="login" />);
    fill('admin', 'hunter2-hunter2');
    cy.contains('label', 'Remember me').find('input[type=checkbox]').check();
    cy.contains('button', 'Sign in').click();
    cy.wait('@login').its('request.body.remember').should('equal', true);
  });
});

describe('<LoginForm mode="setup">', () => {
  it('shows a confirm field and blocks a mismatch before any request', () => {
    // A spy handler records the request without replying; it must never be called here.
    cy.intercept('POST', '/api/auth/setup', cy.spy().as('setup'));
    cy.mount(<LoginForm mode="setup" />);
    fill('admin', 'password-one');
    cy.get('input[name=confirm]').should('have.attr', 'type', 'password').type('password-two');
    cy.contains('button', 'Create account').click();
    cy.get('[role=alert]').should('have.text', 'Passwords do not match');
    cy.get('@setup').should('not.have.been.called');
  });

  it('posts matching passwords to /api/auth/setup and shows its error inline', () => {
    cy.intercept('POST', '/api/auth/setup', {
      statusCode: 400,
      body: { error: 'Password must be at least 8 characters' },
    }).as('setup');
    cy.mount(<LoginForm mode="setup" />);
    cy.contains('label', 'Remember me').should('not.exist');
    fill('admin', 'short');
    cy.get('input[name=confirm]').type('short');
    cy.contains('button', 'Create account').click();
    cy.wait('@setup')
      .its('request.body')
      .should('deep.equal', { username: 'admin', password: 'short', confirm: 'short' });
    cy.get('[role=alert]').should('have.text', 'Password must be at least 8 characters');
  });
});
