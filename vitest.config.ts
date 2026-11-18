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

// The repository root as a glob prefix: forward slashes, a trailing slash, glob characters escaped.
const COVERAGE_ROOT = fileURLToPath(new URL('.', import.meta.url)).replaceAll('\\', '/').replaceAll(/[()[\]{}*?!+@]/g, String.raw`\$&`);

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
      // Every source file, loaded by a test or not. vitest 3 did this by default (`all: true`, `include: ['**']`, its `extension` and
      // `exclude` lists); vitest 4 removed `all` and its defaults, and without an `include` the report names only the files a test
      // loaded, so a source file no test touches would be missing from lcov.info and from the threshold below instead of counting at 0 %.
      // The two lists are vitest 3.2's defaults written out, less its three patterns for virtual modules (they name no file) and its
      // `**/[.]**` for dot folders. vitest 4 matches a pattern anywhere in the ABSOLUTE path (picomatch `contains`), where vitest 3
      // matched from the repository root: the patterns that were root-relative carry the root here (COVERAGE_ROOT), and the dot folders that
      // can hold source files in this repository (`.next`, `.superpowers`) are named instead.
      include: ['**/*.{js,cjs,mjs,ts,mts,tsx,jsx,vue,svelte,marko,astro}'],
      exclude: [
        '**/node_modules/**',
        '**/.next/**',
        `${COVERAGE_ROOT}.superpowers/**`,
        `${COVERAGE_ROOT}coverage/**`,
        `${COVERAGE_ROOT}dist/**`,
        `${COVERAGE_ROOT}packages/*/test?(s)/**`,
        '**/*.d.ts',
        `${COVERAGE_ROOT}cypress/**`,
        `${COVERAGE_ROOT}test?(s)/**`,
        `${COVERAGE_ROOT}test?(-*).?(c|m)[jt]s?(x)`,
        '**/*{.,-}{test,spec,bench,benchmark}?(-d).?(c|m)[jt]s?(x)',
        '**/__tests__/**',
        '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
        '**/vitest.{workspace,projects}.[jt]s?(on)',
        '**/.{eslint,mocha,prettier}rc.{?(c|m)js,yml}',
      ],
      // The gate (spec: coverage on src/server only, about 80 % of lines). A per-glob threshold, so
      // every package stays in coverage/lcov.info for Sonar; `test:ci` (Jenkins) and `test:coverage`
      // fail when the web's server code drops below it.
      thresholds: { 'apps/web/src/server/**': { lines: 80 } },
    },
  },
});
