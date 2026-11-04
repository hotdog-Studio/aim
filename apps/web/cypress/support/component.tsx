import { mount } from 'cypress/react';
// The app's Tailwind build, so mounted components look as they do in the app.
import '../../src/app/globals.css';
// The accessibility commands (axe, the colour scheme, the keyboard), as the e2e suite has them.
import './a11y.ts';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Cypress declares its command types in this namespace
  namespace Cypress {
    interface Chainable {
      mount: typeof mount;
    }
  }
}

Cypress.Commands.add('mount', mount);
