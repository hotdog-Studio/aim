import { mount } from 'cypress/react';
// The app's Tailwind build, so mounted components look as they do in the app.
import '../../src/app/globals.css';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Cypress declares its command types in this namespace
  namespace Cypress {
    interface Chainable {
      mount: typeof mount;
    }
  }
}

Cypress.Commands.add('mount', mount);
