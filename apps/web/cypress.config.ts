import { defineConfig } from 'cypress';

// Component tests only; the e2e lane arrives with the compose stack.
// Cypress has no Turbopack support, so the Next preset runs on webpack.
export default defineConfig({
  component: {
    devServer: { framework: 'next', bundler: 'webpack' },
    specPattern: 'src/**/*.cy.tsx',
    supportFile: 'cypress/support/component.tsx',
    indexHtmlFile: 'cypress/support/component-index.html',
    // Cypress mounts at 500x500 by default, where a table with a details block overflows its
    // scrolling wrapper and a header clipped out of that box fails `be.visible`; how much is
    // clipped depends on the host's fonts (it did on Jenkins, not here). Mount at a desktop size.
    viewportWidth: 1280,
    viewportHeight: 800,
  },
  video: false,
  allowCypressEnv: false,
  // Jenkins reads results/cypress-component/*.xml at the repo root (paths here are relative to apps/web).
  ...(process.env.CI
    ? { reporter: 'junit', reporterOptions: { mochaFile: '../../results/cypress-component/[hash].xml' } }
    : {}),
});
