// A child process for scripts/tools-fetch.test.mjs (Task W3-fetch): runs the fetch command against a loopback server and ends ITSELF, as a kill
// would, between the unpacking and the move into place, so the test can look at what a killed run leaves behind. Never run by anything else.
// The test passes everything in AIM_TEST_FETCH as JSON: `{ root, manifest, platform, arch, only }`.
import process from 'node:process';
import { loopbackRequest } from './test-loopback.mjs';
import { downloadFile } from './tools-download.mjs';
import { fetchTools } from './tools-fetch.mjs';

import { fakeMsiexec, fakePython } from './test-fake-tools.mjs';

const input = JSON.parse(process.env.AIM_TEST_FETCH ?? '{}');
const killAt = input.killAt;
const end = (stage) => {
  if (stage === killAt) process.exit(137);
};
await fetchTools(
  { root: input.root, platform: input.platform, arch: input.arch, only: input.only },
  {
    manifest: input.manifest,
    download: downloadFile,
    request: loopbackRequest,
    run: (file, args) => fakePython({ hook: end }, file, args, input.platform),
    runInstaller: (file, args) => {
      end('installer-started');
      return Promise.resolve(fakeMsiexec('ok', args, '.exe'));
    },
    systemDirectory: () => String.raw`C:\Windows\System32`,
    identityOf: (pid) => Promise.resolve(pid === process.pid ? 'child' : undefined),
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    programNeeds: (file) => Promise.resolve({ program: file, unmet: [], delayed: [], unreadable: [], read: 1 }), // the stand-in programs are not PE images
    env: { PATH: input.pyDir ?? '' },
    log: () => undefined,
    progress: () => undefined,
    hooks: { stage: (name, stage) => end(stage) },
  },
);
process.exit(0); // not reached when the hook fires
