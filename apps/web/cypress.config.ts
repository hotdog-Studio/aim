import path from 'node:path';
import { defineConfig } from 'cypress';
import { e2eTasks } from './cypress/tasks.ts';
import { showcaseTasks } from './cypress/showcase-tasks.ts';

// Two testing types; paths here are relative to apps/web.
// - component: the client components, mounted by the Next preset. Cypress has no Turbopack
//   support, so the preset runs on webpack.
// - e2e (plan Task 58): the built image's stack (docker-compose.e2e.yml) through the browser, at
//   CYPRESS_BASE_URL. Every runner sets it: Jenkins to this executor's alias on nginx_net, the local
//   mirror (scripts/preflight-image.mjs) to the port it reads back; by hand the compose file
//   publishes 127.0.0.1:8000 (R177). The push run never picks up cypress/e2e/nightly/** (R189):
//   the nightly job sets AIM_E2E_NIGHTLY=1, which runs those specs and only those, each lane
//   naming its own with --spec (each needs its lane's stack: Jenkinsfile.nightly, preflight:nightly).
// On CI each type writes junit where its Jenkins Report stage reads it, under results/ at the repo root.
const junit = (dir: string) =>
  process.env.CI ? { reporter: 'junit', reporterOptions: { mochaFile: `../../results/${dir}/[hash].xml` } } : {};
const nightly = process.env.AIM_E2E_NIGHTLY === '1';
// The local showcase (Task 180, D29/D36): `corepack pnpm showcase` sets AIM_E2E_SHOWCASE=1, which runs cypress/e2e/showcase/** and only
// those, against its own stack (docker-compose.demo.yml + docker-compose.demo.hooks.yml), and AIM_SHOWCASE_DIR, the run's folder:
// every screenshot is written under <dir>/raw/<spec>/<screen>/<state>/<look>.png, which scripts/showcase-index.mjs moves to
// <dir>/shots/<screen>/<state>/<look>.png. The push run and the nightly lanes never pick them up.
const showcase = process.env.AIM_E2E_SHOWCASE === '1';
const SHOWCASE_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const showcaseDir = process.env.AIM_SHOWCASE_DIR ?? path.resolve('..', '..', 'results', 'showcase', 'scratch');

function specPattern(): string {
  if (showcase) return 'cypress/e2e/showcase/**/*.cy.ts';
  return nightly ? 'cypress/e2e/nightly/**/*.cy.ts' : 'cypress/e2e/**/*.cy.ts';
}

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
    ...junit('cypress-component'),
  },
  e2e: {
    baseUrl: process.env.CYPRESS_BASE_URL ?? 'http://127.0.0.1:8000',
    specPattern: specPattern(),
    excludeSpecPattern: nightly || showcase ? [] : ['cypress/e2e/nightly/**', 'cypress/e2e/showcase/**'],
    screenshotsFolder: showcase ? path.join(showcaseDir, 'raw') : 'cypress/screenshots',
    // The showcase runs Cypress twice (the login-off stage too) into one folder; a second run must not empty what the first took.
    trashAssetsBeforeRuns: !showcase,
    // A camera task copies a card through `docker compose exec`, which a busy host answers slowly.
    taskTimeout: showcase ? 180_000 : 60_000,
    // The upload card is labelled from the browser's user agent ("Windows · Chrome"): one fixed agent, so the pictures do not say which host took them.
    ...(showcase ? { userAgent: SHOWCASE_USER_AGENT } : {}),
    supportFile: 'cypress/support/e2e.ts',
    // A desktop size, for the component block's reason: the job pages are wide tables.
    viewportWidth: 1280,
    viewportHeight: 800,
    // A real stack: pages render on the server and live state arrives over SSE, a while after
    // the request that caused it.
    defaultCommandTimeout: 10_000,
    // The web gives the worker 30 s for a test hook (a plug copies a card, a reset waits for jobs).
    responseTimeout: 45_000,
    // The nightly Immich lane's Immich and ntfy as this machine reaches them, which a spec reads with
    // Cypress.expose(): the ports scripts/preflight-nightly.mjs read back, or on Jenkins this
    // build's aliases on nginx_net; by hand the ports docker-compose.e2e.immich.yml publishes.
    // CYPRESS_A11Y_SHOTS=1 has the a11y specs take the visual pass as well (support/visual.ts):
    // screenshots of every state and their measurements under cypress/screenshots/; off on every push.
    expose: {
      immichUrl: process.env.AIM_E2E_IMMICH_URL ?? 'http://127.0.0.1:2283',
      ntfyUrl: process.env.AIM_E2E_NTFY_URL ?? 'http://127.0.0.1:2586',
      a11yShots: process.env.CYPRESS_A11Y_SHOTS === '1',
      // The showcase's frozen instant and the instant its seeded history counts back from (an ISO string; scripts/showcase.mjs).
      showcaseAt: process.env.AIM_SHOWCASE_AT ?? '',
    },
    setupNodeEvents(on, config) {
      // cy.task paths are relative to the repo root, two levels up (R182); its polls ask the stack
      // at the base URL the specs visit.
      const repoRoot = path.resolve(config.projectRoot, '..', '..');
      const tasks = e2eTasks(repoRoot, config.baseUrl ?? '');
      if (!showcase) {
        on('task', tasks);
        return;
      }
      const mine = showcaseTasks(repoRoot, showcaseDir, config.baseUrl ?? '', process.env.AIM_E2E_ALIAS ?? 'aim-showcase');
      // Stored drop sources keep their folders: the e2e reset would remove `inbox` and `moved` with the rest of ./e2e/drop.
      on('task', { ...tasks, ...mine, dropClear: mine.showcaseClear });
    },
    ...junit('cypress-e2e'),
  },
  video: false,
  allowCypressEnv: false,
});
