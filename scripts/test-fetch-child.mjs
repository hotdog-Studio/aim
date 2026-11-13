// A child process for scripts/tools-fetch.test.mjs (Task W3-fetch): runs the fetch command against a loopback server and ends ITSELF, as a kill
// would, between the unpacking and the move into place, so the test can look at what a killed run leaves behind. Never run by anything else.
// The test passes everything in AIM_TEST_FETCH as JSON: `{ root, manifest, platform, arch, only }`.
import process from 'node:process';
import { loopbackRequest } from './test-loopback.mjs';
import { downloadFile } from './tools-download.mjs';
import { fetchTools } from './tools-fetch.mjs';

const input = JSON.parse(process.env.AIM_TEST_FETCH ?? '{}');
await fetchTools(
  { root: input.root, platform: input.platform, arch: input.arch, only: input.only },
  {
    manifest: input.manifest,
    download: downloadFile,
    request: loopbackRequest,
    run: () => ({ status: 1 }),
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    env: process.env,
    log: () => undefined,
    progress: () => undefined,
    hooks: { beforeRename: () => process.exit(137) },
  },
);
process.exit(0); // not reached when the hook fires
