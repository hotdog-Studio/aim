import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const project = (dir: string, globalSetup: string[] = [], exclude: string[] = configDefaults.exclude) => ({
  extends: true as const,
  test: { name: dir.split('/')[1], root: dir, globalSetup, exclude },
});

// The web project also runs the e2e suite's node-side tests (apps/web/cypress/*.test.ts, R182), so
// cypress/ is not excluded there; the Cypress specs are *.cy.* and never match the include.
const WEB_EXCLUDE = configDefaults.exclude.filter((p) => p !== '**/cypress/**');

export default defineConfig({
  // `@test/*` is the repo root's `test/*` (the shared helpers); tsconfig.base.json has the same alias for the type check.
  resolve: { alias: { '@test': fileURLToPath(new URL('./test', import.meta.url)) } },
  test: {
    globals: true,
    environment: 'node',
    passWithNoTests: true,
    projects: [
      project('packages/core'),
      project('apps/worker', ['../../test/global-setup.ts']),
      project('apps/web', [], WEB_EXCLUDE),
    ],
    reporters: process.env.CI
      ? ['default', ['junit', { outputFile: 'results/vitest/test-results.xml' }]]
      : ['default'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: 'coverage',
      // The gate (spec: coverage on src/server only, about 80 % of lines). A per-glob threshold, so
      // every package stays in coverage/lcov.info for Sonar; `test:ci` (Jenkins) and `test:coverage`
      // fail when the web's server code drops below it.
      thresholds: { 'apps/web/src/server/**': { lines: 80 } },
    },
  },
});
