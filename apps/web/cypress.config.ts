import { defineConfig } from 'cypress';

// Component tests only; the e2e lane arrives with the compose stack.
// Cypress has no Turbopack support, so the Next preset runs on webpack.
export default defineConfig({
  component: {
    devServer: { framework: 'next', bundler: 'webpack' },
    specPattern: 'src/**/*.cy.tsx',
    supportFile: 'cypress/support/component.tsx',
    indexHtmlFile: 'cypress/support/component-index.html',
  },
  video: false,
  allowCypressEnv: false,
  // Jenkins reads results/cypress-component/*.xml at the repo root (paths here are relative to apps/web).
  ...(process.env.CI
    ? { reporter: 'junit', reporterOptions: { mochaFile: '../../results/cypress-component/[hash].xml' } }
    : {}),
});
