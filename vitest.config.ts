import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The folders test discovery skips, written out: vitest 4's default list holds only node_modules and .git (vitest 3's also
// held dist, cypress and others). Here: the dependencies, git, and the build output (dist, and the web's .next).
const TEST_EXCLUDE = ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/.next/**'];
// core and worker also skip any cypress folder. The web project does not: it also runs the e2e suite's node-side tests
// (apps/web/cypress/*.test.ts, R182); the Cypress specs there are *.cy.* and never match the include.
const TEST_EXCLUDE_NO_CYPRESS = [...TEST_EXCLUDE, '**/cypress/**'];

// Each project is named outright (`--project core`), not by a slice of its path. There is no `passWithNoTests`:
// vitest reads it only from the root config (a project's own value is ignored, checked on 3.2), and a run that finds
// no test at all is a misconfigured filter or glob that should fail, not pass (SW-A-09).
const project = (name: string, dir: string, globalSetup: string[] = [], exclude: string[] = TEST_EXCLUDE_NO_CYPRESS, setupFiles: string[] = [], env: Record<string, string> = {}) => ({
  extends: true as const,
  test: { name, root: dir, globalSetup, exclude, setupFiles, env },
});

// The repository root as a glob prefix: forward slashes, a trailing slash, glob characters escaped. The escaping must equal
// tinyglobby's own escaping of the root (`escapePath`), which finds the files no test loaded: a character escaped by one and not
// the other makes that search miss every such file, silently. So ( ) [ ] { } * ? | always, and ! + @ only before a "(".
const COVERAGE_ROOT = fileURLToPath(new URL('.', import.meta.url)).replaceAll('\\', '/').replaceAll(/[()[\]{}*?|]|[!+@](?=\()/g, String.raw`\$&`);
// The source files of a tree: .js .cjs .mjs .jsx .ts .cts .mts .tsx. The file-type filter is exact only for files no test loaded (the search that finds them); for a file a test did load, vitest
// matches the pattern as a prefix.
const SOURCE_FILES = '**/*.?(c|m)[jt]s?(x)';

export default defineConfig({
  // `@test/*` is the repo root's `test/*` (the shared helpers); tsconfig.base.json has the same alias for the type check.
  resolve: { alias: { '@test': fileURLToPath(new URL('./test', import.meta.url)) } },
  test: {
    globals: true,
    environment: 'node',
    projects: [
      project('core', 'packages/core'),
      project('worker', 'apps/worker', ['../../test/global-setup.ts'], TEST_EXCLUDE_NO_CYPRESS, ['./test/hermetic-tools.ts']),
      project('web', 'apps/web', [], TEST_EXCLUDE),
      // Electron's program is fetched the first time anything loads the package: with this set a module that does fails loudly and downloads nothing (imports.test.ts).
      project('desktop', 'apps/desktop', [], TEST_EXCLUDE_NO_CYPRESS, [], { ELECTRON_SKIP_BINARY_DOWNLOAD: '1' }),
    ],
    // On CI (Jenkins sets CI=true) the junit report is written to results/vitest/test-results.xml, the file the Jenkinsfile publishes. The path is
    // the top-level `outputFile` option, NOT the reporter's own `{ outputFile }`: the reporter's own option beats the command line's
    // `--outputFile.junit=<path>` (vitest's JUnitReporter reads `this.options.outputFile ?? config.outputFile.junit`), and the real-tool lanes name their own
    // report that way (scripts/preflight-lane-native.mjs, scripts/lane-run.mjs, scripts/preflight-loop.mjs): under CI=true theirs went to this path instead,
    // over the unit stage's report, and the lane found none. scripts/vitest-report.test.mjs starts vitest in each state.
    reporters: process.env.CI ? ['default', 'junit'] : ['default'],
    ...(process.env.CI ? { outputFile: { junit: 'results/vitest/test-results.xml' } } : {}),
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: 'coverage',
      // What is measured (D127): every source file of the four trees whose coverage Sonar counts, whether a test loaded it or not;
      // a file no test loads is reported at 0 % (vitest 4 has no `all` option: without an `include` it reports only the files a
      // test loaded). vitest 4 matches these patterns anywhere in a file's ABSOLUTE path, so each one starts at the repository
      // root: nothing outside the four trees can match, such as the repository copies under .claude/worktrees in the main
      // checkout, a build folder or the scripts.
      include: ['packages/core/src', 'apps/worker/src', 'apps/web/src', 'apps/desktop/src'].map((tree) => `${COVERAGE_ROOT}${tree}/${SOURCE_FILES}`),
      // Tests, specs, the Cypress component specs beside the components, declaration files, and a dot folder inside a tree (vitest 3
      // left dot folders out and Sonar does not count them; this pattern also starts at the root, as the checkout's own path may
      // hold a dot folder).
      exclude: ['**/*.{test,spec}.?(c|m)[jt]s?(x)', '**/*.cy.?(c|m)[jt]s?(x)', '**/*.d.ts', `${COVERAGE_ROOT}**/.*/**`],
      // The gate (spec: coverage on src/server only, about 80 % of lines). A per-glob threshold, so
      // every package stays in coverage/lcov.info for Sonar; `test:ci` (Jenkins) and `test:coverage`
      // fail when the web's server code drops below it.
      thresholds: { 'apps/web/src/server/**': { lines: 80 } },
    },
  },
});
