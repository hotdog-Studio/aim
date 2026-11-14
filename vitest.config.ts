import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

// Each project is named outright (`--project core`), not by a slice of its path. There is no `passWithNoTests`:
// vitest reads it only from the root config (a project's own value is ignored, checked on 3.2), and a run that finds
// no test at all is a misconfigured filter or glob that should fail, not pass (SW-A-09).
const project = (name: string, dir: string, globalSetup: string[] = [], exclude: string[] = configDefaults.exclude, setupFiles: string[] = []) => ({
  extends: true as const,
  test: { name, root: dir, globalSetup, exclude, setupFiles },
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
    projects: [
      project('core', 'packages/core'),
      project('worker', 'apps/worker', ['../../test/global-setup.ts'], configDefaults.exclude, ['./test/hermetic-tools.ts']),
      project('web', 'apps/web', [], WEB_EXCLUDE),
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
