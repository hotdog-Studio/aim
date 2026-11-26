# Testing AIM

AIM is tested in four layers. Vitest runs the unit and integration tests, one config across
`packages/core`, `apps/worker`, `apps/web` and, since `v1.19.1`, `apps/desktop` (the Windows app's shell, which no test runs under a real Electron: [what the app has been shown](#what-the-desktop-app-has-and-has-not-been-shown)). Cypress runs the component tests and the end-to-end
tests, which drive the built Docker image through a browser. Every push runs all four without
hardware, using fake devices and fixture cards. Two more stages put the real tools behind those
fakes to work: the real-tool lane runs the suites that need rclone, restic, ffmpeg and the rest in
a cached image, and the loop stage mounts card images as loop devices on an agent that allows
privileged containers. A skipped loop stage makes a releasing build UNSTABLE. A nightly job adds
a real Immich server and a card plugged in as a loop device.

| Layer | Tool | Where | Covers |
| --- | --- | --- | --- |
| Unit | Vitest | `*.test.ts` beside the code | Pure logic: layout tokens, `lsblk` parsing, dedupe keys, settings schemas, Immich response mapping |
| Integration | Vitest, a real SQLite file, temp dirs | `*.test.ts` beside the code | The importer, exporters, migrations and queries, the worker's HTTP API and events, the web's route handlers |
| Component | Cypress component testing | `apps/web/src/**/*.cy.tsx` | Client components in isolation, with props, intercepted requests and a fake event stream |
| End to end | Cypress against the built image | `apps/web/cypress/e2e/*.cy.ts` | Whole flows through the browser: first run, imports, re-inserts, layouts, retries, cancels, settings, browser uploads, a fake camera, phone width |

The container's supervisor, `scripts/start.mjs`, has its own `node:test` suite,
`scripts/start.test.mjs`. It covers the web restarting with back-off while the worker keeps running; the back-off bounds come in
by env, so no case waits out a real delay (the SIGTERM cases run on Linux only). `scripts/start-supervisor.test.mjs` drives the
supervisor's logic with fake children and a fake clock; `scripts/start.test.mjs` runs the real file with real processes and
signals. The Windows stop is covered by four more suites, all in `test:scripts`: `scripts/start-stop.test.mjs` (the stop command with every
outcome and a fake clock, the helper handshake against the fake helper, the child environment, the config folder copy pinned to
`packages/core/src/platform.ts` by a table of platform and environment rows), `scripts/start-native.test.mjs` (a stand-in worker that serves
`/shutdown`, driven through the stop command on both platforms: the Windows twins of the POSIX-only signal cases),
`scripts/start-stop-loop.test.mjs` (the real worker under the real supervisor, 20 rounds of `POST /shutdown` together with an interrupt, each
asserting supervisor exit 0, no `.dirty-shutdown`, the lock released and nothing left running; about 30 seconds) and, on Windows only,
`scripts/start-job.test.mjs` and `scripts/start-console.test.mjs` (below).

## Setting up

You need Node 24.2 or newer (`engines.node`) and Docker. pnpm comes through corepack, at the version `package.json` pins, so
every command here is spelled `corepack pnpm …` and works without pnpm on `PATH`.

```sh
corepack pnpm install
```

The install downloads Cypress's binary. On Linux, exiftool (which the fixture cards and the worker's
date reading use) needs Perl.

## Unit and integration tests

```sh
corepack pnpm test                                              # everything, once
corepack pnpm exec vitest run --project worker                  # one project: core, worker, web or desktop
corepack pnpm exec vitest run apps/worker/src/lsblk.test.ts     # one file
corepack pnpm exec vitest --project core                        # watch mode
corepack pnpm test:scripts                                      # the scripts' node:test suites, check-rulings and the state-fetch check among them
corepack pnpm format <files>                                    # Prettier on the files you name
```

`corepack pnpm format <files>` runs Prettier on the files you name; it is not run over the whole repo. Each package type-checks
twice: `tsconfig.json` for the code and `tsconfig.test.json` for the tests (which alone get the Vitest globals).

- Tests mock only the edges: system commands (`apps/worker/src/sys.ts`), the clock and `fetch`.
  Everything else is real.
- **An assertion on a string that holds a temp path asserts on a whole argument, a parsed field, an anchored prefix or the product's whole phrase, never on a
  short substring.** A temp folder's name ends in six random characters, and a log line, a joined argument list or a cookie with a token can spell a short
  word by chance (`-wm` in `aim-metadata-wm3rS4`), so a `not.toContain('-wm')` on `args.join(' ')`, a `toContain('info')` on a line that holds the destination's
  path, or a `line.includes('nas')` beside a path under `.../nas/...` can pass or fail for no reason in the product. Assert on the argument list
  (`expect(args).not.toContain('-wm')`, which compares whole elements), on the field after a flag, on `^info: `, or on the phrase the product writes
  (`kept (not at every destination)`). The commit `ff3ddd5` (Sprint 18, wave 3) fixed seven groups of these and names each.
- Database tests use a fresh SQLite file in a temp dir, or `:memory:`, with the real migrations.
- `apps/worker/test/harness.ts` starts a whole worker in the test process, on a free port, with a
  temp config dir and fixture cards as fake devices, and drives it over HTTP. The rclone rc API gets a free loopback port too, given as a function
  (`rcloneAddr`) that the worker's rcd asks when it starts and asks again, once, when that port was taken in between (R735).
  `startRcloneFixture` and `startRcd`, for the suites that start an rcd themselves, pick a free port and try the start once more on
  a new one. Production starts the rcd on `127.0.0.1:5572` and, since `v1.19.5`, retries once on a free loopback port when 5572 is held; every real-rclone case now needs the child's own user name and password, which `Rcd` makes anew for each start (the suites that start an rcd themselves use `Rcd`, so they are unchanged).
- The web's route handlers are called directly with a `Request`. Routes that forward to the worker
  run against a stub worker (`apps/web/test/stub-worker.ts`), a small HTTP server in the test.
- `apps/web/src/openapi.test.ts` and `apps/worker/src/openapi.test.ts` keep [`openapi.yaml`](openapi.yaml) and [`openapi-worker.yaml`](openapi-worker.yaml)
  true: every route of the code is in the document and the other way round, the request bodies and query parameters that have a zod schema are that schema
  (`OPENAPI_UPDATE=1` rewrites them; [the API reference](api.md#for-developers) says how), and the row-shaped answers name every database column.
- The Immich exporter runs against MSW handlers that mimic the Immich API
  (`apps/worker/test/msw/immich.ts`).
- `apps/worker/test/contract/describeExporter.ts` is the contract every exporter passes. Writing and
  testing an exporter is in [plugins.md](plugins.md#testing-an-exporter-describeexporter).
- Write faults are injected at the edge too: `folder.test.ts` flips a byte in a copy with a `fs.createWriteStream` spy. A destination that
  fills mid-write is injected the same way, by a spy that destroys the stream with an `ENOSPC` error after the first chunk
  (`exporters/folder.enospc.test.ts`, `importer.enospc.test.ts`); the real-filesystem version needs the loop lane's vfat image and
  is not written.
- Camera tests run a fake `gphoto2` (`test/fixtures/bin/gphoto2`, a POSIX shell script) over a
  folder that stands in for the camera's storage. With `GPHOTO2_STATE_FILE` set (opt-in) the camera is present only while that
  folder holds a `store_*` folder, and a `KEY=VALUE` file read at each run sets `BUSY`, `MODEL`, `MAKER`, `PORT`, `SERIAL`,
  `LISTED` and `DELAY` as data, never evaluated, so a running container's camera can be plugged, unplugged and made busy without
  a restart; `GPHOTO2_MAKER`, `GPHOTO2_LISTED` and `GPHOTO2_DELAY` are the matching variables. The e2e stack uses that
  ([End-to-end tests](#end-to-end-tests)). Card-reader parsing uses real `lsblk -J` captures in `test/fixtures/lsblk/`.
- The camera rules are tested once, in the camera core, with a fake transport (`apps/worker/src/sources/camera/core.test.ts`); a transport's own tests then cover only its wire. Platform-dependent rules (the Windows name rule, the case and Unicode folding of twin names) run with every platform value on every machine.
  The PTP/IP client is tested against `apps/worker/test/fixtures/ptpip-responder.ts`, a PTP/IP "camera" written from the packet layouts that shares no code with the client: a listing, a batch, a cancel mid-object, a busy camera, an unreachable one, a refused operation code, hostile packets, a sparse object of 4 GiB and one byte that must arrive with the right size and hash, and dates with and
  without a zone suffix that must give one time under `TZ=UTC` and `TZ=America/New_York`; every timeout runs on a manual clock (`apps/worker/test/helpers/manual-timers.ts`), so a stalled camera is proved without waiting. `sources/ptpip/makers/guard.test.ts` fails when a file appears under `makers/` until its operation codes are pinned in it (none exist). The USB camera is tested through the real `WinHelper` client over the fake helper
  (`apps/worker/test/fixtures/fake-win-helper.mjs`, which answers the `wpd.*` commands from a `--wpd=<file>` script of devices, files and failures; `"canonicalDir": true` makes it spell the work folder as the file system does) and through an in-process stand-in (`apps/worker/test/helpers/scripted-wpd.ts`); a source test (`wpd.guard.test.ts`) fails on any helper command other than the four, and the helper's own
  source is read for the names of a write call. Two tests run the real `aim-helper.exe` on Windows only, against a machine with no device (`wpd.windows.test.ts`, `win-helper-wpd.windows.test.ts`: `wpd.list` is `[]`, an unknown device is `NOT_FOUND`), and the helper's self-test (`tools/win-helper/selftest/WpdSelfTest.cs`, compiled by the test helper only) compares its COM declarations with Windows's own type library.
  **What none of this proves** is what a real camera, phone or driver says: the helper's busy and gone codes are from documentation, not observed, and a camera's PTP/IP answers are what the stand-in was written to give. The owner's checks 14 to 17 ([below](#checks-only-the-owner-can-make)) are that proof.

### Lint, and the checks in `test:scripts`

`corepack pnpm lint` carries the Sonar rules that have failed quality gates as errors, so an implementer meets them in their own
run and not at the end of a gate: cognitive complexity above 15 (S3776), a nested conditional expression (S3358), a nested
template literal (S4624), a mutating `.sort()` or `.reverse()` on a value used again (S4043), a bare command name passed to a
process call (S4036), a shell string (S4721), a redundant `| undefined` on an optional property (S4782), a promise inside a `try` that is neither awaited nor `.catch`ed (S4822: keep the `try` for one synchronous call, or `await` inside it; `.then(a, b)` does not count), regular expressions
that backtrack badly (S5852, S8786), a `for…of` over a copy of a Set or array (S7747), `arr[arr.length - 1]` (S7755), `String.fromCharCode` and `charCodeAt` (S7758; unicorn's `prefer-code-point`), a one-character class such as `[\w]` (S6397), a `.sort()` or
`.toSorted()` of names with no compare function (S2871: write `(a, b) => a.localeCompare(b, 'en')`, so an output file lists in one order on every machine; typed code has
sonarjs's rule, the untyped scripts and `demo/` a syntax check; the test files may sort without one), an `async` function with no `await` (S7503; ESLint's
`require-await`) and a function passed straight to `.map`, `.filter` and the like, which would also get the index (S7727; unicorn's
`no-array-callback-reference`: write `.map((x) => f(x))`; a timer's `every` is told apart with the rule's `ignore: ['ticker']` option). The last two are
errors in the product code and the scripts, not in the test files. A synchronous body that an interface asks to return a Promise goes in `promised()` from
`@aim/core/util`, so a throw still rejects. In test
files, a test with no direct assertion (S2699) and a test file with no test (S2187). `eslint-plugin-sonarjs` has no rule for S7747 or
S7755, so `eslint-plugin-unicorn`'s `no-useless-spread` and `prefer-at` carry them (the plugin is pinned to major 65 until the
repo moves to ESLint 10). The sources and tests under `packages/core/src`, `apps/worker/src`, `apps/web/src` and
`apps/web/cypress` are linted with type information, which S4043, S4782 and S2699 need (the packages' `tsconfig.test.json` and
`apps/web/cypress/tsconfig.json`); everything else is linted without it: the scripts, `apps/worker/test`, `apps/web/test`, the root `test/` and the config files. That adds about 30 seconds, so a cold
`lint` takes up to a minute. Sprint 18's wave 1 failed its gate on 23 more, and these are errors now: a string with escaped backslashes (a
Windows path, a SID, an SDDL) written with `String.raw` (S7780; `unicorn/prefer-string-raw`: it cannot end in a backslash and does not
process `\n`, so check the bytes), a constant list used only for membership made a `Set` with `.has()` (S7776; `unicorn/prefer-set-has`), a
regular expression whose complexity is above 20 split into two (S5843; `sonarjs/regex-complexity`) — all three in product code and the
scripts, not in the test files — a length asserted with `toHaveLength(n)` and not `expect(x.length).toBe(n)` (S5906;
`sonarjs/prefer-specific-assertions`, test files) and a promise neither awaited nor returned (S9383; `@typescript-eslint/no-floating-promises`,
in the typed sources only, so the untyped scripts are read by eye: `.then(…)` on a promise gets a `.catch(…)`).
Three shapes stay out of lint, because the tree has too many of them: S9382 (an `await` in a loop; ESLint's `no-await-in-loop` would flag about
500 places, most of them sequences that are meant) keeps the same-line `// NOSONAR` with the reason; S3403 (a comparison of two different types;
`sonarjs/different-types-comparison` would flag 64 places, 41 of them outside tests, and reads types, so it never sees a script) means: after
`const [command] = argv.slice(2)` Sonar takes `command` for a string, so test `args.length` and do not compare it with `undefined`; and S6671 (a
promise rejected with something that may not be an `Error`; ESLint's core `prefer-promise-reject-errors` lets any variable through and
`@typescript-eslint/prefer-promise-reject-errors` would flag 5 places, two of them in `exporters/http.ts` where a timeout's `reason` is
rejected as it comes) means: reject with `new Error(…)`, or use `util.promisify` over a callback API and let it do the rejecting. A line that has to break a rule carries `// eslint-disable-next-line <rule> -- <reason>` and the `// NOSONAR` Sonar needs.
S6819 (a `role="status"` on an element: use `<output>`, which has the implicit status role and is a polite live region; the ejected card's line and the toasts are `<output>`, and its spec selects `output.sr-only`) is in no lint rule either. S6582 (an undefined check followed by a member of the same value) is not in lint either, because typescript-eslint's `prefer-optional-chain` is not turned on: `loaded === undefined || loaded.url !== url`
passes `lint`, and Sonar flags it (the fix was `1184a92`). Write `loaded?.url !== url` when `url` cannot be `undefined`, so a missing `loaded` still takes the early return.
`corepack pnpm lint` and `lint:report` start ESLint as `node --max-old-space-size=4096 node_modules/eslint/bin/eslint.js` (R1111): the type-reading
`@typescript-eslint/no-floating-promises` needs more than the 2 GB heap a Linux container's Node allows by default, and without the bound `eslint .` aborts with a V8
out-of-memory (exit 134), as the release gate of wave 1 found in `preflight:linux`. The bound is a ceiling, not a reservation; a machine with under about 4 GB
free could swap. `scripts/lint-script.test.mjs` pins it (and that no inline environment variable carries it, so it is the same in cmd, PowerShell and sh). Lint the merged
head before a gate starts: a rule added on one branch fails the files written on another, and that same gate found a `String.raw` error from a branch that
predated the rule.
The Sonar analyzer's Node.js heap is set the same way, in `sonar-project.properties`: `sonar.javascript.node.maxspace=4096` (R1169). Jenkins build 9 failed at the SonarQube Analysis stage, after 35.2 minutes and before the tag, with "Memory configuration: OS (7811 MB), Node.js (2240 MB)" and "the analysis will stop due to the Node.js process running out of memory (heap size limit 2240 MB)" on 970 JavaScript and TypeScript files (build 8: 927 files, passed at the same limit); the local gate had passed because a 16 GB PC defaults to 4288 MB. The gate on the fix logged "Configured Node.js --max-old-space-size=4096" (so the property is read), and build 10 logged "Memory configuration: OS (7811 MB), Node.js (4288 MB)" and its quality gate passed: one measurement. 4288 is not the 4096 that was set, and it is also the figure a 16 GB PC reports with no setting; what it is exactly (the old space plus the young generation is the reading) is not established, so 4096 is a ceiling, not a measured peak. `sonar.javascript.node.debugMemory=true` makes the next Jenkins run print the analyzer's real heap use: then set `maxspace` to about a third above it. When the file count grows again the next step is exclusions or a bigger agent (the Jenkins machine has 7.8 GB in all), not a bigger number.
`scripts/lint-rules.test.mjs` pins each rule with a failing and an allowed sample. It sets `TSESTREE_SINGLE_RUN=false` for its own process: with
`CI=true` (Jenkins sets it) typescript-eslint takes the process for a single command-line run and builds its programs from the files on disk, so a
sample linted at the path of an existing file reports that file's own text, not the sample. `corepack pnpm lint` itself is such a run and keeps the inference.

`corepack pnpm test:scripts` also runs two checks over the tracked sources:

- `scripts/check-rulings.mjs` fails on an `R<n>` cited in code, tests, scripts, pipeline or container files that has no entry in
  the [rulings register](superpowers/plans/rulings-register.md), or whose entry is SUPERSEDED or LOST, unless the same line cites
  the replacement the entry names. An entry that is RETIRED or UNUSED passes; `node scripts/check-rulings.mjs --list` prints those
  citations. Canon's "EOS R5", a quoted `'R5'` camera string and Hugin's `R0` are not rulings. Docs are not read. Code cites a
  deferred item or a sprint task by its task or decision (`Task 127b`, `D41`, `O10`), not by a bare ledger number: a convention,
  not a check.
- `scripts/check-state-fetches.mjs` fails on a component spec that counts the page's `/api/state` requests (it intercepts
  `/api/state` under an alias and reads `cy.get('@alias.all')`) without calling `holdStateFetches()` (R743). The check is per file.

Both list files with `git ls-files`, or walk the folder where there is no `.git` (the archive tree of `preflight:linux`).

`scripts/sdd/` holds the sprint controller's tools: the gate, review packages, worktree preparation and the Sonar and Jenkins
readers. The gate runs `preflight:linux` first and `preflight` after it, takes a lock, labels its Docker container, gives each
stage a time-out (15, 45 and 60 minutes) and kills a stage's whole process tree when it runs over; `node scripts/sdd/gate.mjs
--stop` ends the stage, the container and the lock. [scripts/sdd/README.md](../scripts/sdd/README.md) is the reference.

### Coverage

```sh
corepack pnpm test:ci           # the whole suite with coverage, as Jenkins runs it
corepack pnpm test:coverage     # the web project only, apps/web/src/server, into coverage/server/
```

`test:ci` writes `coverage/lcov.info`, which SonarQube reads, and with `CI` set a JUnit report in
`results/vitest/` (`vitest.config.ts` sets `outputFile.junit` on `CI` only; a run that passes `--outputFile.junit=<path>`, as the three real-tool runs do, writes there and not to that default, with `CI` set or not: `scripts/vitest-report.test.mjs` runs vitest in each state). Both commands fail when the line coverage of `apps/web/src/server/**` drops below
80 %. That is the gate, set in `vitest.config.ts`. `test:coverage` is the quick way to check it:
only the web project's tests reach that code, and its report lists only those files. It writes
that report to `coverage/server/`, so it never replaces the `coverage/lcov.info` that `test:ci`
left for SonarQube. The UI is tested by the component suite instead, and no coverage of it is
measured by Cypress: nothing instruments it, and `sonar-project.properties` leaves the components, pages
and hooks out of SonarQube's coverage.

Since `v1.19.0` (D117, D127) the test runner and its coverage tool are vitest 4.1.12 (3.2.7 before: the first patched release of the runner). Coverage is measured over every source file of `packages/core/src`, `apps/worker/src`, `apps/web/src` and, since `v1.19.1`, `apps/desktop/src`, whether a test loads it or not (a file no test loads counts at 0 %), less tests, specs, the Cypress component specs, declaration files and a dot folder inside a tree. vitest 4 has no `coverage.all`, so `vitest.config.ts` names the four trees in `coverage.include` (three until the desktop shell was added; `apps/desktop/src` is also in `sonar.sources` and `sonar.tests`, and `scripts/workspace-packages.test.mjs` fails when a package's source folder is in one of those lists and not another; Sonar does not count the coverage of `main.ts` and `preload.ts`, which no unit test can load); the patterns start at the repository root, so nothing outside the trees is measured (the scripts, build output, the repository copies under `.claude/worktrees/`), and no threshold changed. `test:coverage` runs the web project alone and measures `apps/web/src/server` the same way, so a server file no test loads counts against the 80 % rule there exactly as in `test:ci`.

The measurement moved a little against vitest 3, which the owner accepted: the report no longer names the scripts, the Cypress specs and support files, the test helpers or the configuration files (586 files named, 369 now; SonarQube counted none of the dropped ones for coverage), and vitest 4 counts a line only when it holds a statement, so the line totals are smaller and only percentages compare. In the lines SonarQube counts, vitest 3 and vitest 4: `packages/core` 99.44 % and 98.55 %, the worker 98.69 % and 98.43 %, the web 97.42 % and 97.66 %, and the server folder of the 80 % rule 99.55 % and 99.57 % (one measurement on the development PC). vitest's own "All files" line (86.37 %) also counts the web's components and hooks, which SonarQube leaves out, so it is not the SonarQube figure.

On Windows start either command from `C:\`, not `c:\`: a program that starts node itself with a lower-case drive letter (an editor's test runner can) makes vitest lose the hits of every loaded file, and the 80 % rule then fails at 0 %. PowerShell and Git Bash both start node from `C:\`, so the commands, the gates and Jenkins are not affected.

### Tests that skip on some machines

- POSIX-only tests (file modes, the execute bit, file symlinks, the supervisor's signal handling, `sh`, the fake `gphoto2`, `with-loop-lock.sh`) skip on
  Windows, each with its reason in its title (in its skip string, in a node:test file) and a Windows twin where one can exist; [Platform skips, counted](#platform-skips-counted) lists every skip.
  The mountpoint cases and the folder-link cases run on both machines (a folder junction stands in for a link to a folder on Windows and needs no privilege; a link to a
  file needs Developer Mode or administrator rights, so `walk.test.ts` skips that one case at run time where the account may not make one). The cases in `sys.test.ts` that start real processes and kill their tree with signals also skip on Windows
  (`endTree`'s ladder to the children and grandchildren, and a `run` whose tool already exited and left a grandchild holding its pipes); the cases that read the process table through its seam
  (`/proc`, the `ps` fallback, neither) and the Windows branch of `endTree` (through an injected process list and `taskkill`) run on both machines.
- **A test or script never listens beyond loopback** (`scripts/listen-guard.test.mjs` refuses a `.listen(` in a tracked source without a written `127.x.y.z` or `::1` host, with a table of named exceptions): on Windows a program with no firewall rule that does so raises the "Windows Security" question, which stays on the Jenkins agent's shared desktop ([the lane's runs](#the-windows-app-lane)). The few cases that need a real wildcard holder (`apps/desktop/src/free-port.test.ts`: a program on `0.0.0.0` or on Node's dual-stack default is seen as taken) run only with `AIM_TEST_WILDCARD_LISTEN=1` (set by hand, on a machine whose `node.exe` has a firewall rule; the local gate and the Jenkins lane never set it) and are skipped otherwise, with the reason in their titles. They are not platform skips: they are not in [Platform skips, counted](#platform-skips-counted).
- Tests that wait on a real filesystem event, a rescan or a password hash (the drop-folder cases in
  `importer.e2e.test.ts`, `test-hooks.test.ts` and `shutdown.test.ts`, the argon2 cases in the web app's auth tests)
  carry a 20 s test timeout as the test's own bound, never a longer poll, because a loaded machine runs them slowly.
- The rclone integration suites skip when `rclone` is not on `PATH`: the exporter's, and the rclone source's real-remote
  cases (a `local` and an in-process `rclone serve sftp` remote). Both build their remotes with
  `apps/worker/test/helpers/rclone.ts` (`serveSftp`, `writeRcloneConf`, `startRcloneFixture`), and both run for real in
  the real-tool lane and in `preflight:linux`.
- The ASC MHL writer's reference-tool cases (`ascmhl.test.ts`, "the reference ascmhl tool", and `folder.test.ts`'s) skip wherever `ascmhl-debug` is not found (the tools folder, what ships with AIM, or `PATH`). On Windows
  `corepack pnpm tools:fetch` makes it (ASC MHL 1.2 in a private Python environment) and the cases run in `preflight:lane:native` (a plain `corepack pnpm test` does not use the fetched folder for the lane suites, see the native-lane section). They run the PyPI package `ascmhl` (the reference implementation, pinned with
  its dependencies and their hashes in `scripts/ascmhl-requirements.txt`) over the writer's output after one, two and
  three generations: `ascmhl-debug verify`
  must pass, a changed or an unlisted file must fail it, and `ascmhl create` must be able to continue the chain. The
  package has no `ascmhl verify` command; `verify` and `xsd-schema-check` are on the `ascmhl-debug` entry point. Every
  other case in that file, including the validation against the vendored XSD (libxml2 through `xmllint-wasm`), runs on
  Windows too. To run the reference cases on a Linux box: `python3 -m venv /opt/ascmhl`, `/opt/ascmhl/bin/pip install
  --require-hashes -r scripts/ascmhl-requirements.txt` and put `/opt/ascmhl/bin` on `PATH`. The lane installs with
  `--require-hashes`, so a changed upstream file fails it instead of floating in; the file's header says how to
  regenerate it. Jenkins runs them in its "Run Real-Tool Tests" stage (`corepack pnpm preflight:lane` locally), whose image has
  `ascmhl-debug`; `preflight:linux` runs them too.
- The transforms' lane suites skip where their tools are missing (`ffmpeg`, `heif-enc`, `dnglab`, Hugin's
  `align_image_stack`, `pto_gen` and friends, `enfuse`, `enblend`; the media they use is generated into a temp folder, never
  committed, R535). `apps/worker/src/transforms/exit-check.lane.test.ts` is the Sprint 14 exit check: it builds one card
  (an HEVC clip, an AVCHD clip, a Motion-JPEG AVI, a 3DS MPO, an iPhone-style HEIC, an exposure bracket, an overlapping
  sequence, a focus bracket, 30 interval frames and a PNG), enables all ten built-in transforms once, runs one job through a
  real worker and asserts each variant comes out exactly once with every original kept. Its title says which tools are
  missing when the whole block skips, and it prints the time each transform took. The lane has no RAW (no tool can make one),
  so the dng transform runs with nothing to convert and the HDR runs on the JPEG bracket alone.
  `test/helpers/heic-patch.ts` adds an item property (a rotation, a colour description, an ICC profile) to a finished HEIC,
  which `heif-enc` cannot write. The HEIC lane suite (`heif.lane.test.ts`) has two parts, both about the one decoder there is (D114): a describe for the built-in decoder, which runs on both machines over the four small HEIC files in `test/fixtures/heic/` (made with the Windows HEIF encoder by `wic-encode.ps1`, which is why they are committed: an exception to the rule that media is generated, because no tool on Windows can make them; every tag in them is made up) and their variants (the patch adds a rotation, a mirror, a grid's colour description, an ICC profile), with the decoded picture judged against the known source picture, not against another decoder; and a describe over the files `heif-enc` makes, which needs `heif-enc` (the lane image still installs `libheif-examples` for this one purpose) and so runs on Linux, and judges a real 10-bit file against the known source scene, with limits set from a measurement run in the Linux lane image (the mean difference came out 1.12 of 255 and the worst quarter 1.0; the limits are 2.5 and 3, so a wrong colour matrix, which costs 5 to 30 in a quarter on these colours, still fails), and shows that a PQ and an HLG file give the same pixels, which is why they pass through. There is no libheif program to compare with any more. `heif-wasm.test.ts` fails if that 10-bit case is dropped or loses its two assertions (unless the decoder refuses bit depths above 8), because it is the only evidence for the 10-bit case. The test that cuts a grid file short and expects a refusal is what fails when `libheif-js` is bumped to a release whose internals differ.
- The Restic exporter's suites skip where `restic` is missing: `apps/worker/src/exporters/restic.lane.test.ts` (a local repository in a
  temp folder: one snapshot per job with every file `done`, a second job that skips them, the tags and the card as host, a
  later job of other files finding the earlier snapshot as its parent, a wrong password, `init_if_missing`) and the exporter
  contract in `restic.contract.test.ts`. `restic.test.ts` (arguments, JSON parsing, the environment, `validate()`) needs no
  binary and runs everywhere. The lane installs the release the `Dockerfile` pins and fails loudly without it.
- The loop-device suite skips everywhere except inside its own container (see
  [Loop devices](#loop-devices-preflightloop)).

The real-tool lane ([below](#the-real-tool-lane-preflightlane)) runs the suites that skip for a missing tool, and fails instead of
skipping when a tool is missing. `corepack pnpm preflight:linux` runs them as well, among everything else.

### Platform skips, counted

A test that does not run on one of the two machines for a platform reason is one of three things: a Windows twin that proves the same behaviour by
the Windows means, a case run through an injected platform on both machines, or a skip that stays and says why in its title (vitest prints no
skip reason; node:test prints its `skip` string, which says it the same way). The list is `scripts/platform-skips.json` (file, title, group, how many cases the skip covers); the groups
and their reasons are in the same file. `scripts/platform-skips.test.mjs` (in `test:scripts`) reads the test sources, finds every platform skip and fails when one is
not on the list, when a listed one is gone or renamed, when a vitest title that must carry its reason does not, and when this table differs from the list: each group's
skips and cases, the "N cases in M places" figures (a skip counts as one place) and the two per-machine case totals below are compared. It reads
sources only, so it gives the same answer on Windows and on Linux. `node scripts/platform-skips.mjs` prints what it finds.

**A list that is pinned is refreshed in the change that moves it.** A change that adds, removes or renames a platform skip edits `scripts/platform-skips.json` and this table in the same
commit, and when two branches each change the list, the merge that joins them runs `test:scripts` again and refreshes it before it goes anywhere: a count that was right on each branch is wrong on
the merged head. A skip that is keyed by its title fails the pin when its site is renamed or removed, until the list is updated, which is meant. The real-tool lane's guards used to have a group of their own (the Windows half of the reference-tool cases of `ascmhl.test.ts` and `folder.test.ts`, and of the Immich suite): those
run on Windows now, the group and the `fs-probe` one are gone, and no real-tool suite skips itself on Windows except through the allow-lists below.

| group | skips | cases | skipped on | why |
|---|---|---|---|---|
| `posix-modes` | 14 | 16 | Windows | mode bits (chmod 000/555, the execute bit); an ACL deny or a real access list is the Windows twin where the product does the real operation |
| `posix-processes` | 8 | 14 | Windows | sh, /proc, process groups, a grandchild holding its parent's pipes; the Windows twin kills a real tree with taskkill |
| `posix-shell` | 3 | 33 | Windows | `#!/bin/sh` files: shell hooks (Node `.mjs` twins on both machines), the fake `gphoto2`, `with-loop-lock.sh` |
| `posix-fs` | 4 | 4 | Windows | ENAMETOOLONG at ext4, a file symlink, a folder named with `:` or `?` |
| `posix-signals` | 7 | 7 | Windows | SIGTERM and SIGINT to a supervisor; the Windows stops are tested in `start-stop`, `start-console`, `start-job` |
| `posix-no-op` | 1 | 1 | Windows | a script that does nothing off Windows |
| `symlink-privilege` | 2 | 1 | Windows | a runtime skip where the account may not make a link (a file symlink needs Developer Mode or administrator rights); the junction cases run everywhere |
| `windows-real-os` | 20 | 29 | Linux | real icacls and access lists (the twins skip, with the reason in their title, where the temp folder keeps no access lists), PATHEXT, taskkill trees, PowerShell's real process list and `taskkill` of a real child under a folder with a space and a non-ASCII letter (`ci-desktop.test.mjs`), the read of another process's environment and command line through its PEB (`app-inspect.test.mjs`), console events, the job object; the injected-platform tests of the same code run on both |
| `windows-real-helper` | 6 | 57 | Linux | the real `aim-helper.exe` (needs Windows and the in-box C# compiler); the fake helper runs on both |
| `root` | 5 | 15 | neither | the locked half of `read-only.test.ts` as root (the Linux lane runs as the node user) |
| `fixture-gap` | 2 | 2 | neither | not a platform skip: the transformer contract skips when a fixture lacks something |
| `skip-reason-helper` | 6 | 0 | neither | not a skip: an early return whose answer a suite skips on (`realHelperSkipReason()`, `aclsOnTemp()`), the `beforeAll` of a real-helper suite that returns when the suite is skipped, and `loopSuiteEnabled()` |

Skipped on Windows: **76** cases in 39 places. Skipped on Linux: **86** cases in 26 places.

What the list sees: `skipIf` and `runIf` on `it`, `test` and `describe`, a runtime `ctx.skip()` (also `context`, `task`, `t`, `this.skip()`), a node:test `{ skip: }` or `{skip:` on the line of its
call, the one-line early return `if (…) return` (judged like a `skipIf` condition), and a static `.skip(`/`xit(`, whose condition reads the HOST's platform: `process.platform` (also `process['platform']`), `process.env.OS`, `os.platform()`, `currentPlatform()`, `getuid`, `os.type`, `posix`,
`isMac`/`IS_LINUX`/`onWindows`/`WINDOWS`-style names, or a name the file binds from the host: `const x = process.platform` or `let x = process.platform` (typed or not), `const { platform } = process` (renamed or not), `import { platform [as x] } from 'node:os' | 'os' | 'node:process' | 'process'`, a `for…of` over a list holding a host read.
A runtime `ctx.skip()` and a static `.skip(` count whatever the reason (the two that are not about a platform are listed under `fixture-gap`).
A branch on an INJECTED platform, a parameter, a loop variable over literals or a `describe.each` argument named `platform`, runs every value on every machine, skips nothing for the machine and is not a platform skip: such a case registers only the iterations that assert something. When one file has both a host binding and a parameter of the same name, the site is counted (the safe side) and the list's reason says so.

What the list cannot see, so a new one of these is found by review and not by the test: the pin's own test (its made-up sources hold every form as text); a condition
that reaches the platform through a second constant or a function of another module; a platform named by none of the words above (a bare `isCI`, `navigator.platform`); a host read through a function or an alias of another module, or `const p = process; p.platform`;
a name assigned the host's platform after its declaration (`let platform; platform = process.platform;`: only the declaration's own initializer is read); a skip chosen by a ternary (`const t = process.platform === 'win32' ? it.skip : it;`
or `(process.platform !== 'linux' ? describe.skip : describe)('…', …)`: a static skip is a line that starts with `it.skip(`, `test.skip(`, `describe.skip(` or `xit(`); an import of `os.type` under another name (`import { type as osType } from 'node:os'`;
`os.type()` itself is seen); a branch on a parameter whose default is the host's platform (`function f(platform = process.platform)` is taken for an injected platform, which is right when a test passes one and wrong when it never does); a skip decided
inside a test body other than the one-line early return (a multi-line `if (…) {` then `return` is not seen; `start.test.mjs` skips two assertions with `if (process.platform !== 'win32')`
inside a running case, and `tools.test.ts` and `helpers/rclone.test.ts` do the same: conditional assertions, not skipped cases); a `{ skip: }` whose call is split over several lines
before its title; a vitest title built with a placeholder; the number of cases an `it.each` expands to, which is why the list carries it; and a new test file that git does not track yet. Tool-missing
skips (`!HAS_RCLONE`, `!referenceTool`, no C# compiler) and the loop suite are not platform skips and are not on it; the real-tool lane's allow-list (`scripts/lane-suites.mjs`) and `junit-skips.mjs` own them.

### Tests of platform-specific code

Sprint 18 made Windows a platform, and the rule behind its tests is that a branch which only one machine runs fails the other machine's gate
(Jenkins measures new-code coverage on Linux, the owner's preflight on Windows).

- **The platform is an input.** Code that differs by system takes a `Platform` (a parameter, or an injected value that defaults to the real one),
  and its tests pass `'linux'`, `'win32'` and `'darwin'` on every machine. That is the rule for new platform-specific behaviour: the real platform is read by `currentPlatform()` in `packages/core/src/platform.ts` and passed down by `main.ts` and the scripts' entry points (a few existing defaults in `sys.ts` still read the host: `GROUPS`, a fact about the real host; the Script exporter's environment takes the platform it is given). A new
  `if (platform === 'win32')` branch whose test is `skipIf(process.platform !== 'win32')` is a defect: test it through the parameter, and add at most one small
  real test that skips on the other system.
- **Paths for the other system** are built with `path.win32` or `path.posix` explicitly, never the host's default. The default folders have a test
  of their own that fails when a quoted `'/config'` or `'/import'` appears in product source anywhere but `packages/core/src/platform.ts`.
- **What touches the real operating system** (`icacls`, `whoami`, `taskkill`, the helper) goes through an injected runner. `config-dir.test.ts`
  asserts the argument arrays and feeds recorded `icacls /save` output for the access-list check; one real Windows-only case makes a folder
  private with the real `icacls`, checks it, grants `Everyone` read and checks that the next start reports it. `sys.test.ts` runs the Windows branch of
  `endTree` against injected process lists and an injected `taskkill` (the proof of a descendant, a tool that exited while the list was made, a list that failed, the repeated hour, a stranger on a recycled pid) and has real Windows twins that read the real list and end a Node parent with a Node grandchild; `scripts/start-end-tree.test.mjs` runs the scripts' twin of the rule, ties it to the worker's by running lists through both (a process whose creation time cannot be read gives the same answer in both: never ended, never proof; the worker keeps the line with an empty time and names what it leaves, "Left running ... pid (name)"), and ends a real tree beside a real stranger. A stranger whose recorded parent is a tool's pid cannot be made on purpose: no test can make Windows hand out a given pid, so that case is shown on injected lists only. The supervisor's parent link, parent-death watch and log file (`v1.19.0`) are tested by `scripts/start-link.test.mjs` and `scripts/web-entry.test.mjs`: a fake world on both machines for the stop line, the end of standard input as the same stop, each logged step of a stop and the log file's rotation, mode and fallback; real supervisors over a fake tree of a worker and a web on both machines (the line `stop` and the end of standard input each stop the tree in order, a closed standard input WITHOUT `AIM_PARENT_LINK` stops nothing, a child never reads the parent's `stop` line, a closed output pipe never ends the supervisor); `web-entry.mjs` with fakes and as the real file beside a stub server, and both files proven by a preload hook that records every evaluation of `process.stdin` never to touch it without the variable; and, POSIX only, a supervisor killed with SIGKILL leaves no worker and no web (the real worker and the real `web-entry.mjs`, the lock released, no `.dirty-shutdown`; `posix-processes` in the skip list). The helper's `entry` mode and its self-test went with the Windows container image, and nothing in the suite raises Windows' real shutdown event.
- **The fake helper** `apps/worker/test/fixtures/fake-win-helper.mjs` (started with `process.execPath`; its header lists its commands and flags: `echo`,
  `fail`, `park`/`unpark`, `events`, `die`, `--exit-on-start`, `--log=`, `--no-release`, `--volumes=<file>`) speaks the helper's protocol in Node, so `win-helper.test.ts` and the
  scripted child in `app.helper.test.ts` run on every machine.
- **The real helper.** `win-helper.windows.test.ts` builds `aim-helper.exe` once per file into a temp folder through `scripts/build-win-helper.mjs`
  (about half a second) and skips without Windows or the C# compiler, printing why. It holds the protocol cases against the real exe and the job
  tests: a control (without the helper, killing the worker leaves its grandchild running), an adopted worker killed with `taskkill /F` (no `/T`) that
  leaves nothing running, nested adoption, an orderly stop with `job.release`, and two helpers at once. The grandchild is started by `cmd.exe`
  (`cmd /c start /b`), because Node ends its own children itself when its process is killed. `scripts/start-job.test.mjs` does the same for the
  supervisor with a copy of `start.mjs` and the real exe beside it. A process the job kills reports exit code 0, so these tests assert the
  supervisor's last log line, `start: stopped, exit 0`, which is printed only when `job.release` worked.
- **No pid-only liveness on Windows** (R1109). `process.kill(pid, 0)` does not show that a process is gone: Windows gives an ended process's pid to the next one started (9 of
  600 new processes took an ended pid on an idle box), so a stand-in that is gone reads as running, and a cleanup that signals the pid would end somebody else's process.
  A script test that needs "this process is gone" asks `scripts/test-processes.mjs`: a pid is the test's own process only if the process now holding it was created no later than a
  moment the test knew the pid to be its own (`knownAlive`: when a stand-in wrote its ready file, or right after the pid was read from something running; `stillOurs`), read
  by one PowerShell call on Windows (30 seconds; `Get-WmiObject` with the raw CIM date converted to UTC by the supervisor's own `CIM_UTC_TICKS`, so the repeated hour of a clock change no longer matters) and the pid alone elsewhere. A cleanup never signals a pid it has not proven is still its own, and a test that can ask a resource only
  the process holds asks that instead (`start-native.test.mjs` asks a port). The same evidence made the supervisor's `restarting in …` line for a web that ends before the
  worker's end is seen during a stop accepted behaviour (R1110): the worker's end cancels the restart and the exit is 0, so a test pins the cancel
  (`start-supervisor.test.mjs`), not the line's absence.
- **Console events.** `scripts/start-console.test.mjs` (Windows with the C# compiler) compiles a small launcher with the in-box `csc`: it owns a hidden
  console, re-enables Ctrl+C on it (a Ctrl+C-ignored state is inherited, and without this the event never arrives), starts a production-shaped tree
  on that console (a copy of `start.mjs`, the real helper, the real worker with its device helper, a stand-in web server: three helper processes in all) and calls `GenerateConsoleCtrlEvent`
  for `CTRL_C_EVENT` and `CTRL_BREAK_EVENT`. It asserts the worker's own handler ran, the supervisor exited 0 and said `start: stopped, exit 0`,
  the lock is gone, no `.dirty-shutdown` was written and nothing is left running. It cannot type Ctrl+C into a visible window or press the close button;
  those are the owner's ([below](#checks-only-the-owner-can-make)).
- **Card readers** are tested without a card. `sources/volume-lister-win.test.ts` drives the Windows lister with an injected `stat`, a fake helper and timers it fires by hand
  (a letter whose stat never answers, a helper that is down or restarting, every eject reply and the 11-second budget); `volumes.test.ts` the source, `volumes.manager.test.ts`
  the real `DeviceManager` over it, `volumes.helper.test.ts` a real `WinHelper` over `fake-win-helper.mjs --volumes=<file>` (a JSON file re-read at every request, so a test puts a
  different card in a slot or pulls one), `app.volumes.test.ts` the wiring through `createWorker`, and `devices.eject.test.ts` and `devices.eject-races.test.ts` the manager with
  deferred polls and ejects that a test settles by hand. `volumes.guard.test.ts` reads the sources: they import `fs` for one `stat`, name no write call, send `volume.eject` from one
  place and never answer an eject as `unsupported`. `win-helper-volumes.test.ts` runs the protocol against the fake and `win-helper-volumes.windows.test.ts` against the real exe,
  which is asked `volume.eject` only for letters the helper refuses or that are no drive (the system drive, a fixed SATA disk, a letter nothing has), with `AIM_HELPER_TRACE=1`
  asserting that no write-access open and no control code but the property query reached a volume: no test on a development PC may be able to dismount a volume (R1106),
  and none requests a real eject. The order of lock, dismount, allow removal and eject has its test in `tools/win-helper/selftest/EjectSequenceSelfTest.cs`, compiled with the helper's
  sources by `apps/worker/test/helpers/win-helper-exe.ts` and never part of `aim-helper.exe`. The clock-shift rule (`scan-shift.test.ts`, `importer.clock-shift.test.ts`,
  `after-import.clock-shift.e2e.test.ts`) uses made-up times: a measurement on a PC whose zone is at UTC in winter would prove nothing.
- **AIM never writes to a card** is proved in `apps/worker/test/read-only.test.ts` and guarded in `apps/worker/src/sources/read-only.guard.test.ts` (R1120; how they work and
  what the guard cannot see is in [architecture.md](architecture.md#invariants)). The proof runs on both platforms over a temp tree standing for the card, for three kinds of card (the fake,
  the Windows card reader and the Linux block source), each job once with the tree writable and once with it locked. The locked half runs on Windows too. `lock()` takes the write bits off
  every file and folder (on Windows that is the read-only attribute of the files, which alone stops only a write-open of an existing file: a rename, a delete and a new file all still
  succeed) and, where the temp folder keeps access lists (NTFS; not FAT or exFAT), denies the running account write, append, delete-child and delete on the card's root, inherited by everything below it.
  The deny stops a write, a new file or folder, a rename and a delete, as `chmod 555` does for the owner on Linux. It stops no time change by the owner: neither platform's lock does,
  and the "second plug" case sets the card's times itself, so a time change by the product is caught only by the snapshot, which compares every path's type, size, mode, modified and
  change time, SHA-256 and listing. The deny also refuses a write to an alternate data stream of an existing file (measured with the same deny). Neither the lock nor the snapshot sees a change to an access list: changing it needs the right to write the list, which the deny does not take away, and the snapshot does not read it. The snapshot reads a file's default stream only (`lstat` for the size and times, `readFile` for the SHA-256), so where there is no deny it would notice an alternate-stream write only through a changed modified or change time, which was not measured. The lock proves itself before the job starts (an append to a card file is refused, and so is a new file in the card folder, except on Windows where no deny
  was made) and is undone before the error leaves if it did not take. The locked half skips only as root, which writes to a read-only tree; the Linux lane runs as the unprivileged
  `node` user, so neither machine's normal run skips it (group `root`, 15 cases).
- **The drop folder's write test and its move proof** (`v1.19.0`, D116) are proved in `apps/worker/src/sources/write-test.test.ts` (the shape of the test file's name; the leftover rule, which removes only a regular, empty file of exactly that name and never a folder, a link or a file with bytes; tests of one folder, also through two names for it, run one after another so none finds another's file; a folder that lets AIM create but not remove keeps one file and is given no second; the words of a refusal), `drop.test.ts` and `drop-type.test.ts` (when the test runs: at save, only for `move` and `delete`; at scan time at most once per rescan interval, with the failure logged once and the recovery logged; before the step; a `keep` source never writes), `walk.test.ts` (the scan ignores exactly the test file) and `after-import.test.ts`. The cases of the defect of released versions are there: a move through a link or junction (three shapes: the link as the folder of the file, above a done subfolder that does not exist yet, several folders above) is shown to fail on the code before the fix and to pass after it, the done folder swapped for a link between the proof and the move puts the file back, and a file that cannot be put back, or whose landing folder cannot be looked at, gets a warning line of its own. The tests read a real folder: a read-only one is made with mode 555 on POSIX (skipped as root, which can write anywhere) and, as a Windows twin, with a real `icacls` deny of write that is undone in `afterEach` (skipped where the temp folder keeps no access lists); both are in the skip list (`posix-modes` and `windows-real-os`). `read-only.guard.test.ts` allows `write-test.ts` its two calls (`open(file, 'wx')` and `unlink(file)`) and fixes who may import it: only `after-import.ts`, `drop.ts`, `index.ts` and `walk.ts` (the last for the predicate that hides the test file), so a card, camera or remote source cannot reach a function that writes.
- **Mode bits on Windows.** A case about an unreadable or unwritable folder has a Windows twin only where the product does the real operation (listing a folder, linking, walking,
  making the token private). `apps/worker/test/helpers/win-acl.ts` denies the running account a right on a folder the test made with `icacls /deny` (or, for the token, grants `Everyone` read on
  the parent so that the product's own step has something to take away) and takes it off in the test's `finally` and in an `afterEach` that runs before the folder is removed; the way back is
  registered before the deny is made, so a test that times out is still undone. The twins skip, with the reason in their title, where the temp folder keeps no access lists
  (`ACLS_ON_TEMP`). Before `v1.19.0` the done-folder check and the drop folder's writability check asked `fs.access(W_OK)`, which on Windows said yes for a folder, with the read-only attribute and with a deny of write alike (measured with Node 24.20 on Windows 11), so those cases had no Windows form; both now write a file (`write-test.ts`), and `write-test.test.ts` has the Windows twin of the mode-555 case with a real `icacls` deny.
- **If a test run is killed.** A process that is killed while a card tree is locked or a folder is denied (Ctrl+C of vitest, a Jenkins abort, a power cut) runs no hook, and leaves a
  folder in the temp folder that its owner cannot delete: the `card` folder of an `aim-ro-volumes-*` or `aim-ro-block-*` folder, or of the `fake` folder in an `aim-worker-*` one (`read-only.test.ts`), or a
  folder of the access-list twins (`aim-commands-*`, `aim-plugins-*`, `aim-drop-*`, `aim-walk-*`). The deny is the account's own, so the account can take it off, which is how the tests do it
  (`icacls <folder> /remove:d *<the account's SID>`, SID from `whoami /user /fo csv /nh`); with `/T` it is removed from everything under the folder you name, so name the leftover folder itself (replace `aim-ro-volumes-AbC123` below with its name; `Get-ChildItem $env:TEMP -Directory aim-*` lists the candidates):

  ```powershell
  $sid = (whoami /user /fo csv /nh | ConvertFrom-Csv -Header name,sid).sid
  icacls "$env:TEMP\aim-ro-volumes-AbC123" /remove:d "*$sid" /T
  Remove-Item -Recurse -Force "$env:TEMP\aim-ro-volumes-AbC123"
  ```

  A leftover with no deny (a test killed between making the folder and denying it) needs only the `Remove-Item`. No deny is left on anything but folders the tests made.
- **Renames that Windows refuses for a moment.** The retry waits only through an injected `wait` (R501): `fsutil.rename.test.ts` drives the
  schedule (20, 40, 80, 160, 320, 400 ms) and the one default `waitFor` with fake timers. A test of a site that needs instant waits mocks
  `../fsutil.ts`'s `renameRetry` with `wait: async () => undefined` and spreads the real module for the rest. `rename-sites.test.ts` also reads every
  non-test source file and fails when one calls `rename(` outside `fsutil.ts` (and `config-dir.ts`, whose lock takeover is deliberately a single
  rename): a new rename into place uses the helper.
- **A parallel exporter's results** come back in the order the files finish, so a test that asserts one file's data finds its result by `r.file`, never
  by position.
- **The tools report.** `tool-needs.test.ts` scans every non-test source file for a bare tool name passed to `run`, `stream`, `runTool`,
  `commandExists`, `resolveTool` and the like, and fails when the name is not in `TOOL_NEEDS`, or the table holds a name no source uses; a new program
  therefore has to be added to the table, and so to the Tools section.

## Fixture cards

The worker tests and the end-to-end stack read fake camera cards from `test/fixtures/cards/<name>/`.
They are generated, not committed:

```sh
node scripts/make-fixture-cards.mjs                    # build any card that is missing or out of date
node scripts/make-fixture-cards.mjs --force            # rebuild them all
node scripts/make-fixture-cards.mjs --force basic big  # rebuild some
```

- Each card is built from a 1×1 JPEG and a 2-second MP4 clip. `exiftool` writes the dates and camera
  models, and the file times are fixed, so dedupe keys stay the same across rebuilds.
- The definitions are in `test/fixtures/cards.ts`, and `test/fixtures/cards/README.md` says what
  each card is for (`basic`, `noexif`, `dupes`, `nodcim`, `second-camera`, `big`, `many`,
  `pair-sidecar`).
- The worker project's Vitest `globalSetup` (`test/global-setup.ts`) builds any card that is
  missing or out of date before its tests start, so a plain `corepack pnpm test` needs no extra step.
- Each card records a hash in `test/fixtures/cards/.cards-spec/<name>` (outside the card, so the card holds only its
  own files). The hash covers the card's definition, the text of the helpers that write its files
  (`test/helpers/media.ts`) and a revision number for the generator in `cards.ts`. A card that is missing, has no
  record, or was built from another hash is rebuilt the next time the cards are ensured, so a checkout that kept old
  cards needs no manual step after a definition or a helper changes. Two runs that build the same card at once each
  build in a directory of their own and rename it into place. `--force` rebuilds whatever you name regardless, as a
  manual override.

## Component tests

```sh
corepack pnpm cypress:component
corepack pnpm cypress:component --spec src/components/job/LogView.cy.tsx    # one spec, relative to apps/web
```

Cypress mounts each client component with the Next.js preset (on webpack), at 1280×800. The specs sit
beside the components as `*.cy.tsx`, and the support files are in `apps/web/cypress/support/`. The
root script runs Cypress through `scripts/cypress.mjs`, which drops `ELECTRON_RUN_AS_NODE` from the
environment: a terminal inside an Electron app (VS Code's, for one) sets it, and Cypress will not
start with it. Run the Cypress binary yourself in such a shell and it exits with code 3221225501 (`bad option: --smoke-test`);
unset the variable for that command (`unset ELECTRON_RUN_AS_NODE`). With `CI` set, the JUnit
reports go to `results/cypress-component/`.

Three rules that the job page's "Hide skipped" specs (`HideSkipped.cy.tsx`) taught:

- A spec that asserts a sentence which the screen-reader status region also holds reads it from the element that should hold it (`[data-files-tree]`, say; it is on the tree's `ul`, with no wrapper, and a folder's count reads `A/ 3` with a text space): `cy.contains` finds the status region first, so a sentence that had been replaced in the visible element passed. For the same reason a spec reads the Files tab's `[data-files-loading]` live region, not `cy.contains('Loading…')`, which also matches the hidden "Loading…" of a closed row's details; the ejected card has an axe check, and the tab's rows carry `aria-busy` while a page loads. A spec that says WHAT the page asked for waits for it: `aftersAre(...)` and `pagesAre(...)` in `HideSkipped.cy.tsx` are `cy.get('@x.all').should(...)`, retried until the list matches, because a request reaches the alias list only after a trip through Cypress's proxy and a one-time read of it right after the tiles appeared was final (the gate on `8fa4cdd` failed that way: 2 of 12 runs on the head, 0 of 12 before the wave); only a negative ("not asked") stays a snapshot. Since the web area's fix round 4 the same spec asserts what the PAGE sent: it spies `window.fetch` before every mount (alias `fetch`), `sentAre(...)`, `sentCountIs(...)` and `pagesAre(...)` read the page's own calls, and a failure prints both sides ("the page sent N request(s) to <path>: <queries>; the proxy listed M: <queries>", and "a duplicate at the harness, not the product" when the proxy listed more than the page sent), so a duplicate seen only by the proxy cannot fail the product assertion and a real one (the page sent two) fails with both numbers. The cases titled "exactly", "once", "none" or "no further" end with an upper bound (a page-side count after the state that ends the sequence), and a held request is chosen by what it asks for (`page=2`, `status=imported`), not by its place in the order, because a late request of the test before took that place once (the case "sends nothing for the list still drawn" never loaded). 20 runs of the whole spec on the fix: 20 x 114/114.
- A test that holds a request and then leaves the page, unchecks the box or replaces the data waits until the request has reached the route before it does. An abort that arrives before the request is never seen by the route, so the test would pass whether or not the code aborts.
- A request the page sends by itself is checked for its abort on unmount (assert the fetch's `signal.aborted`, and a console that stays quiet; drop the `[webpack-dev-server]` lines first) and for the header that says it is automatic, which keeps it from sliding the session.

Each guard in that component was removed in turn and its spec failed, as a check that the spec tests it; one guard (the generation check beside the abort effect) covers the same event as the abort and can be pinned only together with it.

## End-to-end tests

The end-to-end tests run against the image itself, started by `docker-compose.e2e.yml`:

- the image `aim`, with fake devices (`AIM_FAKE_DEVICES=/fake`), the test hooks
  (`AIM_TEST_HOOKS=1`) and the fixture cards mounted read-only at `/cards`;
- four drop-in plugins from `apps/worker/test/fixtures/plugins/` in `/config/plugins`:
  `proxy-transform`, which makes a `proxy` copy of each file; `slow-exporter`, which waits before
  each file, so a spec can watch an import's live progress or cancel it part way;
  `flaky-transform`, which fails the first file it is given, so a job can end partial; and
  `url-exporter`, which reports web addresses as its locations, so the job page links them;
- the fixture `rclone.conf` (`apps/worker/test/fixtures/rclone/`) at
  `/config/rclone/rclone.conf`, with two remotes for the Settings rclone form to list;
- the fake `gphoto2` (`test/fixtures/bin/gphoto2`) at `/usr/local/bin/gphoto2`, ahead of the image's own on `PATH`, with
  `AIM_PTP=1` and its storage `./e2e/camera` bound to `/camera` (`GPHOTO2_FIXTURE_DIR=/camera`,
  `GPHOTO2_STATE_FILE=/camera/.state`). It lists a camera only while `/camera` holds a `store_*` folder, and reads
  `/camera/.state` at each run (`KEY=VALUE` lines `BUSY`, `MODEL`, `MAKER`, `PORT`, `SERIAL`, `LISTED`, `DELAY`), so the Cypress
  camera tasks plug, unplug and make it busy without a restart. The container writes `/camera` as root, so the tasks run inside
  the stack and no runner has to make the folder, as Node scripts (`node -e`) that `apps/web/cypress/tasks.test.ts` also runs under the local Node on Windows and on Linux;
- `./e2e/config`, `./e2e/fake` and `./e2e/import` bound to the container's `/config`, `/fake` and
  `/import`, and `./e2e/drop` bound read-write to `/drop`, the drop folder (`AIM_DROP_DIR=/drop`; production mounts it
  read-only by default, but the lane case for After import moves a folder), which the Cypress tasks write and,
  for that case, the worker too (what it writes is root-owned and removed through the container);
- the web published on `127.0.0.1:8000`, or on the port `AIM_E2E_PORT` names.

The test hooks are `POST /api/test/plug`, `/api/test/unplug`, `/api/test/reset` and `/api/test/seed` (the worker has the same four
at `/test/<hook>`, and a fifth, `POST /test/interrupt`, which delivers SIGINT or SIGBREAK to the worker's own handlers so a test can make it stop as Ctrl+C would; the web ones are in [the API reference](api.md), the worker's in [`openapi-worker.yaml`](openapi-worker.yaml)). They need a session and the CSRF header like any other command, and they
answer 404 unless `AIM_TEST_HOOKS=1`. `plug` copies a fixture card into the fake devices folder, `unplug` removes it, and `reset`
takes the stack back to its first start: no user, no jobs, no cards, default settings. `plug` and `unplug` need
`AIM_FAKE_DEVICES` (and `plug` `AIM_TEST_CARDS`) and answer 409 without it. `reset` works without `AIM_FAKE_DEVICES`: it empties the fake
folder only when the variable is set, so a stack that runs the stored sources, such as the demo, can be reset too. It clears every
table, `sidecar_copies` included.

`seed` writes history that would otherwise take hundreds of real jobs. The body is `{ at, step_min?, volumes?, jobs?, notifications? }`.
`at` is required: a UTC ISO-8601 instant, and every time is counted back from it (jobs and notifications are `step_min` minutes apart,
10 by default; a job lasts two minutes), so two seeds of one body write the same rows. `jobs` entries are `{ volume, status?, count?, files?,
message? }` (only `volume` is required; the defaults are `success`, 1 job and 3 files) with `status` one of `success`, `partial`, `failed`, `cancelled` and `interrupted` (what a restart leaves); each job gets
files, one export result for each file that was not cancelled (exporter `seed-folder`) and two log lines, and a seed holds at most 2000 jobs, 20,000 files in all, and
a `partial` job needs 2 files or more. `volumes` entries are `{ id, label?, nickname?, vendor?, model?, fstype?, size? }`; a volume a job
names alone gets a plain row, and a volume row that exists is left as it is. `notifications` entries are `{ count?, event?, read?, level?,
title?, body?, job_id? }` (defaults: 1, `job.finished`, unread), at most 1000 in all. It answers 200 with
`{ jobs: { count, first_id, last_id }, notifications: { … } }`, and 400 with the field paths, nothing written, for a body it refuses. It
adds to what the database holds; `reset` clears it. Count `at` back from today: the seed answers 400 (path `at`) when its oldest row is
more than 90 days before the worker's clock, because the worker would delete it. Every notification AIM raises prunes the notifications
page to the newest 1000 and to 90 days by their time, and the job-log pruner (at start-up and daily) deletes the log lines of jobs that
finished more than 90 days ago; the jobs and their files stay. A seed writes no `imported_files`, `imported_file_exporters` or
`sidecar_copies` row and no file checksum, and its results name the exporter `seed-folder` under `/seed/`, so it can never let the
After import step of a drop folder take a real file; do not name an exporter instance `seed-folder`. The seed sends no live event: a page
shows it on its next fetch. [The local showcase](#the-local-showcase) counts every seed back from today at 12:00 UTC (`AIM_SHOWCASE_AT`).

Two more drop-ins in `apps/worker/test/fixtures/plugins/` hold a phase for a spec that needs to see or cancel it; the e2e compose file
does not mount them, so mount them into `/config/plugins` the way it mounts `slow-exporter.mjs`. `slow-transform.mjs` holds the
`transforming` phase: it waits `delay_ms` (60,000 by default) before each file, then yields the original and a copy as the `slow`
variant. `slow-upload-exporter.mjs` is the slow exporter with no local copy (`producesLocalCopy` unset), so its job holds `uploading`
where `slow-exporter` holds `copying`; it reports each file done at `slow-upload://<instance>/<variant>/<relpath>`. Both end their wait
at once when the job is cancelled, which is how a held phase is released; there is no pause or release hook. A dropped folder is held at
"Settling…" by `general.drop_settle_s: 3600`, the settings' maximum.

The demo ([the demo](demo.md)) reuses the fake `gphoto2` and its state file, the MSW fakes of `apps/worker/test/msw` (served by
`scripts/demo/services.mjs`) and the transform lane's media generators (`test/fixtures/demo-cards.ts`, built by
`scripts/make-demo-cards.mjs` in the lane container). `corepack pnpm test:scripts` runs `scripts/demo.test.mjs`, which also checks that
the production Dockerfile copies nothing from `demo/` or `scripts/demo/`.

The camera tasks (`cameraPlug`, `cameraUnplug` and `cameraBusy` in `apps/web/cypress/tasks.ts`, as `cy.plugCamera`,
`cy.unplugCamera` and `cy.busyCamera`) copy fixture cards into the fake camera's one store (`store_00010001`) in a single
rename, so the worker's poll sees all of the camera or none, with an optional maker, model, serial, port, a per-file download
delay (0 to 60 s) and a busy start. A camera plugged in already is an error. `cy.resetAim()` pulls the camera out, so a spec that
failed with it plugged does not leave a device on every later page. `cy.cameraSummaries(n)` waits until the worker has asked the
fake for its `--summary` `n` times since the plug (it reads the fake's `.calls` log), which a spec uses to know a whole poll
has gone by instead of waiting a fixed time.

`scripts/smoke.mjs` checks the image over plain HTTP before Cypress runs. It creates a user, sets up
a folder exporter and the `proxy-transform` drop-in, plugs in `basic`, and checks the five imported files,
the derived `proxy` copy and a video thumbnail made by the image's `ffmpeg`. Then it uploads one
photo as a browser would, from `second-camera`: it hashes it with `hash-wasm` (loaded through the
worker's `package.json`, since pnpm does not make it resolvable from `scripts/`), posts the
manifest to `/api/uploads/check` and `/api/uploads`, waits for the job to be receiving, sends the
photo in one `PUT` chunk, waits for the job to end `success`, and checks the file under
`e2e/import` byte for byte. It also fetches the signed-out `/login` page and checks that the theme script is inline in
`<body>`, ahead of the skip link (`scripts/theme-script.mjs`).

The upload flow, `14-upload.cy.ts`, picks the `basic` card's seven files in the Dashboard's upload
panel with `cy.uploadFiles(BASIC_PICK)` (the files from `test/fixtures/cards/basic`, each with the
card's mtime as its `lastModified`, as a desktop browser reports it). It sees `7 files`, then
`5 new · 0 already imported`, starts the upload and watches the row receive, then checks the job's
counts and the files on disk, and that the same files picked again are `0 new · 5 already imported`
with Start upload off. Five small files arrive within a frame of the job starting to receive, so
`cy.holdUpload()` holds the uploader's chunk requests (the `PUT`s, not the offsets `GET`, so the panel reads `Uploading`, not `Queued`, while held), and nothing is sent,
until the spec has seen the row `receiving` and calls `cy.releaseUpload()`. The upload spec also keeps an upload sending across a
client-side navigation: after Start (held with `cy.holdUpload()`), the test clicks the top bar's Jobs, expects the `Uploading · 0/5`
status line there and the job to finish while on `/jobs` (SC-09).

The drop folder flow, `15-drop.cy.ts`, sets `drop_settle_s` to 5 and `drop_rescan_s` to 30 (the
minimums) and adds the slow drop-in beside a folder exporter, so the row is seen importing. It drops
the `nodcim` card as the folder `phone` with `cy.dropCard()` and watches the row read "Settling…",
then Importing, then "Imported"; the job imports the clip without a DCIM folder. It then adds one
photo from `second-camera` to the folder with `cy.dropFile()`: after the next rescan a second job
imports only that photo, counts the clip as skipped, and its Files tab lists the one file under
`Skipped 1 (not listed)`. A photo dropped at the top level then imports as the card `drop-`, whose
row is named after the drop folder, `drop`, and deleting `phone` with `cy.dropRemove()` takes its
row off the dashboard. The tasks behind these commands (`dropCard`, `dropFile`, `dropRemove` in
`apps/web/cypress/tasks.ts`) copy from `test/fixtures/cards` into `e2e/drop` with the files' mtimes,
which are the dedupe key, through a hidden staging folder and one rename, so the worker never sees
half a card. Keeping mtimes has a catch on Windows: `fs.copyFile` keeps the source's mtime there,
so a copy of an imported file made in a drop folder under another name or in another folder keeps its size,
mtime and bytes and reads as a rename of it (R345, R728), which a drop scan counts as already imported and
does not import; a same-size file with other bytes imports whatever its mtime. A test that adds a file that must import gives
it other bytes than the fixture clips, which all share theirs, and its own mtime with `utimes`, as `importer.e2e.test.ts` does
for its second video. `cy.resetAim()` empties `e2e/drop` first (`dropClear`), and the reset hook drops the
worker's drop cards and walks the folder before its poll, so nothing a spec dropped reaches the
next one.

The notifications flow, `16-notifications.cy.ts`, adds a folder exporter and no notifier, opens the
Dashboard and plugs in `basic`. With no reload it sees the toast `basic imported`, the bell named
`Notifications, 1 unread` and the tab's `link[rel="icon"]` pointing at `icon-unread.svg`; closing
the toast leaves both. The Notifications page then lists the entry as `Shown here only`, `Mark all
read` brings the bell back to `Notifications` and the site icon back, and a reload keeps both. Under
`All` the read entry's `View job` link opens the job. An `info` toast hides itself after 8 seconds,
so the spec looks for the toast before it waits for the job. The accessibility specs visit after
their jobs have ended, so an entry that is already unread raises no toast there (see
[accessibility.md](accessibility.md)).

The camera flow, `17-camera.cy.ts`, plugs the fake camera in four ways. A Nikon is listed as `Nikon Z 6_2` (named by its
`--summary`, since the listing says `Nikon DSC Z 6_2`), shows `downloading · n/5` while the fake waits a second per file, ends
at "Safe to remove" with the job `success` 5/5 and the dated tree on disk, and its row goes when it is unplugged. A busy
camera reads "Camera busy or locked" and starts no job through two more polls, then imports once it is free. A phone's MTP
view (`Google Pixel 8`, DCIM and a `Download` folder) imports only the three DCIM files. A Sony's MTP view (date folders, no
DCIM) is read whole, as `Sony ZV-E10`.

`18-first-destination.cy.ts` is the README's first run: on a fresh stack the Dashboard says "No exporters enabled. Imports are
paused.", Settings adds a Folder destination whose Root starts at `/import`, the spec points it at its own folder and saves,
`GET /api/settings` shows that one enabled `folder` exporter, the banner goes, and `basic` imports into the folder.
`19-next-job.cy.ts` saves a Settings change while a job copies: `slow-exporter` first and a Folder destination second, plug
`big` (20 files), and once the slow destination's line on the card reads `slow: running · n/20` with the Folder's still
`pending` (a state that holds for ten seconds) save the Folder layout as Year / Month with the slow exporter disabled. It
does not wait for the card's own `copying · n/20`: that count is of files every destination has settled, so with the slow
one first it stays 0 for the whole slow pass and moves only during the Folder's, a fraction of a second on a fast disk
(the Jenkins failure of 2026-11-14). The running job finishes as it started (both destinations, the first layout, its `settings_snapshot` listing both),
and the next job (`second-camera`) uses the saved settings only.

### Running them

The whole lane, as Jenkins runs it:

```sh
corepack pnpm preflight:image
```

It builds the fixture cards and the image, runs the smoke test on a fresh stack, then the Cypress
suite on another fresh stack, and always brings the stack down and empties `./e2e`. Each stack
publishes a free port, read back with `docker compose port`, so nothing else on port 8000 gets in the
way. The stack logs and a listing of `./e2e/import` stay in `results/`.

By hand, to run one spec again and again against a stack you keep up:

```sh
mkdir -p e2e/drop                                                    # the drop folder's bind source, yours
node scripts/make-fixture-cards.mjs                                  # the cards the stack mounts at /cards
docker build -t aim --build-arg APP_VERSION=dev --build-arg NEXT_PUBLIC_APP_VERSION=dev .
MSYS_NO_PATHCONV=1 docker run --rm --entrypoint rm -v "$PWD/e2e:/e2e" aim -rf /e2e/config /e2e/fake /e2e/import /e2e/camera
docker compose -f docker-compose.e2e.yml -p aim-e2e up -d --wait
corepack pnpm cypress:e2e                                            # every push spec
corepack pnpm cypress:e2e --spec cypress/e2e/03-reinsert.cy.ts       # one spec, relative to apps/web
docker compose -f docker-compose.e2e.yml -p aim-e2e down -v --remove-orphans
MSYS_NO_PATHCONV=1 docker run --rm --entrypoint rm -v "$PWD/e2e:/e2e" aim -rf /e2e/config /e2e/fake /e2e/import /e2e/camera
```

- `MSYS_NO_PATHCONV=1` keeps Git Bash on Windows from turning `/e2e/...` into a Windows path, which
  makes the cleanup fail; on Linux and macOS it does nothing.
- Rebuild the image only when the app's code changes. The specs, their support files and the
  drop-in fixtures are not in the image.
- Cypress reads the stack's address from `CYPRESS_BASE_URL`, `http://127.0.0.1:8000` by default.
- Each spec resets the stack before each test, through the hooks, so specs can run in any order and
  again. That needs a stack with no user yet, or one whose user is `tom` / `change-me-1`, as the
  specs leave it. A stack the smoke test ran on has the user `smoke`: empty `./e2e` and start it
  again first.
- `./e2e` outlives `down -v`, because it is bind-mounted, and the container runs as root, so on
  Linux it fills with root-owned files. That is why it is emptied through the image.
- `./e2e/camera` is the fake camera's storage. The container writes it as root, and the camera tasks reach it through the stack, so
  nothing needs to make it first; the cleanups above (and the runners') empty it with the rest.
- `./e2e/drop` is the exception: the container only reads it, and the Cypress tasks write it as
  you. Make it first, as the block's first line does and every runner does: Docker creates a
  missing bind source owned by root, `./e2e` itself at the first `docker run -v "$PWD/e2e:/e2e"`,
  and on Linux the tasks could not write there.
- A Linux box that ran the lane before the drop folder came (Task 85) may still have that
  root-owned `./e2e`, where `mkdir -p e2e/drop` fails: `sudo rm -rf e2e` once, and the runners make
  it again as you.
- Specs read the exported files through `cy.task` (`apps/web/cypress/tasks.ts`), with paths under
  `e2e/` relative to the repository root.

### Accessibility

The specs in `apps/web/cypress/e2e/a11y/` run axe-core's WCAG 2.1 A and AA rules on every page and
state, at 1280×800 and 375×812, light and dark, and walk each page with the Tab key; they are
ordinary end-to-end specs, so the lane above runs them; `upload.cy.ts` covers the upload panel and
an upload's row, `dashboard.cy.ts` a drop folder's row, and `notifications.cy.ts` the Notifications
page empty, with an unread entry and with it read; the bell is a Tab stop in every page's top bar. The Tab walk judges a focused control that is only partly scrolled into view by its visible part (WCAG 2.4.11, not entirely hidden); one wholly off screen, covered or hidden still fails (R932).
A check waits for the page's `<title>` before axe runs: `checkA11y` (`apps/web/cypress/support/a11y.ts`) first requires a non-empty `document.title`, retrying up to the command timeout
and failing there, naming WCAG 2.4.2, when none ever comes (R1108). One e2e run once saw `document-title` fail on `/notifications` after a client-side navigation, with the content
rendered and no `<title>` yet; it was not reproduced in 25 idle runs and about 100 loaded navigations. The probable mechanism, from `next/dist/client/components/app-router.js`, is
that Next re-keys its head on a client-side navigation and renders the title a pass after the content; a gap on a hard load is not excluded. (After such a navigation the
document holds two `<title>` elements with the same text; axe counts the first.)
`contrast.cy.tsx` among the component tests measures every colour pair the UI uses. With
`CYPRESS_A11Y_SHOTS=1` and `--browser chrome` the same specs take the visual pass's screenshots and
measurements into `apps/web/cypress/screenshots/`.
[accessibility.md](accessibility.md) has what is checked, how to add a page, the visual pass's
findings, the known exceptions and the measured ratios.

## The desktop app

The Windows app (`apps/desktop`, [architecture.md](architecture.md#the-desktop-app), [deploy.md](deploy.md#the-desktop-app)) is the first part of AIM that is tested mostly with stand-ins for the program it ships in. This section says what is tested and how, what a real run of the unpacked app has shown and what nothing has, and what the owner's first build and hands settled or must settle. **Nothing here says that a thing was tried on a real installer, by a person, or on any PC but the development PC, unless it says so.**

### The `desktop` test project, and the tests that tie lists together

- **The `desktop` project** (`corepack pnpm exec vitest run --project desktop`) runs the shell's modules on fakes, in every gate, on Windows and Linux, with no Electron program: the state machine (`shell.test.ts`, every path of a start, a stop, a second launch, a failed start and a session end), the window's rules (`window.test.ts`: which requests carry the secret, redirects, navigation, permissions, the clearing of stale state), the bridge and its main-process side (`bridge.test.ts`, `ipc.test.ts`, `pickers.test.ts`), the folders (`paths.test.ts`, with a user folder that has a space and a non-ASCII letter), the settings file (`settings*.test.ts`, with refused renames and reads), the ports (`ports.test.ts`, `free-port.test.ts`, which binds real loopback sockets and, with `AIM_TEST_WILDCARD_LISTEN=1` only, a program on the wildcard address and a dual-stack one ([Tests that skip on some machines](#tests-that-skip-on-some-machines); otherwise the fakes cover that rule, and on Linux a wildcard holder already makes the loopback listen fail), and `listen-hosts.test.ts`, which refuses any `.listen(` in the shell's sources without a loopback host), the supervisor as a child (`server.test.ts`, with a fake clock), the proof (`proof.test.ts`), `--quit` (`quit-request.test.ts`, `entry.test.ts`), the log's tail and the two static pages (`static-pages.test.ts` runs each page's script against a fake document with hostile strings). Wave 3 (`v1.19.5`) adds, in the same project and in the same way: the tray's menu and every click, the notifier and the page's calls with their bounds (`tray.test.ts`, `shell-tray.test.ts`, `notify.test.ts`, `page-calls.test.ts`, `page-notices.test.ts`, `quit-question.test.ts`), the settings chain that no change can be lost through (`settings-store.test.ts`), start at sign-in against both systems' entries (`autostart.test.ts`, `shell-autostart.test.ts`; one case per system also runs against a real temporary folder), the other-devices switch, the supervisor's status lines and the web's distrust (`network.test.ts`, `status-lines.test.ts`, `shell-network.test.ts`), the port module and the previous-run wait (`port-holder*.test.ts`, `shell-port.test.ts`, `previous-run.test.ts`, `shell-previous-run.test.ts`) and the lock reader, which a test compares with the worker's source (`lock-reader.test.ts`). The door is `scripts/lan-door*.test.mjs` and `scripts/start-door*.test.mjs` in `test:scripts`, against real sockets on loopback addresses (127.0.0.2 and 127.0.0.3: Windows and Linux have them) and the real supervisor over fake children. The project's environment sets `ELECTRON_SKIP_BINARY_DOWNLOAD=1`, so a module that loads Electron fails instead of downloading the program.
- **The web's side** is in the web project (`server/desktop*.test.ts`, `app/api/auth/desktop.test.ts`, `proxy-desktop.test.ts`, the proof route's test, `lib/desktop.test.ts`) and in Cypress component tests with a stand-in `window.aimDesktop` (`apps/web/cypress/support/desktop-bridge.ts`; `RootPicker.cy.tsx`, `FilePicker.cy.tsx`, `LayoutEditor.desktop.cy.tsx`, `SettingsPage.desktop.cy.tsx`, `AccountSection.cy.tsx`).
- **Tests that pin one package's list against another's**, so a change in one place fails until the other follows:
  - `scripts/workspace-packages.test.mjs`: every package of `packages/*` and `apps/*` carries the root's version; each manifest is copied in the Dockerfile's dependency stage and in the lane image; each package's `src` is in `sonar.sources`, `sonar.tests` and `coverage.include` ([versioning.md](versioning.md#starting-a-sprint)).
  - `apps/desktop/src/web-mirror.test.ts`: the bridge's types in `apps/desktop/src/bridge.ts` and in `apps/web/src/lib/desktop.ts` are the **same** type (it compiles both with the TypeScript compiler and fails with the compiler's message; it also shows that it can fail, with deliberately wrong copies), and the web's table of file extensions equals the shell's list of kinds.
  - `apps/desktop/src/imports.test.ts`: only `main.ts` and `preload.ts` load Electron; `apps/desktop/src/rename-retry.test.ts`: the shell's retry codes and waits equal the worker's (`apps/worker/src/rename-sites.test.ts` allows that one file to call `rename`); the same vector of the proof is in the web's and the shell's tests, computed on each side.
  - `scripts/desktop-config.test.mjs`: every value of the packager's configuration (the names, the per-user installer, the fuses, no signing, no update server, the files and resources), the installer step's text (it asks `AIM.exe --quit`, handles both exit codes and ends no process) and the packager's own check of the whole configuration against its schema; it reads the packager's installed source to pin what it downloads and what folder it installs into. `scripts/build-desktop.test.mjs` and `scripts/build-desktop-downloads.test.mjs`: the command's arguments and refusals, the layout check, the cache check, and the packager's environment variables read out of the installed packager. `scripts/app-icons.test.mjs`, `scripts/third-party.test.mjs` (the notices' section for Electron, Node and the shipped programs), `scripts/windows-image-gone.test.mjs` (no `-win` image tag; the installer's and the zip's names are let through).
  - For Node in the build folder: `scripts/tools-manifest.test.mjs`, `scripts/tools-fetch.test.mjs`, `scripts/build-app.test.mjs`, `scripts/preflight-native.test.mjs` (refusals of a bad Node entry, the layout of the fetch, `--with-node`, the smoke's choice and its process check).
  - For the Windows lane: `scripts/jenkinsfile.test.mjs` (the stage order, the bounds, the clean-up in a `finally`, that the lane exists only on platform builds), `scripts/ci-desktop.test.mjs` (the stamp, the record, the checksum file, the leftover rule, with real hashes and a fake process list) and `scripts/ci-images.test.mjs` (the Release gate refuses a platform release whose app was not delivered).

### What the desktop app has and has not been shown

Every line of this section is one of four kinds, and says which. **Tested with stand-ins**: a test runs the code as written with fakes for Electron, Windows, the installer and the clock. **Read by the smoke**: the app's smoke ([below](#the-apps-smoke-preflightapp)) started the unpacked app for real and a check of the run requires it, so the stage fails when it is not so (the run is named). **Unit-tested only**: nobody has seen it in a real run. **Not shown by anyone**: it needs the owner's hands, a machine setting that no gate has, or cannot be observed.

**Tested with stand-ins:**

- Every decision of the shell: the start in order, the proof before the secret is attached, the clearing before the page, a stop that waits for the supervisor and ends it only at its own bound of 50 seconds, a second launch, `--quit` and its exit codes 0 and 1, the shell's sentences, and what each failed start shows.
- The window's rules as functions: which URL gets the header and which does not (a long list of look-alike origins), a redirect out of the origin, navigation, permissions and the caller check of every bridge call.
- The web's side: the window's session with no user, the closed setup page and its 403, the 201 with no cookie, the proof route, the Account section's three states, the pickers, the typed address that opens the roots.
- The packager's configuration, as text and through the packager's own schema check; the installer step as text; the downloads and the install folder the packager *will* use, read from its installed source.
- The Windows lane and the release gate as Groovy text and `ci-desktop.mjs` as code.
- The stage `preflight:app` itself, on a fake world (`scripts/preflight-app.test.mjs`, `app-checks.test.mjs`, `app-inspect.test.mjs`) and the shell's side of it (`apps/desktop/src/smoke.test.ts`); one case runs a real PowerShell on Windows.

**Run for real, outside the app:** `build:app` with a real run of the built web server, which found and removed the one thing it wrote into its own folder; the argument refusals of `build:desktop`; one live listing of processes by `ci-desktop.mjs clean`; `preflight:native` with the machine's Node (and, where AIM's own Node is fetched, with that: it passed at the smoke's head on a PC that has it, and whether its first line named the folder's own Node is not in the report).

**The owner's first build** ([below](#what-the-owners-first-build-must-show)) made an installer and a zip once, on the development PC: the packager ran on this configuration, the installer's script compiled, and the files exist. Nobody has installed or run either.

**Read by the smoke, in a real Electron 45.3.4 on AIM's own Node 24.22.3 with the real tools, from the unpacked app** (the smoke's run that reads it is in brackets; "first run" is the stage's first start):

- The window loads the app signed in (the page's own `/api/state` answers 200 from inside the page, its address has the app's origin, and the bridge and the permissions are as below), and a plain request without the header or a cookie is refused with 401 [first run]. The web is healthy once the database is migrated, and the worker listens after it has loaded its drop-ins, so on a slow machine the page's first `/api/state` can be a 503: the shell asks again for up to 60 s (`STATE_WAIT_MS` in `apps/desktop/src/smoke.ts`) until the worker answers and the page's own status strip reads "Service ok" (its stream once the page's event hub has connected, which it does by retrying by itself), and the check judges that last answer; a page that never recovers is red (task w3clip).
- The header rule as Chromium keeps it: in a session of its own with a made-up secret, `fetch`, an image and an `EventSource` through a real 302 from the origin to a second server reach the origin with the header and the second server with none (a hit with the header is red); a same-origin redirect keeps the header on both hops; a request to `localhost`, or to another port on `127.0.0.1` (the worker's case), carries none; the `EventSource` at the origin carries it [first run].
- Where the secret is: the environment of every process of the app is read from its memory; only the supervisor and the web server hold `AIM_DESKTOP_SECRET` (a console host only as the copy its parent's creation gave it), no command line holds it, and a command line that cannot be read is red [first run].
- The programs: every process of the app is a program of the app's folder (the console hosts of Windows, from System32, excepted), and the supervisor, the worker and the web server run `resources\aim\node\node.exe`; ffmpeg, ffprobe and rclone must be found in the app's tools folder, every other tool the worker finds must be the app's own copy inside its folder (the Immich CLI is a package of the worker's), every one it does not find must be marked unavailable, and none comes from `PATH` (which holds only the system's two folders) [first run]. A `spawn` of that `node.exe` from a folder with a space and a non-ASCII letter in its name works, and no visible console window belongs to any child [first run].
- The preload and the bridge: the renderer is sandboxed, `window.aimDesktop` has exactly its thirteen members (`version`, `platform`, `importFolderNote` and ten calls: `getSettings`, `setSettings`, `pickFolder`, `pickFile`, `notify`, `setUnread`, `deviceAttached`, `setActivity`, `getOtherDevices`, `setOtherDevices`) with the version and platform the shell gave, the page has no `require` and no `process`, `getSettings()` answers from the app's page, a refused key is refused (the page sees Electron's own wrapper around the shell's sentence: `Error invoking remote method 'aim:settings:set': Error: AIM refused this call`), and the starting page, the failed page and a frame inside the app's page have no bridge [first run, the impostor run].
- Navigation: a link in the page (`location`, a form posted to another origin, `window.open`) asks for exactly one open of its own address in the system's browser (a recorder stands in for the browser) and the window stays; an iframe of another origin asks for none; for the `location` attempt and the cross-origin form the stage requires a `will-frame-navigate` event for that address (`navigationProblems` in `scripts/app-checks.mjs`; the stage requires none for `window.open`, which is the window-open handler's), and the shell's own loads must fire none of the navigation events [first run].
- Permissions: notifications, geolocation, camera, microphone and clipboard reading read as denied [first run].
- The window's keys and look: no application menu, the window's title says AIM, and F5, Ctrl+R and Ctrl+Shift+I (sent after the page's attempts to leave its origin) reach the page, reload nothing and open no developer tools: a reload is told by the window's starts of loading (`did-start-loading`, counted when a load begins, so a reload that ends after the wait or that wiped what the page recorded still shows), by the loads that finished and by the keys the page recorded [first run]. The listing of visible windows must hold the app's own window, which the shell makes visible at once, and is asked again for up to 10 seconds until it does; a listing with none is red, because a listing that saw nothing cannot say that no console window is open [first run, `windowProblems` in `scripts/app-checks.mjs`; `requireProcesses` in `scripts/preflight-app.mjs`].
- The shell's own `file:` pages load from inside `app.asar` under their content security policy: the starting page shows `Starting AIM…`, and the failed page shows its reason [first run, impostor run].
- The folders: Electron's `userData`, `sessionData`, `logs`, `crashDumps`, `temp` and `appData` all lie inside the throw-away profile, nothing is made in Roaming, and the default import folder is made where `AIM_IMPORT_ROOT` says (the server's log line `Created the import folder ...` is required) [Electron's folders at every start; the import folder's log line at the first start; the empty Roaming folder after the first start, `requireFirstRun` in `scripts/preflight-app.mjs`]. On the development PC `home` and `pictures` do **not** follow the redirected variables (Electron answers the real known folders: its Pictures folder is registered as an absolute path on another drive), which is why `AIM_IMPORT_ROOT` is set [a fact in the shell's file]; where the Pictures folder is registered the Windows default way, `%USERPROFILE%\Pictures` (the agent), a profile that has no `Pictures` is answered an empty Pictures folder (measured on the agent after build 20, [below](#the-windows-app-lane)), which is the case the smoke's profile now meets there.
- The program's fuses are the configured ones except `GrantFileProtocolExtraPrivileges`, which stays on (the shell's own starting page shows no text without it: measured on this program, three starts of three empty with it off), and `AIM.exe --quit` under `ELECTRON_RUN_AS_NODE=1` and a `NODE_OPTIONS` that names a missing file exits 0 at once with nothing printed [first run].
- `AIM.exe --quit` with nothing running exits 0 at once, printing nothing a user would see; against the running app it exits 0, the whole tree is gone, the supervisor's log shows the orderly stop, and a start straight afterwards gets the lock; a second launch exits 0, tells the first instance once and starts no second server [first run].
- The shell killed outright (`taskkill /F`) while ffmpeg is encoding a long clip: nothing of the tree is left after 7.6 to 9 seconds, the supervisor's log says the parent was gone and the stop was in order and ends with `exit 0` with no forced end and no bound run out, and the next start finds the job already failed by that stop, nothing running or queued and no half-copied `.part` file [kill run, third start].
- A copy of the app that nothing may write to (a deny entry for the user on its folder, proved by a failed write) starts and serves `/`, `/jobs`, `/cards`, `/notifications`, `/settings` and `/login` to a signed-in browser, and a manifest of its 11,152 files is the same afterwards [read-only run]. The build's own layout line (the shell's archive, the tools, no link) is read from the build's output.
- An impostor that takes AIM's port between the shell's check and the web's start and answers the health route 200 gets no request that carries the header and no page (a request for the proof may reach it: it carries a nonce and no secret), is **not ended**, and the window shows the failed page that names the port and the program ("Another program is using port N, which AIM needs (the program "node.exe", process P). ..."); its `--quit` takes under 25 seconds more than the warm bare `AIM.exe --quit` of the same run (the smoke times two first and takes the shorter: the first is a cold start), where it took 36 more [impostor run; the page and the program were read].
- A leftover AIM of the user's own (a stand-in made from the app's own `node.exe`, of this user, with no lock held) that holds the saved web port before the start is ended before the port is stepped around, the app's output says `aim: ended a leftover AIM that held port N: process P (path)`, the saved ports in `desktop.json` stay, and the window loads signed in; the same stand-in taking the port after the free check is ended too and the app starts again once [leftover runs: three real runs ended three stand-ins each].
- The app started right after the shell was killed (200 to 300 ms) waits for the old run (its output says it waited, more than 0 ms), and loads the app signed in while the old tree takes about 10 s to end; killed again during an encode, `AIM.exe --quit` launched at once answers 0 only after the old tree is gone (a listing taken while it runs finds part of the tree alive, and one taken when it answers finds none), and with nothing running takes about 2.3 s [kill run].
- `scripts/smoke.mjs` signs in as a browser with the password the app was given and imports from the fake card [first run].

**What the first real run showed that the stand-ins had wrong** (each is fixed or recorded; the unit tests had faked it right):

- On Windows a child that is not detached is killed with its parent by the job object Node puts it in, so a killed app took its supervisor with it before the supervisor could stop in order. The supervisor is started detached now.
- Electron 45 fires `will-frame-navigate`, and no `will-navigate`, for a navigation of the main frame that is prevented, so a link to another site opened nothing. The open is made there now.
- The immich CLI and `aim-helper.exe` are found at the worker's bundled paths and not in the tools folder; the console hosts of the supervisor and the web server carry a copy of the secret their parent had; the page sees Electron's wrapper around a refused call.
- Turning the `GrantFileProtocolExtraPrivileges` fuse off (the first reading of the shell's security) left the starting page empty. It stays on, and the page's text is a check.
- A stop that reaches the supervisor before the worker has written its token waited for the whole kill delay (38 s) and ended the worker by force. Seen at every run of the impostor run, where `AIM.exe --quit` took about 37 seconds; **fixed in `v1.19.5`**: the supervisor asks again for up to 10 s and then ends the worker by its handle, and the same run's quit took 0.6 to 1.8 s.
- **What wave 3's smoke runs showed** (each fixed): the impostor run's window loaded two failed pages in a row and the stage judged between them; a first start that stepped around an old web's port let the saved pair drift; the shell's proof could fail before the supervisor's `already running` exit; the tools list is filled after the worker's first check, so a quick restart cannot be asked for it; and the hostile `--quit` 100 ms after another launch printed a line of Chromium's own about its shader cache in about four of eight runs, which is now kept apart as the engine's and not read as the app's output.

**Unit-tested only** (the app's smoke does not do it, and nobody has seen it for real):

- A failing write of `desktop.json` tells the page the fixed sentence with no path (`ipc.test.ts`); the real run that made the file read-only was dropped.
- The shell's stop for `SIGINT`, `SIGTERM` and `SIGHUP`, and a settings file that cannot be read.

**Not shown by anyone** (the owner's hands, a machine setting, or not observable):

- The installer: double-clicked as a standard user, over a running AIM, over a stuck one, silently over a stuck one, and the uninstaller; the Start menu and installed-apps entries and the publisher Windows shows; no change to the installed folder while AIM runs; the zip unzipped in Explorer by a standard user; the properties and icon of `AIM.exe` at every size; whether the installer's `--quit` step does what its text says (the script compiled; nobody has run it).
- A real shut-down and a real log-off with an import running, and a shut-down that is then cancelled (AIM is closed afterwards: the price of holding it back); that `query-session-end` and `session-end` fire for a hidden window, in what order and with which reasons.
- The look: the taskbar entry and icon, the window on a real monitor, the system's folder and file dialogs and a New folder button, a minimised window revealed by a second launch in each state, Ctrl+C, V, X and A in a text field with no menu, Pictures moved into OneDrive and the real note under Root, a 20,000-character log on the failed page, and a first load of the app's page that fails.
- A download through the window; a drop of a file or a link on the window; copying out of the window and pasting into another program (the smoke would overwrite the clipboard); `showDirectoryPicker`; the addresses `file:`, `ms-settings:`, `search-ms:` and `javascript:` and `history.back()` (a wrong guard would start programs on the owner's desktop); `location` through a redirect; a server redirect of the main frame (no route redirects).
- A system proxy or PAC file that proxies everything never seeing a request to `127.0.0.1:<port>` (Chromium bypasses loopback by default; nobody has tried a logging proxy); a client certificate sent to a subresource host (the smoke has no TLS server that asks).
- A link click that opens the real default browser, once.
- The window's stored data between runs (the theme kept), the shell's behaviour with a scanner holding `desktop.json`, and a real `AIM.exe` on a PC with Smart App Control on, if one is at hand (D120).
- The manual move of a native install's settings ([deploy.md](deploy.md#moving-a-native-installs-settings-into-the-app)) from a real `v1.18` install; two Windows accounts signed in at once, each with its own AIM.
- A real card in a reader and a real camera: the Windows device checks below are run **on the installed app after this sprint** (D102); [the list below](#checks-only-the-owner-can-make) starts from the installer.
- The Jenkins lane's last stages ([The Windows app lane](#the-windows-app-lane)): the lane has run nine times on the agent (builds 4, 7, 9, 11, 13, 16, 18, 19 and 20; build 18 was in `test:ci:lane` when the controller's SonarQube stage failed, no code cause); build 13 was the first to pass `preflight:native` there and the first to reach `preflight:lane:native`, which failed (Hugin could not start on a PC with no Visual C++ runtime); build 16 showed the `v1.19.6` fix working there, ran the real-tool suites on the agent for the first time (19 of 20 files passed) and stopped in `preflight:lane:native` for two causes of the test harness (a hook's 10 s default and the JUnit report's path under `CI`, both fixed in `v1.19.7`); build 19 (on `v1.19.7`) showed that those two fixes hold there (`preflight:lane:native` passed, in 13.1 minutes: the first time the real-tool lane passed on the agent) and reached `preflight:app` for the first time, where the smoke failed at its first launch (`--quit` with no AIM running: "exit 1 after 43401 ms"); build 20 (on `67aa11b8`, `v1.19.8`'s candidate, the first run in the new order) reached the smoke nine minutes into the build and failed at the same step ("exit 1 after 43664 ms", the program having printed its own smoke-mode line: it started and answered 1), and the cause was found after it: the system named no Pictures folder for the smoke's profile and AIM did not start without one, as the controller found it ([below](#the-windows-app-lane); the code of `v1.19.9` is changed for it). **Still not shown:** that the fixed app starts on the agent; the smoke's steps after its first launch there; `build:desktop` and the hand-over there (they have never run), any installer, any install of the app, the test stages after a build and `version back` on the agent.
- **Wave 3's tray, notifications, start entry and other devices**: run with stand-ins for Electron and Windows only (the smoke does not touch them: it never changes a setting and has no tray to read). Each is an item of the owner's list below.
- That anyone has used the app.

### What the owner's first build must show

The first real `corepack pnpm build:desktop --dir --fetch`, then `corepack pnpm build:desktop --fetch` ([deploy.md](deploy.md#building-the-app-from-a-checkout)), was the packager's first run on this code, and Jenkins repeats it on every release build. The owner ran it on 2026-11-20 on the development PC (`node scripts/build-desktop.mjs --fetch` at the sprint's head `d59ae6e`; about 6 minutes from the packager's start to the installer). What it showed, item by item, and what nobody has reported:

1. `--dir` first, with Node fetched; then the full build. **Done**: the real Node zip was fetched (`vendor\tools\win32-x64\node\node.exe`, v24.22.3), the build ended successfully with both files.
2. The packager's log. The four lines of the `--dir` build (`packaging platform=win32 arch=x64 electron=45.3.4`, `updating asar integrity executable resource`, `executing @electron/fuses`, `file signing skipped via signExecutable configuration`) are in the log of the app smoke's own builds, which ran `build:desktop --dir` many times; no `app-update.yml` is in `resources`. **Not reported by anyone**: the lines of the full build (`building target=nsis ... oneClick=true perMachine=false`, `building target=zip`) and whether any line named `pnpm`, a default icon, a certificate or a signing failure; they were in the owner's terminal.
3. The caches. **Seen**: `%LOCALAPPDATA%\electron\Cache` holds `electron-v45.3.4-win32-x64.zip`, and `%LOCALAPPDATA%\electron-builder\Cache` holds `7zip@1.0.0`, `nsis-3.0.4.1` and `nsis-resources-3.4.1` and **no** `winCodeSign` and no `rcedit`: the reading of the packager was right. A `--dir` build without `--fetch` from the filled caches downloaded nothing (the smoke's builds); the full build without `--fetch` has not been run.
4. The installer compiler. **Seen**: the script `installer.nsh` compiled at its first compile (the build stops on a warning), and the installer exists. **Not reported**: the time of that step against the packager's four-minute limit (the whole build ended), and whether the temporary `AIM-<version>-x64.nsis.7z` was gone.
5. The layout and the files. **Seen**: the layout line is read by the smoke from every build's output and was right; `dist\desktop\win-unpacked` holds `AIM.exe`, `LICENSE.electron.txt` and `LICENSES.chromium.html`, `resources\app.asar`, `resources\aim\` (`VERSION`, `helper`, `node`, `start.mjs`, `web-entry.mjs`, `worker`, `web`, `tools`), `resources\icons`, `LICENSE.txt` and `THIRD-PARTY-NOTICES.md`; the installer `AIM-1.19.0-win-x64-setup.exe` is 273,268,603 bytes (261 MiB, SHA-256 `e463fef8c82d587a3af2dda15e370bd6fa60dafdcfbe9ecc70b7aabe3e6509d4`), the zip `AIM-1.19.0-win-x64.zip` 397,692,585 bytes (379 MiB, SHA-256 `b7d3a371407c53ee4acdd0505509595e47a12133f7d24e17f9fbd365f369141e`), and the unpacked app is 1.1 GB in 11,152 files. (The files carry `1.19.0` because the root `package.json` did when it was built; a release stamps its own number.)
6. The zip unpacked in Explorer by a standard user. **Not shown by anyone.**
7. `AIM.exe`'s properties. **Seen** by reading the file's version information: ProductName AIM, FileDescription AIM, CompanyName Thomas Southcott, copyright "Copyright © 2026 Thomas Southcott", version 1.19.0, not signed (D111); the installer's: ProductName AIM, CompanyName Thomas Southcott, description "AIM, the Automatic Import Machine, as a desktop app". The fuses are the configured ones and `AIM.exe --quit` under `ELECTRON_RUN_AS_NODE=1` and `NODE_OPTIONS` ignores both: **read by the smoke**. The icon at every size: **not shown by anyone**.
8. `.next\server\app\` holds the same prerendered pages as before the web stopped writing its cache to disk. **Not compared by anyone**; the run-time side is read by the smoke's read-only run (six pages served from a copy nothing may write to, the manifest unchanged).
9. The installed folder is `%LOCALAPPDATA%\Programs\AIM` (not `@aimdesktop`), and `%APPDATA%\AIM` does not exist after a run. The Roaming half is **read by the smoke** (nothing is made in the profile's Roaming folder); the installed folder is **not shown by anyone** (nobody has installed it).
10. Install by double-click as a standard user, over a running AIM, over a stuck one, the uninstaller, and an update running `AIM.exe --quit` at most twice, as in the owner's list below (sittings 1, 9, 10 and 11). **Not shown by anyone.**

### The app's smoke (`preflight:app`)

`corepack pnpm preflight:app [--fetch] [--keep-logs]` (`scripts/preflight-app.mjs`; `scripts/app-checks.mjs` holds what it requires, `scripts/app-inspect.mjs` what it asks Windows) is the first time the desktop app runs as an app, on every gate. It is in `preflight` after `preflight:lane:native`, and the Jenkins Windows lane runs it before it builds the installer (`corepack pnpm preflight:app --fetch`, 45 minutes allowed). It builds the unpacked app with `build:desktop --dir` (a `--fetch` given to the stage is handed on to that build and never added: without it the build downloads nothing and, when a file is missing from the packager's caches, says what to fetch once), copies it to `dist/desktop-smoke/José Müller app` (a space and a non-ASCII letter; inside the checkout, so a leftover process is found by its program lying inside the workspace) and starts `AIM.exe` from there with an environment of its own: this checkout's `AIM_` settings, everything `ELECTRON_*` (an Electron-based editor sets `ELECTRON_RUN_AS_NODE`, which would make `AIM.exe` run as plain Node; the stage says in one line when it removes it), `NODE_OPTIONS`, `NODE_ENV`, `PORT` and `HOSTNAME` are dropped; `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP` and `TMP` point into a throw-away profile `dist/desktop-smoke/profiles/<run>/José Müller`; `PATH` is the system's own two folders (a check fails the run if either holds a tool); the fake devices, `AIM_TEST_HOOKS`, a user for the browser path (`AIM_USERNAME`, `AIM_PASSWORD`) and the import folder are set.

The shell is told `AIM_DESKTOP_SMOKE=<file>` and writes what it observed (`apps/desktop/src/smoke.ts`); with the variable unset it does none of it. Smoke mode may do four things beyond writing the file, all harmless and all only then: it records the address of a link in place of opening it in the system's browser, it runs probes against two loopback servers of its own with a hidden window of an in-memory session and a made-up secret (every probe address carries a random token, and a request without it is "foreign" and red), it asks the app's page to try to leave its origin, and it reads the window's menu and title and sends it three keys. It writes no setting (the one `setSettings` call of the page uses a key that is refused). A shell with the variable left set therefore opens no link in the browser, and says so in one line that starts `aim smoke:` and names the file, on its standard error (the stage reads it through a pipe; whether a console shows it to a person is not shown). A launch that cannot go on (a plan that cannot be made, a folder that cannot be prepared, a shell that cannot be set up) says why in one more such line, `aim smoke: the launch cannot go on (AIM.exe --quit) and ends with exit 1: <reason>` (`(a normal start, which shows a message box)` for a normal launch). A `--quit` launch has two more reasons, both about its wait: the wait for a running AIM fails (it rejects or throws), `... ends with exit 1: the wait for a running AIM failed: <the error's words>`, and the wait answers 1, which it does after its 90 seconds, also when its look at the lock or at the program list keeps failing and counts as "still running", `... ends with exit 1: a running AIM did not go away within the wait (or its look at the lock or the program list failed)`; a wait that answers 0 says nothing. The line is written with a synchronous write to descriptor 2 that counts the bytes it took, with `console.error` as the fallback (`writeSmokeLine` in `smoke.ts`), before the box and the exit, so it is complete before the process ends; no run has yet shown the line from a failing launch; without the variable a `--quit` launch stays silent and a normal one shows its box as before. The file is written whole, one write at a time: to a temporary file, then moved over by the shell's retrying rename (`atomicWrite` in `smoke.ts` with `renameRetry`, `main.ts`). The stage then requires, in order, with the step, what was expected and what was observed for every red:

1. The built program: the fuses are as the packager's configuration says (with `GrantFileProtocolExtraPrivileges` left on), `AIM.exe --quit` with no AIM running exits 0 at once with no output but smoke mode's own line, of which there must be exactly one, naming the shell's file (`requireFirstRun` in `scripts/preflight-app.mjs`), and the same launch with `ELECTRON_RUN_AS_NODE=1` and a `NODE_OPTIONS` that names a missing file exits 0 at once with no output apart from smoke mode's own line, which that launch need not show (the hostile launch in `requireFirstRun`).
2. **The first start**: the shell's file (the window loaded the app signed in, the folders Electron reports are inside the profile, the bridge, the tools and where each was found, the header rule, the window's menu, title and keys, the navigation attempts), a request without the header refused, the processes (every one a program of the app's folder, console hosts of Windows excepted, the supervisor, the worker and the web on the app's own Node, the secret in the supervisor's and the web's environment only and in no command line, no console window), the server's log line that it made the import folder in the work folder, `scripts/smoke.mjs` as a browser with `SMOKE_USERNAME` and `SMOKE_PASSWORD`, a second launch (the first instance is told once, no second server), `AIM.exe --quit` against the running app (exit 0, the tree gone, the orderly stop in the log), and an empty Roaming folder.
3. **The kill run**: the app started again, a card of one long clip plugged, an ffmpeg seen encoding it, `AIM.exe` ended outright with `taskkill /F`: nothing of the tree left within 60 seconds, the supervisor's log from that start saying that its parent was gone, that the worker was asked to stop and that it stopped (`start: stopped, exit 0`) with no forced end and no bound run out. **Since wave 3 the app is started again at once, while the old supervisor still stops** (with a folder of its own with no card, because the long card is still plugged in the old one's folder): the app's output must say it waited for the previous run (`aim: another run of AIM still uses the config folder ...`, then `aim: the config folder is free (waited N ms); starting`, with N above zero, and the message names how long after the kill the start was made and when the old tree was seen gone, so a red says whether the old run ended too soon), and the window must load the app signed in (`loadedAppProblems`: the tools list is not asked, the worker fills it after its first check); since the race fix the shell also waits, after the web is healthy, until the start's own worker holds the config folder (the lock carries another token than before the start; up to 60 s, `WORKER_LOCK_WAIT_MS`) before it gives the proof and loads the page: one of three app-smoke runs on 2026-11-25 had ended on "AIM stopped unexpectedly (exit code 3)" because the web was healthy before the new worker reached the lock; the job of the long card is `failed` with a message that says it was interrupted (the stop ended it), the start-up recovery had none to mark, nothing is running or queued and no `.part` file is left. **Then the restarted app takes the long card and is killed in its turn while it encodes, and `AIM.exe --quit` is launched at once:** a listing taken WHILE it runs must find part of the killed tree alive (red if none: the check would prove no wait), it must answer 0 within 100 seconds, and a listing taken when it answers must find none of the killed processes. A red in the log's lines does not stop the run; the stage goes on and ends red with it.
4. **The read-only run**: the app folder made unwritable for this user (a deny entry, proved by a failed write, removed before the manifest is compared), `/`, `/jobs`, `/cards`, `/notifications`, `/settings` and `/login` served to a signed-in browser, and the manifest of the folder the same before and after.
5. **The impostor run**: a program (this script's own Node) takes AIM's web port as soon as the supervisor's log file appears (after the shell's free check, before the web binds) and answers the health route 200 (the hostile shape: it wants the window's proof); it gets no request that carries the header and no page (a request for the proof may reach it, a nonce and no secret, and whether the proof or the web's end comes first is a race that ends on the same page), it must still be listening afterwards (AIM never ends a program that is not its own leftover), and the window must end on the failed page that names the port and that program, read by the shell's file (not an earlier or later page). The quit of that app must take under the time the warm bare `AIM.exe --quit` took in the same run (the shorter of its two, since the first is a cold start) plus 25 seconds (`earlyQuitLimitMs`, `LIMITS.quitEarlyExtraMs`: the 10 s token wait and a margin; it took 36 seconds more than a bare start before the stop's new timing). A fixed number measured the machine: a cold start is 1.5 to 3 s on the development PC and was expected to be several times that on the agent.
6. **The leftover run at the start**: a stand-in made from the app's own `node.exe` (of this user, with no lock held) already holds the saved web port before the app starts; the shell must end it before it steps around the port, say so in its output (`aim: ended a leftover AIM that held port N: process P (path)`, with that pid and path), keep the saved web and worker ports (`desktop.json` is not rewritten), and the window must load the app signed in on the saved port.
7. **The leftover run at race time**: the same stand-in takes the port after the shell's free check and before the web binds; the shell ends it, says so, starts again once and the window loads the app signed in.

**What a red at a launch says.** A program that the system could not start is its own outcome, neither an exit code nor "no exit": the line reads `observed could not be started (<code>: <message>)` (for example `EPERM: spawn C:\...\AIM.exe EPERM`; Windows may report a refusal as the child's error or by throwing from the start call, and both are this outcome, and both name the program: the child's error holds the path in its message, and when the message does not hold it (a start call that throws says only `spawn EFTYPE`) the line adds `, program <path>`, as in `could not be started (EFTYPE: spawn EFTYPE, program C:\...\AIM.exe)` against `could not be started (ENOENT: spawn C:\...\none.exe ENOENT)`; `startFailureOf` in `scripts/preflight-app.mjs` also keeps the system call and the time after the start call, but only the code and the message are printed, and for a launch the time after the line, `after N ms`), and no check that wants an exit 0 reads it as one. When the first `AIM.exe --quit` with no AIM running (or the one with the hostile environment) does not end as required, the failure also gives how many smoke-mode lines the launch printed and every one of them in order (they are the only sign that the program's own code ran; the first says smoke mode is on, and a launch that cannot go on says why in the next) and the result of ONE more identical launch made right after (`asked once more: exit 0 after N ms, ...`), which first waits until nothing of the first launch still runs, as the launches of a passing run do (if that wait runs out the text says which programs were still running, and if the wait itself fails, because the process listing was refused or the run was interrupted, it says `asked once more (the wait for the first launch's programs to end failed: <the error's words>)` and the launch is made anyway: `could not be made` is said only when the launch itself could not be made); that is information, the run stays red whatever it does, and a launch that passes is not asked again. Two durations are printed before the first launch, never judged: `the copy of the unpacked app took N ms` and `the first launch began N ms after the copy ended`. Before the first start's file is judged (so a red file still shows it), one more line says what the app reported for its home and Pictures folders (`preflight:app: the app says its home folder is <...> and its Pictures folder is <...>`, `foldersLine`; the shell's own words `(the system names none: ...)` when the system named none), never judged: it is how a console shows whether the system named a Pictures folder for the throw-away profile.

The page's attempts to leave its origin are judged apart (a red there does not stop the checks after it). After every run `--quit` or the kill ends the app, and the stage ends every program found running under `dist/desktop-smoke` and removes the folder; the folder is also removed at the start. On a red run the logs of every run and the shell's files are copied to `dist/desktop-smoke-logs` first (the path is printed), and `--keep-logs` keeps them on a green run too. Every bound is in one table (`LIMITS` in the script). Elsewhere than Windows the stage prints one line saying the app is not built there yet (wave 4) and passes; `preflight:linux` does not run it.

It needs the fetched Node and tools (`AIM_BUNDLED_TOOLS_DIR`, or the checkout's `vendor/tools`), Electron's zip in the packager's cache (or `--fetch`) and **a desktop session**: the app's window opens on it for each of the runs (the probe window is hidden). It costs 2.9 to 3.5 minutes on the development PC with the packager's caches filled with wave 3's seven steps (the build is under a minute when the web build is cached). Its runs on the development PC, with the real app: 16 while it was built, two green runs in a row after its first corrections (3.0 and 3.1 minutes), and green runs at the heads of wave 3's tasks (the port work 3.7 to 4.8 minutes, the stop's timing 2.9 to 3.4 minutes). Its output is read through a pipe, and Chromium's own log lines (`[pid:MMDD/HHMMSS.mmm:LEVEL:file] ...`) in a launch's output are kept apart as the engine's, said in the stage's log and not read as the app's output. It has run twice in Jenkins, in builds 19 and 20 on the agent, and failed at its first launch both times (`--quit` with no AIM running, "exit 1 after 43401 ms" and "exit 1 after 43664 ms"; [what was checked afterwards, and the cause](#the-windows-app-lane): a Pictures folder the system cannot name, the code changed for it in `v1.19.9` and not yet shown to work on the agent). The Jenkins agent is a standard user, and build 20 showed that the unsigned `AIM.exe` started under it and ran its own code (each launch printed the program's own smoke-mode line); the checks made on the agent after build 19 found no Defender detection or block and Smart App Control in its evaluation mode, which observes and does not block. The smoke's steps after the first launch have not run there.

**What it does not do**: it never runs the installer, never touches the real profile (every folder Electron reports is checked to lie inside the throw-away one, and `home` and `pictures`, which do not follow, are not written to), never calls anything that changes a setting, never opens a real browser, never makes a download, a drop, a log-off or a clipboard write, and starts none of the addresses (`file:`, `ms-settings:`, `search-ms:`) that could start a program on the desktop. What is therefore not shown is the list above. The tests of its logic run in `test:scripts` on both machines with a fake world and no Electron (`scripts/preflight-app.test.mjs`, `app-checks.test.mjs`, `app-inspect.test.mjs`, `smoke-options.test.mjs`) and in the `desktop` project (`apps/desktop/src/smoke.test.ts`).

### The smokes' bounds on a slow machine

Since `v1.19.5` (task w3clip, after Jenkins build 11; build 13 was the first run on the agent with these bounds, and `preflight:native` passed there in 6.8 minutes). The Windows agent has two cores and was measured only by inference (about 8 times slower than the development PC at the start of `preflight:native`), and a bound that is too tight there fails the smoke on a machine that is merely slow. So, for the three scripts that run on the agent:

- **The long test clip** (`LONG_CLIP_SECONDS`, 150 s of 1080p made by ffmpeg, in `preflight:native` and `preflight:app`) has a bound of its own, `LONG_CLIP_LIMIT_MS` = 600 s (35 times what the development PC takes pinned to two cores, 17 s; 100 times unpinned, 5.9 s); `makeLongClip` in `scripts/preflight-native.mjs` makes it for both scripts. Every other program the two scripts run keeps its short bound (30 s in the native smoke, 60 s in the app smoke).
- **`preflight:native`**: the first start to a healthy `/api/health` waits 300 s (`HEALTH_LIMIT_MS`, was 90 s) and the wait for an encoding ffmpeg after a card is plugged in 180 s (`ENCODE_LIMIT_MS`, was 60 s). The lock, kill and stop bounds are unchanged: they check AIM's own behaviour.
- **`scripts/smoke.mjs`** (run inside both smokes and by the image's gate; every bound is in `SMOKE_BOUNDS` in `scripts/bounds.mjs`): health 180 s (was 60), the worker's answer 120 s (was 30), a finished import 300 s (was 120, because transforms are CPU work); the upload waits, the 60 s tool bound and the 30 s request bound are unchanged.
- **A bound that ends a tool or a wait says so**: "ffmpeg did not finish making the long clip within 600 s (the machine may be slow): ...", "<program> did not finish within N s (the machine may be slow): ...", "no <what> within N s (the machine may be slow)", "<METHOD path> did not answer within N s (the machine may be slow)" (`execBounded` and `until` in `scripts/bounds.mjs`; a non-zero exit and a full output buffer are left as they were, and only a process ended by its time-out counts as a bound). Before, build 11's line was "Command failed" with no stderr and no reason.
- **`preflight:app`**: the shell asks again for up to 60 s for a worker that answers later than the web before the check judges the page (above, "Read by the smoke"); the three start limits carry that minute on top (`startMs` 150 s, `leftoverMs` 270 s, `afterKillStartMs` 210 s, plus it). Every other limit of the app smoke was timed on the development PC and is at least ten times its measured time unless it is itself a regression guard: `encodeMs` 180 s (the native smoke's own `ENCODE_LIMIT_MS`), `quitNothingMs` 440 s for the first, cold `AIM.exe --quit` of a run (the first start of a program that was copied a moment before: 43.4 s in Jenkins build 19 and 43.7 s in build 20 on the Windows agent, a Windows 11 VM, against 2 to 6.7 s on the development PC; ten times the slowest of them is 437 s) and `quitWarmMs` 70 s for the launches after it (the hostile environment's and the one asked once more; the one asked once more ended in 0.3 s on the agent in build 20, but on the failing path before its wait; a whole bare `--quit` took 2 to 6.7 s on the development PC; no run on the agent has timed a whole `--quit`), `tidyQuitMs` 40 s (was 20) and `windowMs` 30 s (was 10); the guards stay as they were, `quitEarlyExtraMs` 25 s (added to what the same run measured for the warm bare `--quit` (the shorter of the first run's two); below the 36 s the old wait added) and `killGoneMs` 60 s (a ceiling a little above the supervisor's own 43 s stop bound: a stop that takes longer is a defect, so it is kept below ten times its measured 6 to 8 s on purpose). `LIMITS` in `scripts/preflight-app.mjs` is the list.

The bounds are the development PC's measurements times a ratio that is itself an inference; nothing here says the agent will pass: build 12 or 13 will show.

## The preflights

A preflight is a local run of what Jenkins will run, from the same commands.

| Command | What it proves | Needs |
| --- | --- | --- |
| `corepack pnpm preflight` | The whole push pipeline passes here: lint, typecheck, `test:scripts`, `test:ci` with the coverage gate, `preflight:native`, `preflight:lane:native` (on Windows only; a one-line no-op elsewhere), `preflight:app` (the desktop app, on Windows only; a one-line pass elsewhere), the component suite, `preflight:image`, the ESLint report and the SonarQube scan with its quality gate. About 20 minutes. | Docker, and `.env.sonar` (below) |
| `corepack pnpm preflight:native` | The native smoke: AIM built as a folder (`dist/aim`) starts on this machine, imports a card and an upload, encodes a clip and writes it with the rclone exporter, stops cleanly, and ends AIM outright with an encode running: on Windows nothing may be left, on native Linux a killed supervisor must leave nothing and a killed worker leaves its tools (reported, a known limit), and a proper stop leaves nothing on both ([below](#the-native-smoke-preflightnative)). About a minute and a half. It needs ffmpeg, ffprobe and rclone (it fails at once without them). It runs in `preflight` after `test:ci` and inside `preflight:linux`. | Node, corepack; network for the first build |
| `corepack pnpm preflight:image` | The image builds, the smoke test passes on it, and every push end-to-end spec passes against it. | Docker |
| `corepack pnpm preflight:linux` | The committed tree passes lint, typecheck, `test:scripts` and `test:ci` on Linux as an unprivileged user, so the POSIX-only tests run, and so do the rclone suites, against the rclone release the `Dockerfile` pins, the restic suites, against the restic release it pins (downloaded, checked against its SHA-256 and unpacked with `bzip2`), and the ASC MHL writer's cases against the reference `ascmhl` tool (a pinned PyPI release in a venv). It installs the same tools as `preflight:lane` (`scripts/lane-tools.mjs`). | Docker |
| `corepack pnpm preflight:lane` | The worker's real-tool suites (`scripts/lane-suites.mjs`) pass in the lane image `aim-lane-test:<hash>` as an unprivileged user, against real rclone, restic, dnglab, ffmpeg, libheif, Hugin, enfuse, enblend, `ascmhl-debug` and the real `immich` CLI, run against the fake Immich served on a loopback port. It fails, never skips, when a tool is missing. | Docker |
| `corepack pnpm preflight:lane:native` | Windows only. The same real-tool suites as `preflight:lane` run on this PC, against the programs that `corepack pnpm tools:fetch` fetched ([Tools on Windows](deploy.md#tools-on-windows)) or that are in the tools folder or on `PATH`: a missing or wrong program stops it with one message before any suite runs, and the only skips it allows are the lane's own (cases that need the owner's camera files) and cases that cannot exist on Windows ([below](#the-native-real-tool-gate-preflightlanenative)). Off Windows it prints that it has nothing to do and exits 0. | Windows 10 or 11 and the fetched programs of that table |
| `corepack pnpm preflight:app` | Windows only (elsewhere one line says the app is not built there yet, and it passes). The desktop app's smoke: `build:desktop --dir` builds the unpacked app, which is copied to a folder with a space and a non-ASCII letter and started for real (Electron, AIM's own Node, the bundled tools) with a throw-away profile, the fake devices, the test hooks and a `PATH` that holds none of the tools; the shell reports what it saw, `scripts/smoke.mjs` runs against its server as a browser, the app is quit, killed during an encode and started again at once, run from a copy nothing may write to, restarted right after the kill and quit again, faced with an impostor on its port and with two leftover AIMs of its own (`--keep-logs` keeps the logs of a green run too). About 3 to 3.5 minutes with the packager's caches filled. | Windows 10 or 11, the fetched Node and tools, Electron's and the packager's files in their caches (or `--fetch`) |
| `corepack pnpm preflight:loop` | The worker's real card path (`lsblk`, `blkid -p`, `blockdev --setro`, `mount -o ro`) works on exFAT, FAT32, NTFS and HFS+ images attached as loop devices, including a card pulled mid-copy, and never writes to a dirty ext4 image. | Docker that allows `--privileged` |
| `corepack pnpm preflight:nightly` | The nightly job's two lanes pass: an import into a real Immich server, and a card plugged in as a loop device. | Docker that allows `--privileged` for the loop lane |
| `corepack pnpm showcase` | Not a preflight and in no gate: a screenshot of every state a stack can produce, to look at by hand ([the local showcase](#the-local-showcase)). | Docker and Google Chrome |

- `preflight:image` and `preflight:linux` depend on GitHub's release assets for `better-sqlite3`'s prebuilt
  binary and fall back to a source build (a compiler toolchain) when that download fails.
- `preflight:linux` tests the committed tree (`git archive HEAD`), not uncommitted changes, and installs its tools afresh on
  every run (including `ascmhl`: `python3`, `python3-venv` and `pip install --require-hashes -r scripts/ascmhl-requirements.txt`
  into `/opt/ascmhl`, about 50 MB). `preflight:lane` and `preflight:loop` test the tree the next commit would hold: tracked changes
  and new files, which `.gitignore` leaves in (on Jenkins that is the commit).
- The scan needs `.env.sonar` at the repository root (it is gitignored), holding `SONAR_HOST_URL` and
  `SONAR_TOKEN`. `corepack pnpm sonar` alone scans the reports already on disk, so run
  `corepack pnpm test:ci` and `corepack pnpm lint:report` first: it reads `coverage/lcov.info` and
  `results/eslint/eslint-report.json`.
- `preflight:nightly immich` or `preflight:nightly loop` runs one lane. Their first run pulls about
  3.6 GB of Immich images.

### The native smoke (`preflight:native`)

`corepack pnpm preflight:native` (`scripts/preflight-native.mjs`) is the Windows counterpart of the image smoke, and the check that the build folder works. It
builds the folder (`scripts/build-app.mjs`, the same as `corepack pnpm build:app`), then starts AIM from it the way a user does
(`node dist/aim/start.mjs`, or, since `v1.19.1` and when AIM's own Node is fetched, with the build folder's own `node/node.exe`: [below](#the-build-folders-own-node)) on two free ports with a temporary config folder, fake devices, the test hooks, `TZ=UTC` and the proxy drop-in, so it runs beside
the dev and e2e stacks. It runs `scripts/smoke.mjs` with `SMOKE_NATIVE=1` against it: health, setup, login, the worker's tools list with no helper complaint, an
import of the `basic` card, the thumbnail of its clip (a real WebP that ffmpeg made), the files on disk and a browser upload; then a second import of a card of one real clip, with the drop-in switched off and the built-in video transform (proxy preset, quality high) and an rclone exporter on:
the proxy is probed with ffprobe (it must be H.264) and the clip and its proxy must be in the rclone exporter's folder byte for byte, as the Folder exporter's copies are. The rclone exporter's remote is `local` in an `rclone.conf` the run writes into its own config folder (the worker's rclone daemon gets it with `--config`; nothing is read from the user's profile), and it writes only under the run's temporary folder: no network. The settings the smoke leaves (the video transform on, the drop-in off) are what the hard ends below rely on.

A native run needs ffmpeg, ffprobe and rclone, and it never skips for want of them. Before the build, `preflight:native` looks them up with the worker's own resolver (the tools folder, what ships with AIM, then `PATH`) and with the environment the AIM under test gets, and a missing one fails with one message that names [Tools on Windows](deploy.md#tools-on-windows) and
`corepack pnpm tools:fetch` (on Linux the package: `apt install ffmpeg rclone`); the smoke asks the worker's tools list again and fails the same way. `AIM_BUNDLED_TOOLS_DIR` and `AIM_TOOLS_DIR` are the only `AIM_` variables that pass through to the AIM under test, so a checkout that fetched nothing (a clean clone for a gate) is pointed at another checkout's `vendor\tools\win32-x64` by setting `AIM_BUNDLED_TOOLS_DIR`
in the shell that starts the command. What the build folder proves is the folder's own files, not the programs: in a gate checkout that fetched nothing the programs come from the other checkout by that variable, and `build:app` then prints that `AIM_BUNDLED_TOOLS_DIR` stands in for the folder's tools instead of telling a Linux build to run `tools:fetch` (the manifest lists none for Linux). `build:app` also fails when the built HEIC decoder is missing (`worker/dist/heif-wasm-child.mjs` beside `main.mjs`, or `libheif-js`'s `.js` and `.wasm` not resolving to a file INSIDE the deployed worker), and the smoke's build step runs the BUILT decoder with the folder's Node on `test/fixtures/heic/scene-320.heic` and requires a JPEG (R1200; the first run on a built folder is the first time that step has seen real output). The smoke's settings are `SMOKE_URL`, `SMOKE_IMAGE`, `SMOKE_EXPORT_ROOT`, `SMOKE_IMPORT_DIR` and `SMOKE_NATIVE`, and, for a native run only, `SMOKE_RCLONE_DIR`, `SMOKE_CONFIG_DIR` and `SMOKE_FAKE_DIR` (`scripts/smoke-options.mjs`; the image run sets none of them, so its defaults are the literals it always had).

Then it stops AIM with `node start.mjs stop` and requires exit 0, "AIM stopped", the lock released and nothing left of the process tree. Then it ends AIM outright,
once per shape, with a real ffmpeg encoding, and requires, on Windows, that nothing stays running within 10 seconds (what it requires off Windows is said below), and, on both, that the next start recovers. Each end is made while an encode runs: the run makes one 150-second synthetic 1080p clip, plugs a card of it before each end, waits until an ffmpeg below the supervisor whose command line holds `libx264` and the clip's name is running, reads the tree again so that ffmpeg (process id and start time) is in it, and only then ends AIM. The last start is stopped with `node start.mjs stop` while an encode is running, on both systems, and nothing may be left:

- **Windows:** the supervisor (`taskkill /F` without `/T`, by pid), the worker, and the supervisor's own helper. Node already puts every non-detached child in a kill-on-close job, so on
  Windows these cases prove the end-to-end property but cannot tell the helper's job from Node's own; the helper matters for detached and breakaway processes. The encoding ffmpeg must be gone with the rest within 10 seconds (0.6 to 0.9 s on the development PC); a leftover fails the run with its process id and command line.
- **Linux:** the supervisor (SIGKILL) and the worker (the supervisor ends the web). A killed supervisor must leave nothing within 15 seconds (`STOP_GONE_LIMIT_MS`, the time `node start.mjs stop` is given: the worker sees its standard input end and stops in order, which ends the encoding ffmpeg and rclone's daemon with it; `v1.19.0`, design §6.2). A killed worker leaves the programs it had started (the encoding ffmpeg and rclone's daemon, which holds port 5572), which is a known limit of a native Linux run (a plain Node parent that spawns a detached ffmpeg does the same), measured and not required: the run prints a `FINDING` line with what survived and its command line, ends it itself, and the final line says `with a known limit on linux`; anything that was not started by the worker (the web server, for the worker case) must still be gone. The recovery start after that proves the stale-lock takeover. The proper stop with an encode running is required to leave nothing on both systems, so the Linux gate still proves that a tool is ended.
  If a CPU encodes the 150-second clip so fast that the encode is over when the kill comes, the run fails saying the clip is too short; the development PC encodes it at about 6 times real time, and the run would fail on a CPU at about 30 to 50 times real time, roughly 5 to 8 times the development PC (an estimate from the 3 seconds the kill needs).

The process tree is read through Windows PowerShell's `Get-WmiObject Win32_Process` on Windows (the reader is `scripts/start.mjs`'s `listWindowsProcesses`, which the harness imports: an absolute path, an argument array, constant text, 30 seconds; the creation time is the raw CIM date converted to UTC ticks with its own offset, `CIM_UTC_TICKS`, so the repeated hour of a clock change and a PC's zone change cannot reorder a parent and its child; `tasklist`
has no parent process id). A process is in the tree only if it began no earlier than the process it names as its parent (`olderThan`: Windows keeps a dead parent's pid in its children and hands the pid out again; an unreadable or equal time decides nothing); the cleanup ends exactly that tree by pid with one `taskkill /F /PID ...`, never with `/T`, and re-checks a survivor before it ends it. After a killed worker the run excuses only an ffmpeg and an rclone below it (a worker child of another name fails the run). On Linux the tree is read through `/proc` (the gate image has no `ps`), and one process's command line the same way (the process id, checked to be a whole number, in the query on Windows; `/proc/<pid>/cmdline` on Linux); a survivor is matched by process id and start time, never by the process id alone (Windows hands a dead process's id to the next one, which happened more than once in a run) or by image name, and a Linux zombie is not one. The
hard ends run on an idle AIM, not in the middle of an import. Inside `preflight:linux` it runs in the container after that stage's own install, which needs network for the first `corepack pnpm install`. Whatever happens it ends every AIM it started (the stop command, then `endTree`) and removes the temporary
folders, and a run interrupted with Ctrl+C does the same. The build it starts with is described in
[deploy.md](deploy.md#build-the-folder-from-a-clone).

#### The build folder's own Node

Since `v1.19.1` the smoke runs AIM on the Node the desktop app ships (design §6.1, D106) when that Node has been fetched. `scripts/preflight-native.mjs` looks for it where it looks for the tools (`AIM_BUNDLED_TOOLS_DIR`, else the clone's `vendor\tools\win32-x64`: `corepack pnpm tools:fetch --only=node`, [deploy.md](deploy.md#building-the-app-from-a-checkout)) and takes it only if it is the one the manifest pins (the marker's version and SHA-256). The smoke then builds the folder with `--with-node`, runs `node\node.exe` on a one-line script that loads `better-sqlite3` from the built worker, opens `:memory:` and asks `SELECT 1` (and requires the pinned version), runs the built HEIC decoder under that Node, and starts AIM as `node\node.exe start.mjs`. After every start it reads what each of the three processes of the tree runs (the supervisor, the worker found through the lock and the web server; on Windows the command line, on Linux the real path of `/proc/<pid>/exe`) and fails, naming the role, the process id and the program, when one is not the build folder's Node. Where the Node is not fetched the run is as it was, with the machine's Node, and its first line says so, why, and the command that fetches it (`preflight:native: Node: no fetched Node: ...`; with the folder's Node the line is `preflight:native: Node: the build folder's own 24.22.3 (...)`).

**What has and has not run.** The logic runs in `test:scripts` on both machines, with a fake process world, and one real-child case that starts a copy of this machine's `node.exe` from a folder with a space and a non-ASCII letter and reads it back. The smoke itself ran once on Windows with no fetched Node (the machine's Node, `preflight:native PASSED`). The owner's first build fetched the real Node zip (`tools:fetch`, 24.22.3), so its layout against the manifest's `files` and `build:app --with-node` with it have run for real (inside `build:desktop`), and the app's smoke runs the app on it; whether this smoke's own first line named the folder's own Node in a real run is not recorded in a report. On Linux no Node is pinned yet, so `chooseNode` says the manifest pins none and the Linux smoke runs with the machine's Node.

### Checks only the owner can make

This is the list for **the installed Windows app** (D102): the owner follows it on paper, one sitting at a time, after the sprint's code is done and before the branch may be merged into `main` (D121). Everything a machine can read has been read by the gate (the suites, `preflight:app` on the unpacked app; [above](#the-apps-smoke-preflightapp)); this list is what needs a person's hands, a real installer or real hardware. **Nothing in it has been done by anyone.** Report a result as what you saw, not as yes or no: a screen, the log's line, the number.

**What to install.** The installer, or the zip, from the Jenkins build page of the first platform build that archives one: **`v1.19.9`**, if its platform build succeeds (it is not released and not yet built by Jenkins; `v1.19.5` to `v1.19.8` are released, and all carry wave 3, but their platform builds, 13, 16, 18, 19 and 20, failed before any installer was made, so no installer of any of them exists; build `v1.19.9` with the build parameter `BUILD_PLATFORMS` ticked, [deploy.md](deploy.md#the-windows-apps-lane)): under "Build Artifacts", the folder `aim-desktop/` holds `AIM-<version>-win-x64-setup.exe`, `AIM-<version>-win-x64.zip` and `SHA256SUMS`. (No build has archived them yet: the lane has got as far as `preflight:app`, which failed at its first launch in builds 19 and 20, [below](#the-windows-app-lane). An app of `v1.19.1` to `v1.19.4`, if one is ever built, has no tray: closing its window stops AIM, and sittings 2 to 8 do not apply to it.) Test as **a standard user** (not an administrator), on a PC with a card reader and, for sittings 14 to 16, a camera.

**What no sitting here can show: Microsoft's Visual C++ runtime.** Hugin's programs and dnglab need runtime files that Windows does not carry (`vcruntime140.dll`, `vcruntime140_1.dll`, `msvcp140.dll`, `vcomp140.dll`); `v1.19.6` carries them ([deploy.md](deploy.md#tools-on-windows); shown by Jenkins build 16 on the Jenkins agent, which has no Visual C++ runtime installed: Hugin's installer holds them, in a folder `System64`, and the fetch kept them; shown on no other PC), and in `v1.19.1` to `v1.19.5` it did not. The owner's PC has a Visual C++ runtime (it is in System32 here), so a sitting on it passes with or without the fix and cannot show it, and no sitting below changes for it. The proof is elsewhere, and part of it is in: build 16 ran the fetch (it kept the four files and completed dnglab), the guard (`tools:pe-needs`, which printed "6 tools … meet their imports" and let all 17 tools start) and the real Hugin and dnglab suites on the Jenkins agent, where Hugin's programs had exited with 0xC0000135 in build 13. Not yet shown: a fetch on the development PC (its owner has yet to fetch Hugin again, then `corepack pnpm tools:pe-needs` must say `ok` for every tool), the focus-stack suite on the agent (it is covered by build 19's passing `preflight:lane:native`), and the app's own smoke and installer there. A person who wants to see it on a PC of their own needs one with no Visual C++ runtime installed (a fresh Windows, or a clean virtual machine): there, after sitting 1, a focus stack, an HDR merge or a panorama job that ends with "Windows could not start it: a DLL it needs is missing (0xC0000135)" in its log is the old failure.

**Two places to read.** `%LOCALAPPDATA%\AIM\logs\aim.log` is the supervisor's, worker's and web server's log (the tray's **Open the log folder** opens its folder). **The shell's own lines** (a refused start entry, the "waiting for its previous run" lines, `aim: ended a leftover AIM ...`, a failed settings write) are **not** in that file: they go to AIM.exe's standard error. Where a step says "the app's output", start AIM from a console as `"%LOCALAPPDATA%\Programs\AIM\AIM.exe" > "%TEMP%\aim-out.txt" 2>&1` (**in cmd.exe**: if you are in PowerShell, type `cmd` first; the redirect is not the same there) and read `aim-out.txt` afterwards (a program of this kind may print nothing to the console it was started from; the redirect is the sure way). Or judge the step by what the window and the files show alone.

**If a check fails**, the tools of the old list stay for diagnosis, in [When an app check fails](#when-an-app-check-fails), after the sittings.

#### Sitting 1. Install and the first start (the installer)

1. **Start from a clean data folder.** The app was built and run on the development PC on 2026-11-20, so `%LOCALAPPDATA%\AIM` probably exists there. With AIM quit and not installed, rename it (`ren "%LOCALAPPDATA%\AIM" AIM.old`). If you keep it, say so in your report and read the expectations below accordingly: the first start is quick (no "preparing its database" wait), the OneDrive sentence and the import folder already exist, and the first-close hint (sitting 2) may already have been shown.
2. Download `AIM-<version>-win-x64-setup.exe` and `SHA256SUMS`. In PowerShell: `Get-FileHash .\AIM-<version>-win-x64-setup.exe` must give the SHA-256 that `SHA256SUMS` lists for that name.
3. Double-click the installer as a standard user. Windows shows **Windows protected your PC** (the installer is unsigned, D111). Choose **More info**, then **Run anyway**. The installer asks nothing else and no administrator password. *If there is no Run anyway button and the installer is blocked, Smart App Control is on: stop here, note the exact text of the message, and go to sitting 12.*
4. When it ends, AIM starts by itself. Look for: a window titled **AIM** with no menu bar; the page **Starting AIM…** with the line "The first start takes a little longer: AIM is preparing its database."; after at most three minutes the app's page, **already signed in** (no sign-in page; no user name and no Sign out in the top bar); a tray icon (notification area, maybe behind `^`). **Windows must not ask a firewall question at this first start** (v1.19.5 checks its ports without listening on any address but loopback). A "Windows Security Alert" naming AIM here is **a result to report**: note its exact text and the program path it names, and press **Cancel** (that makes a block rule for that program; AIM should still work, since its window talks to `127.0.0.1` only; say if it does not; remove the rule in Windows Defender Firewall, Advanced settings, Inbound Rules, before sitting 8).
5. Look at what the installer made: the app in `%LOCALAPPDATA%\Programs\AIM` (`AIM.exe` is there); a Start menu entry **AIM**; no desktop shortcut; Windows' Settings, Apps, Installed apps lists **AIM** with the publisher **Thomas Southcott**. The data is in `%LOCALAPPDATA%\AIM` (`config\`, `logs\aim.log`, `window\`, `desktop.json` after the first setting is saved); the default import folder is `Pictures\AIM` in your user folder, **or `C:\Users\<you>\AIM` when your Pictures folder is inside OneDrive**: then Settings, Destinations, a Folder destination's **Root** field shows under it "Your Pictures folder is inside OneDrive, so the default import folder is the AIM folder in your user folder instead: OneDrive would upload your raw photos and video and replace them with online-only placeholders. You can still choose a OneDrive folder yourself." (If your Pictures folder is not in OneDrive, note that; this is the check that has never been seen on a real PC.)
6. Look at the window: the taskbar button and the window say AIM with AIM's icon; in a text field Ctrl+C, V, X and A work; F5, Ctrl+R and Ctrl+Shift+I do nothing (no reload, no developer tools); there is no menu bar.
7. Settings has a **Choose…** button beside every folder field (for example a Folder destination's Root). Press it: Windows' own folder dialog opens at the field's folder; pick a folder with a space in its name: the field shows it; press **Choose…** again and Cancel: the field is unchanged. Do it once with a folder on a network share (`\\nas\share\folder` typed into the field, then an import into it) if you have one.
8. **A browser on this PC.** (Skip this step until after sitting 8's first step if you want to see the grey switch there.) In Edge or Chrome open `http://127.0.0.1:8000/setup`: it must not let you create an account (it says "Set a password in the AIM app: Settings, Account"). In the app: Settings, **Account and storage**, **Browser sign-in**: a user name, a password of 8 or more characters, a confirmation, **Create browser sign-in**. The section now says "Browser sign-in is set up for <name>. This window needs no password." Open `http://127.0.0.1:8000` in the browser and sign in with it.
9. Look in `aim.log`: the start shows no error. While you did this no console window flashed on the screen at any start (watch the screen at the next start in sitting 4).

#### Sitting 2. The tray and the window

1. Close the window with its **X**. The window goes; **AIM is still running** (Task Manager shows `AIM.exe` and three `node.exe`: four while Other devices is on, the fourth is the door); a notification titled **AIM is still running** says "AIM stays in the tray so imports keep going. To stop it, choose Quit AIM from the tray icon's menu." (Installed app: a Windows notification with AIM's name and icon. If Focus assist hides it, say so.) Open the window from the tray and close it again: **no second notification**.
2. Left-click the tray icon: the window comes to the front. Close it again. Right-click the icon: the menu reads, in this order, **Open AIM**; a grey line `Idle`; a line; **Start when I sign in**; **Open when a card is plugged in** (checked); **Other devices…**; **Open the log folder**; a line; **Quit AIM**. Look at the icon at your screen's scaling (100 %, 150 %), and on a light and on a dark taskbar: is it clear and AIM's?
3. Choose **Open AIM** from the menu with the window hidden, and with the window minimised: it comes to the front each time (Windows may only flash the taskbar button; say which). Start AIM from the Start menu while it runs (the window hidden, then minimised): the first window is shown/restored and no second AIM starts (Task Manager: still one `AIM.exe` and the same `node.exe`).
4. **Open the log folder** opens Explorer at `%LOCALAPPDATA%\AIM\logs`.
5. Click **Open when a card is plugged in**: the check mark goes off; open `%LOCALAPPDATA%\AIM\desktop.json`: `"openOnCard": false`. Click it again: back on, `true`. (The mark must always show what the file says.)
6. **A file that cannot be written.** Quit AIM, make `desktop.json` read-only, start AIM from a cmd.exe console as in "Two places to read" and click the mark: it stays as it was and the app's output names the failure. Undo the read-only mark.
7. **Other devices…** opens the window at Settings and scrolls to the section **Other devices**, also with the window hidden.
8. **The menu while something changes.** Open the tray menu (right-click) and, while it is open, start an import: does the status line change in the open menu, or only the next time you open it? Say which.
9. **Quit AIM** with nothing running: the window shows **Stopping AIM…** ("AIM is finishing what it is doing. An import that is running is ended in order, which can take up to half a minute. This window closes by itself.") and then goes; **the tray icon is gone at once** (not a dead icon until you hover it); Task Manager shows no `AIM.exe`, no `node.exe` of AIM and no `aim-helper.exe`. Start AIM again: it starts with no "already running" page.
10. **A close during the start.** Start AIM and close the window with its **X** while it still shows **Starting AIM…**: the window hides, AIM goes on starting, the tray's status line reads `Starting…` and then `Idle`; open the window from the tray and it is the app's page, signed in.
11. **The web ends.** With AIM running, in Task Manager's Details tab (add the Command line column) end the `node.exe` whose command line holds `web-entry.mjs`: the window shows the heading **AIM has stopped** with the sentence "AIM's web part stopped, so AIM is being ended in order. Close this window or quit AIM from the tray, then start it again. ..." and the log's last lines; the tray's status line reads `Stopping…` and then `AIM has stopped`; the app does not quit by itself. *Optional:* only **after** the page shows (the web has ended: started earlier the listener could be named as the program on the port), in PowerShell `$l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 8000); $l.Start(); Start-Sleep 20; $l.Pending(); $l.Stop()` must print `False`: nothing connected to port 8000 (if your port is not 8000, use it). (Make sure `$l.Stop()` has run before you start AIM again.) Then close the window with its **X** on this failed page: the app quits once nothing of AIM runs. Start AIM from the Start menu.

#### Sitting 3. Quit during an import

1. Start a long import (a card, or a drop folder holding a few GB, so that it runs for at least a minute). The tray's status line reads `Importing N of M`.
2. With the window hidden choose **Quit AIM**: the window comes to the front with the question **An import is running**: "Quitting ends the import after the file AIM is copying now, which can take up to half a minute, and the import is recorded as failed (interrupted). The files already copied stay copied. The next time AIM starts, a card or camera that is still plugged in imports again if automatic import is on, and skips the files already imported; otherwise start the import yourself." with **Quit AIM** and **Cancel**.
3. Press **Escape**: it must act as Cancel: nothing changes, the import goes on, and the window is hidden again if it was hidden before. Choose Quit AIM again and press **Cancel**: the same.
4. Choose Quit AIM, and while the question is open try to close the window with its **X** (the question is modal to the window, so the **X** may not respond; say if it does not): say what happens (the question stays, the window hides, or it counts as Cancel) and that the import is not ended by it.
5. Choose Quit AIM and **Quit AIM**: the window shows Stopping AIM…, the import's current file is finished (up to half a minute), then everything goes. Start AIM: the job reads **failed (interrupted)**, the files already copied are at the destination, and with the card still in and automatic import on the rest imports (and the files already done are skipped). Count the files at the destination against the card: none twice.

#### Sitting 4. A killed AIM, and a start right after

1. With an import running (an encode, if a video transform is on: a clip as the card's file), in Task Manager choose **End task** for `AIM.exe` (Details tab: end `AIM.exe` itself). Start AIM from the console as in "Two places to read" **at once**.
2. The window shows **Starting AIM…** with "Another run of AIM is still using this settings folder, most likely the previous run, still stopping. AIM waits up to a minute and starts by itself when the folder is free." and then loads the app by itself, signed in, within a minute. The app's output has `aim: another run of AIM still uses the config folder (most likely the previous run, still stopping): waiting for the folder to be free` and then `aim: the config folder is free (waited N ms); starting`. **No console window flashes at any start** (apart from the one you started AIM from). If it ends on "AIM is already running on this config folder…" after a minute, note it and `aim.lock`'s content; if it ends on "AIM stopped unexpectedly (exit code 3)", report it (the race of the smoke's one red run, which the shell's wait for its own worker's lock is meant to close). Nobody has seen any of this by hand: the smoke saw the start wait 0.77 to 0.80 s.
3. `aim.log`: the old run shows `start: stop: stdin closed: the parent is gone`, the stop's steps and `start: stopped, exit 0`; the import's job is `failed (interrupted)`; no `.part` file is left in the destination. In Task Manager, once the old run has stopped, no `node.exe`, `ffmpeg.exe` or `aim-helper.exe` of the old run is left.
4. Do the same with nothing running (end `AIM.exe`, start at once): the same sentence may show for a second or two, or not at all.
5. **A stranger on the port.** With AIM quit, open a PowerShell window and run `$l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 8000); $l.Start()` (leave it open). Start AIM: it must **not** end that program; AIM starts on the next free pair, 8002 and 8003, and remembers it (`desktop.json` now says so; the browser address is `http://127.0.0.1:8002`); PowerShell is still running afterwards. Run `$l.Stop()` and start AIM again: it stays on 8002 (to go back, quit AIM and edit `desktop.json` to 8000 and 8001). The page "AIM could not start: Another program is using port N, which AIM needs (the program "name.exe", process P). Close that program and start AIM again; if it is still running then, AIM moves to the next free ports." appears only when a program takes the port between AIM's check and its web's start (the smoke makes that case): it is not expected here. (A leftover AIM of your own that holds the port is ended by AIM itself; the smoke makes that case too and the owner does not need to.)

#### Sitting 5. Start when I sign in

1. In the tray menu check **Start when I sign in**. The mark stays. `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run` lists **one value** (named by AIM's application id) whose data is the quoted path of your `AIM.exe` followed by ` --hidden`. Task Manager, Startup apps, lists an entry (note its name and its status Enabled); Windows' Settings, Apps, Startup lists it too. The app's output has no line "the system did not keep the start entry" and the mark does not jump back.
2. Sign out and sign in again. AIM starts **with no window and no console flash**; the tray icon is there; no hint is shown. Click the icon: the window opens, already signed in. (If your user name has a space or an accent, this is also the check that the entry's path is quoted right.)
3. In Task Manager, Startup apps, **Disable** the AIM entry. Quit AIM and start it from the Start menu: the tray's mark is **off** (AIM read Windows' choice and did not turn it back on). Check the mark in AIM: Task Manager shows the entry **Enabled** again.
4. Optional, to settle which reading Windows gives: with the mark on, note the value's name N from step 1's output; quit AIM; (in cmd.exe; type `cmd` first in PowerShell) `reg add HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v N /d "\"C:\Elsewhere\AIM.exe\" --hidden" /f`; start AIM. Report what the mark shows and what `reg query` now says: either AIM replaced the entry (mark on, your path back) or it left it (mark off, `C:\Elsewhere` still there); both are correct, the report only says which.
5. **A quick sign-out and sign-in.** With an import running, sign out and sign in again at once. Windows holds the sign-out back until AIM has stopped (up to half a minute), so no stopping run is left at the next sign-in (the sentence for a start that meets one is sitting 4's): AIM starts once, hidden, with the tray icon, with no error and no second AIM, and the job reads `failed (interrupted)`.

#### Sitting 6. Notifications and the unread icon

1. Make the window hidden (close it). Run a small import (a few files from a card or the drop folder). When it ends, a Windows notification appears with AIM's name and icon and a text like `SONY-1 imported` / `340 files (6.4 GB) in 4 min 12 s.`; the tray icon shows AIM's **dot picture** (unread). Look at that icon at 100 % and 150 % scaling, on a light and a dark taskbar: does it still read as "unread"?
2. Click the notification: the window comes to the front **at that job's page**. Open the Notifications page: the icon goes back to the plain picture.
3. With the window **in front and focused**, run another import: **no** Windows notification is shown (AIM's own pop-up is on the page). Minimise the window: the next one is shown. Put another program's window in front of AIM's (AIM visible but behind): the next one is shown.
4. Give a card the nickname `<b>x</b> & y` (Cards, the card's name) and import it with the window hidden: the notification shows the text **literally** (no bold, no `&amp;`).
5. **The limit.** With the window hidden, make more than five notices within a minute (six small imports in a row): at most five Windows notifications are shown, and a notice is never shown twice; all six are in the Notifications list.
6. **After hours and after a sleep.** With the window hidden, put the PC to sleep for a while (some minutes; once for an hour if you can), wake it and run an import: the notification still arrives and the tray's status line shows `Importing N of M` while it runs. With the window hidden for an hour while nothing happens, Task Manager shows AIM's processes using almost no CPU (a hidden window keeps painting; say what you see).
7. **An orphaned notification.** Leave a notification in the Action Center, quit AIM from the tray, start AIM, then click the old notification: nothing harmful happens (it may start AIM or do nothing; say which).
8. The unzipped copy's balloon is checked in sitting 11.

#### Sitting 7. Open when a card is plugged in

1. With the tray's **Open when a card is plugged in** checked and the window hidden, plug in a **card** (in a reader) or a camera that AIM takes: the window comes to the front **on the page it was on** (not the Cards page), or the taskbar button flashes (say which). Close the window again, then pull the card and plug it in again within five seconds: the window does not open a second time.
2. Uncheck the mark and plug a card in: nothing opens. Check it again.
3. A **USB stick with no DCIM** (not a camera card): nothing opens. A card you have told AIM to **ignore**: nothing opens.
4. **A card already in when AIM starts.** Quit AIM, leave the card in, start AIM **hidden** (`"%LOCALAPPDATA%\Programs\AIM\AIM.exe" --hidden`, or the sign-in start of sitting 5): the window does not open (the card is listed in Cards: open the window from the tray to see it).
5. **The limit: an event stream that was down.** With AIM running and the window hidden, put the PC to sleep, plug a card in during the sleep or just after waking, and wake the PC: the window does **not** open for that card, which is listed in Cards (it was taken as already there). Say what you saw.
6. **A busy camera does not open the window.** With a camera that a second program holds (Windows Photos' import, sitting 14 step 6) the window does **not** open; Cards shows the row "Camera busy or locked". Release the camera: when it goes to waiting or importing, the window opens.
7. **An ejected card still in the reader.** With the mark on, press **Unmount** on a card (in the window, or in a browser on this PC) and do **not** pull it; close the window at once and watch: say whether the window opens afterwards (it should not; if a poll lists the card again it may open as a false plug-in).

#### Sitting 8. Other devices, from a phone

1. Settings, **Other devices**: with no browser sign-in yet the switch is grey and says "Other devices sign in with a name and password. Create the browser sign-in first." with a link **Go to Account and storage** (this is why sitting 1 step 8 may wait). With the sign-in made the switch is available.
2. **Windows must not have asked a firewall question so far** (sitting 1): that question belongs to the next step.
3. Turn on **Let other devices open AIM**: the window shows the question **Let other devices open AIM?** with "Anyone on your network can then reach AIM's sign-in page at this computer's address. They need the browser sign-in's name and password. The connection is not encrypted: use it only on a network you trust.", **Allow** and **Keep off**. Press **Escape**: it acts as Keep off; turn it on again at once: "You chose to keep other devices off a moment ago. Try again in 1 minute." Wait the minute, turn it on, press **Allow**. With the window **hidden**, choose **Other devices…** in the tray: the window comes forward at the section, and turning the switch on asks in front. Do the same with the window **minimised**, and with it on **another virtual desktop** (Win+Tab): the question must show where you can see it; say where it showed. **Turn the switch off before each of these trials** (after Allow it is on, and the question is asked only when it is off).
4. Windows may now ask to allow **Node.js JavaScript Runtime** through its firewall. Allow it **for private networks** (an administrator password). Note the exact text of the prompt and which program path it shows (it should be `%LOCALAPPDATA%\Programs\AIM\resources\aim\node\node.exe`), or that it did not ask.
5. Settings lists addresses (`http://192.168.x.x:8000`, each with the name of the connection, "Wi-Fi" or "Ethernet"), "Type one of these addresses in a browser on the other device, then sign in with the browser sign-in's name and password.", and, if every address is open, "This computer's name works as well: http://<name>:8000". Note whether the name line is there (a PC name with an underscore never gets one).
6. On a phone on the same Wi-Fi open each address: the sign-in page; sign in with the browser sign-in's name and password; the Dashboard loads; start an import on the PC and watch the phone's page update live (the event stream); upload a photo from the phone, and one of a few hundred MB (a video). Try the computer's name address too.
7. Open `http://<address>:8000/api/desktop/proof?nonce=0123456789abcdef0123456789abcdef` on the phone: it must answer `404` `{"error":"Not found"}`.
8. Plain http: the phone's browser may say the connection is not secure; some page features (copy to clipboard, "Keep folder") are unavailable there. Note what you see.
9. Turn Wi-Fi off and on on the PC: the list follows within about ten seconds (the door re-reads the addresses every 5 seconds and the page asks every 3) and the phone reaches the new address again.
10. Turn the switch **off**: no question; the phone is refused at once; the window stays signed in and nothing restarted. Turn it on again, **quit AIM from the tray and start it again**: Settings shows the addresses again without any question (AIM remembered it); the phone reaches it.
11. With the switch on, **Quit AIM** from the tray: the phone is refused once AIM has stopped, and `netstat -ano | findstr :8000` shows nothing listening. Start AIM again and end `AIM.exe` in Task Manager: once the old run has finished stopping (sitting 4) nothing listens on the door's addresses any more and the phone is refused.
12. With the switch on, end the web's `node.exe` (sitting 2 step 11): the page "AIM has stopped" shows; nothing answers on the old port afterwards, and the phone is refused.
13. With the switch on, quit AIM, make `desktop.json` read-only, start AIM and turn the switch **off**: the phone is refused at once and the page says "Other devices are off now, but AIM could not save that: it will open to them again at its next start. Turn it off again then." Undo the read-only mark, change any setting (a tray mark): the sentence goes and the file says `false`.
14. **Last, because it blocks the phone for a quarter of an hour:** on the phone enter a wrong password five times: the phone is refused for 15 minutes with the sign-in's limit message, and **the PC's window keeps working**. (The limit is kept in memory: a restart of AIM, as in step 10, clears it.)

#### Sitting 9. An install over a running AIM, and over a stuck one

1. With AIM running (and an import running if you can), run a **newer** installer over it (or the same one again). It quits AIM in order (the import ends `failed (interrupted)` within half a minute), replaces the files and starts AIM; the settings, destinations, history and the start entry are all still there; the **Start when I sign in** mark is as you left it.
2. With AIM **quit**, put the text `x` into `%LOCALAPPDATA%\AIM\config\aim.lock` (a damaged lock) and run the installer: after up to 90 seconds it says **AIM cannot be closed. Please close it manually and click Retry to continue.** with **Retry** and **Cancel**. Delete the file and press **Retry**: it goes on. (The same message appears when Windows PowerShell or WMI cannot list processes.) Run the installer with `/S` and the damaged lock: it ends with exit code 1 (`echo %errorlevel%`) and leaves the old version. Remove the damaged file afterwards.
3. With AIM running and its window open, run the installer. Look at three things: the installer asks **one** question at most (no second dialog from the old version's uninstaller while AIM is already stopped), no AIM process vanishes in Task Manager before the orderly stop is over (nothing is ended by force), and AIM's log shows the orderly stop (`start: stop:` steps, `start: stopped, exit 0`).

#### Sitting 10. Uninstall

1. Windows' Settings, Apps, Installed apps, **AIM**, Uninstall, with AIM running: it asks AIM to quit in order, removes the app and the Start menu entry, **leaves `%LOCALAPPDATA%\AIM`**. With **Start when I sign in** on before: `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run` has **no** AIM value any more, and Task Manager, Startup apps, has no AIM entry. `%APPDATA%\Microsoft\Windows\Start Menu\Programs\AIM.lnk` is gone.
2. **Leave it uninstalled** and go on to sitting 11: the zip's balloon needs the installer's Start menu shortcut to be absent. The reinstall, and the check that the settings, destinations and history are back, are sitting 11 step 5.

#### Sitting 11. The zip

Do this after sitting 10 with the installed app **uninstalled**: the zip's notification-or-balloon choice depends on the installer's Start menu shortcut (`AIM.lnk`), which exists only while it is installed.

1. Download `AIM-<version>-win-x64.zip`, check `Get-FileHash` against `SHA256SUMS`, **unzip it in Explorer** (Extract All) as a standard user into a folder you can write (not Program Files; one with a space and an accented letter in its name is the better test).
2. Run `AIM.exe` in it: the same Windows warning (More info, Run anyway); the window opens signed in. There is **no** Start menu entry and **no** installed-apps entry. Check the file's properties (right-click, Details): product name AIM, company Thomas Southcott, copyright "Copyright © 2026 Thomas Southcott"; look at the icon at several sizes (details view, large icons).
3. **The balloon.** Quit AIM, set `"trayHintShown": false` in `%LOCALAPPDATA%\AIM\desktop.json` (the hint is once per data folder, and sittings 1 to 2 showed it), start the zip's AIM and close the window: the hint arrives as the **tray icon's balloon** (not a notification), once. Click the balloon: nothing harmful. Then run a small import with the window hidden: the notice is a balloon too, and clicking it brings the window forward at that notice's page.
4. **A long title.** Give a card a nickname of 80 characters, the longest AIM accepts (Cards), import it with the window hidden: the notice's title is the nickname and ` imported` (89 characters) and the balloon's title is cut by Windows at about 63 characters (and its text at about 255); the Notifications list shows the whole title. Say what you see.
5. **Installed and zip together.** Quit the zip's AIM and run the installer again: the settings, destinations and history are back. With the installed AIM running start the zip's `AIM.exe`: the installed window is shown and no second AIM starts (one `AIM.exe`, the same `node.exe`). Quit, then start the zip's AIM and run `AIM.exe` of the install: the same the other way round.
6. Quit AIM and delete the zip's folder: nothing else of the zip is left; the data folder stays. When you are done with the sittings, delete `%LOCALAPPDATA%\AIM` yourself to remove everything.

#### Sitting 12. Smart App Control, if a PC with it on is at hand (D120)

1. On a Windows 11 PC where Smart App Control is on (Windows Security, App & browser control, Smart App Control settings), run the installer and, separately, an unzipped `AIM.exe`. Expected (D120): both are **blocked** with no way past the message. Note the exact text and whether any button exists.

#### Sitting 13. Cards and readers (the installed app)

For every step the card is plugged in with the app installed and running, and the result is read in **Cards** and the job page. Windows' own messages are the app's: after **Unmount** a row reads **Ejected — safe to remove**; with a file of the card open in another program, **Windows could not eject this card: another program is using it**; if Windows refuses for rights, **Windows did not let AIM eject this card. Eject it in Windows before removing it.**

1. **A card on FAT, on exFAT and on NTFS** (three cards, or one reformatted): plug it in: a card named by its label appears; import it (files and sizes right); with a file of the card open in a program press **Unmount**: it must fail with the "another program is using it" message; close the program, press **Unmount**: "Ejected — safe to remove" and the reader's slot shows no media (or the stick disappears). Put a different card in the same slot: it is a **different card** (a new row). Report the three file systems separately.
2. **A multi-slot reader** with two cards: both listed; Unmount one: the other stays listed. An **empty slot** shows nothing (no row, no alert); a card put in is noticed; nothing again after Unmount.
3. **A USB disk with two partitions**, a file open on the second: Unmount of the first leaves the second alone; Unmount of the second is refused while the file is open. The **internal disks and the system drive** are never offered as cards.
4. **A laptop's internal SD reader** (it may be a fixed disk on a vendor bus): say whether AIM offers the card, and what Windows calls the disk.
5. **A card first imported on Linux, then read here.** Import a FAT or exFAT card on the Linux AIM, plug it into the app: the job log says `N files recognised by content after a clock or time-zone change` (`1 file recognised ...`) and copies nothing; plug it into the Linux AIM again: it imports nothing.
6. **A real phone HEIC.** Take one original `.heic` straight from your phone (check it ends in `.heic`; an iPhone cable transfer may hand Windows a JPEG; a photo with people, sky and leaves shows colour errors best). If you have a Canon or Sony body that writes `.HIF` with 10-bit on, take one of those as well. Settings, Transforms: add **HEIC/HEIF to JPEG** (quality 90, Applies to Photos, Keep the original on) and a Folder destination with the layout `{YYYY}/{date}/{variant|default:originals}/{filename}`. In the app's window: Dashboard, **Upload photos…**, choose the file, Start upload. Open the JPEG next to the original at 100 %: the same capture date and camera on the job page row ("See details…"), upright, the same colours. A 10-bit file with a wrong tone is a finding too. Send the original, the JPEG and the job's log lines.

#### Sitting 14. A USB camera

A camera with a card, its cable, set to PTP or MTP. The helper is `resources\aim\helper\aim-helper.exe` inside the install.

1. Plug it in: within a few poll seconds a card named like the camera ("Canon EOS R5") appears with the id `ptp-<serial>`; Settings, Tools shows `aim-helper` "Found at ...\resources\aim\helper\aim-helper.exe". The worker's log line for a camera that shows no file reads `wpd: <model> shows N storages and no file on them: nothing to import from it` (send it). On a card of about 10,000 files note how long it reads "scanning".
2. **Import.** Photos and clips land with the right sizes and hashes; a clip with no date of its own is filed by the camera's clock, and with the PC's time zone changed the same folders result (change it and import again); the copy's "Date modified" reads the camera's wall clock, not shifted by the PC's offset.
3. **A clip of 4 GiB or more** arrives whole (size and hash against the card).
4. **Cancel** in the middle of a large file: it ends "Cancelled" within seconds with no `.part` left in `%LOCALAPPDATA%\AIM\config\work\<job>`, and importing again at once does not say "Camera busy or locked".
5. **Pull the cable** in the middle of a copy: the files done stay done, the file in flight and the rest fail with "The camera was disconnected", no `.part` is left, after re-plugging only the rest is copied.
6. **Another program holds it.** Open Windows Photos' import on the camera: the card reads "Camera busy or locked" and nothing on the camera changes; the window does **not** open for it (sitting 7 step 6); close Photos and the camera reads again.
7. **Slow and silent.** A slow card or a several-GB clip over USB 2 completes however long it takes; switch the camera off in the middle of a copy without unplugging: about two minutes later the files not done fail with "The camera did not answer in time", and the next import works.
8. **The helper restarts.** In Task Manager end the **second** `aim-helper.exe` (the later of the worker's two children, never the first): the camera stays listed, **one** notification "The Windows helper stopped and was restarted." arrives, an import in flight fails with "The Windows helper stopped (…)" and Retry works; ended twice within a minute it stays down: "The Windows helper is not running, so AIM cannot read USB cameras right now".
9. **Nothing was written to the camera.** Re-list the card or compare the file count, names and dates with a copy you took first: no new file, no changed date.
10. **Two ways at once.** A camera whose card is also in a reader, or the camera over USB and over the network, shows one card per id, the other held with "Another connected card has the same ID". A reader or a stick (mass storage) is never also listed as a camera.
11. **The worker is ended.** End the worker (`node.exe` whose command line holds `worker`, not the supervisor) during a copy: the helper removes the `.part` within about 5 seconds; start AIM again and the job reads `failed (interrupted)`, Retry copies it.
12. **Changes on the camera.** Delete a file on the camera between AIM's listing and its copy: that file is an error whose message says the device is still connected, the others copy; a protected image copies like any other.
13. **A camera first imported on Linux, then here.** Import a camera over USB on the Linux AIM (`gphoto2`), then over USB here (or over the network): the card, nickname and rules are the same; the job reads every file again once (the history keys differ), and a destination that already holds an identical file skips it ("An identical file was already at every destination"). Report what the job rows show.

#### Sitting 15. A phone over USB

1. Android in file-transfer mode (or an iPhone): unlocked it appears as a card and its `DCIM` is imported.
2. **Locked** it appears as "Camera busy or locked" and imports nothing; unlocked again it becomes a card on a following poll (a device Windows refused to open is tried again at most every 10 seconds; one that opens but shows no storage waits 30, 60, 120 and 300 seconds or a re-plug). Report which of "busy", "no files" or "nothing at all" a locked phone gives.
3. Lock the phone in the middle of a copy: report whether the copy ends busy or as a run of per-file errors.
4. A phone or camera with no `DCIM` (a Sony in MTP mode) is read whole: pictures import with "Only camera folders" on, and nothing outside the camera's folders (such as `Download`) comes with them when it has a `DCIM`; note how long a large phone's listing takes (one property read per object, minutes).

#### Sitting 16. A network camera, for each maker you own

Put the camera in its network transfer mode on the same LAN, with a fixed or reserved address, and add a **Network camera** source (Settings, Sources, Add source) with its address. Expect a card named like `Sony ZV-E10` with the id `ptp-<serial>`; "Camera busy or locked" if another app holds the camera; "Camera not reachable" when it is off or asleep.

1. Import a few files and a clip and compare sizes and hashes with the card read in a reader.
2. A clip of 4 GiB or more arrives whole (if the camera offers no size, the card lists it with size `4294967295` and the copy is checked only against what the camera announces).
3. Switch the camera off in the middle of a copy: the file is an error ("The camera closed the connection", or "did not answer in time" after 30 s), no `.part` or short file is left, and the card goes "not reachable".
4. Cancel in the middle of a large file: the file stops, no `.part` remains, the camera is usable again at once.
5. Restart AIM (Quit, start): the camera does not ask to pair again, and **Forget history** does not change that; after **Delete card** the next connection presents a new pairing number. Read the worker's log line `ptpip: <address> says its maker is "..." and its model "...", with vendor extension 0x... "..."` and send it.
6. Report what the camera does for each protocol fact the code assumes: an Init_Fail with reason 2 means busy (try a second app connected first); the Cancel packet is read on the event connection; GetObjectHandles with association 0 lists every object of every depth (or only the root, when AIM walks each folder and must still show the whole card; or the camera refuses: "The camera refused GetObjectHandles", never a short list: compare the file count with the card); OpenSession is accepted with transaction 0 and session id 1 after GetDeviceInfo; `SessionAlreadyOpen` means another initiator holds the camera; dates come as `YYYYMMDDThhmmss` and equal the camera's wall clock.
7. If a card lists folders without their files and reports them empty, compare the number of files in each folder with the card.
8. A Canon, or an older Nikon, is untried and may stay "Camera not reachable": send the log line `ptpip: network camera <address> is not reachable: <reason>` with the model. A Sony and a current Nikon Z are recorded as not supported over the network (one report says a Z50 dropped its own saved Wi-Fi setup when a plain client disconnected: do not try a body whose Wi-Fi setup you do not want to redo).

#### Sitting 17. Shut-down, two accounts and the rest

1. **A real shut-down with an import running** (long import, then Start, Power, **Shut down**; if Windows shows "this app is preventing shut-down", let it wait): switch on and sign in: AIM's log shows the orderly stop (`start: stop:` steps, `start: stopped, exit 0`), the job is `failed (interrupted)`, no tool was left running. Repeat with **Sign out**. Then start a shut-down and **cancel** it: AIM is closed afterwards (the price of holding it back; say what you saw).
2. **Fast Startup.** On a PC with Fast Startup on (the default) choose Shut down (not Restart), switch on and start AIM: it must start with no "AIM is already running". Before starting read `aim.lock` in the config folder: it should say `"proof": "pipe"`.
3. **A second launch of another privilege.** With AIM running unelevated, start `AIM.exe` from an elevated console (and the reverse): report what happens (the first window is shown, or an error, or a second AIM).
4. **A PC in a non-UTC zone.** Begin an encode (a video transform on a clip), **cancel** the job and look in Task Manager: no `ffmpeg` of AIM's is left.
5. **Two Windows accounts** (Fast User Switching): sign in to a second account, install or run the zip there, start AIM in both, and turn **Other devices** on in **both**. Each has its own AIM (`%LOCALAPPDATA%\AIM`), neither says "already running", the second uses ports 8002 and 8003 (`desktop.json`), a phone reaches both (`:8000` and `:8002`) and no Settings page warns "Another program is answering at ..." for the other's address.
6. **An rclone destination in both accounts.** In each account make `%LOCALAPPDATA%\AIM\config\rclone\rclone.conf` with the two lines `[local]` and `type = local`, add a destination of type rclone with remote `local` and a folder of your own as its path (Settings, Destinations, Add), and import a few files into it in both **at the same time**: both succeed; the second's worker log says `rclone rcd could not use 127.0.0.1:5572 (its port is held by another program); starting it on 127.0.0.1:<port>`. A card both are set to import is read by both.
7. **Other places.** A **download** through the window (a file from a page); drop a **file or a link** on the window: nothing navigates; copy text out of the window and paste it into another program; the addresses `file:///C:/Windows/win.ini`, `ms-settings:` and `javascript:` typed into a link field open nothing; a **system proxy** that proxies everything (a logging proxy) never sees a request to `127.0.0.1:<port>`; and a log longer than 20,000 characters on the failed page, if you can make one.

#### When an app check fails

These are the tools of the earlier list, kept only to diagnose a failed check above. The folder of the app's own tools is `%LOCALAPPDATA%\Programs\AIM\resources\aim\`.

- **A card reader or the eject misbehaves (sitting 13, steps 1 to 4).** Start a console and run the helper by hand: `set AIM_HELPER_TRACE=1` then `"%LOCALAPPDATA%\Programs\AIM\resources\aim\helper\aim-helper.exe"` (quit AIM first; the helper reads one JSON line at a time and the trace goes to the console). `{"id":1,"cmd":"volume.info","letter":"E"}` should say `removable` (or `fixed` on `usb`), `hasMedia` true, the card's file system and a serial of 8 digits (exFAT, FAT) or 16 (NTFS). With a file of the card open send `{"id":2,"cmd":"volume.eject","letter":"E"}`: after about 2 seconds `IN_USE`, with one open at access `0xC0000000`, repeated `LOCK_VOLUME` and a close, and no `DISMOUNT_VOLUME`, `MEDIA_REMOVAL` or `EJECT_MEDIA`; close the program and send it again: `{"ok":true}` with `LOCK_VOLUME`, `DISMOUNT_VOLUME`, `MEDIA_REMOVAL`, `EJECT_MEDIA`. The internal disks and the system drive must answer `REFUSED`. If an eject answers `ACCESS_DENIED` from a normal account, report it, try once from an elevated console to see that the sequence works, and try opening the volume with read access only (`GENERIC_READ`) to see whether the write access is needed at all.
- **A card is hidden with the log line** `volumes: the serial of E:\ does not match its stat; it is not offered as a card until the next change`: on a removable FAT, exFAT or NTFS card `volume.info`'s `serial` must end in the 8 hex digits of `fs.statSync('E:\\').dev.toString(16)` (upper case, padded to 8). That was measured only on fixed NTFS disks; if it fails, the question per poll has to move to the helper.
- **The helper is missing or old.** In a console `set AIM_HELPER_PATH=C:\nope\aim-helper.exe` and start `"%LOCALAPPDATA%\Programs\AIM\AIM.exe"`: one notification "The Windows helper is missing…", Settings, Tools says `aim-helper` is missing from this AIM build and what needs it, and nothing repeats on later polls. (`AIM_HELPER_TRACE=1` set the same way shows what reaches a camera: the lines for a camera are `wpd open … access=0x80000000`, `wpd enum`, `wpd values` and `wpd stream … STGM_READ` and nothing else.)
- **A start that will not go.** `aim.log` and the app's output (see "Two places to read") are the first look; the failed page's last 30 lines are the same log. [When it does not start](deploy.md#when-it-does-not-start) has every sentence.

**What was dropped from the earlier list, and why.** Closing the console window, Ctrl+C in a console, a start at logon through Task Scheduler and a console run's `HOSTNAME`/`netsh` check (the old 1, 2, 4 and 5): the app has no console, a tray and Quit, its own start at sign-in and its own switch for other devices, which sittings 2, 5 and 8 check; the native build-folder run still exists ([deploy.md](deploy.md#windows)) but is not what the owner tests before the merge (D102). The PC shut-down or kill during an import (old 3) is sittings 4 and 17. The records of the Windows container image (old 18 and 21) are gone with the image (design §6.11). Old 19's second half (a start from a console of another privilege) is sitting 17 step 3; old 14.12 is sitting 14 step 10; old 13's `.HIF` note is sitting 13 step 6; old 15's retry detail is sitting 15 step 2.

**What the list does not check, and why.** A `&` in the tray's status line (the status text comes from the import's counts and never holds one: left to the unit tests); a change of the tray's check marks made by the page (the page has no control that changes them: the tray is their only way); a body longer than the balloon's cap of about 255 characters (the in-app text is `<card name> imported` and a fixed line: only a title can be made long on purpose, which sitting 11 step 4 does; the body of a problem notice carries an error message, which can be long, and no step makes one); a link in the page opening your default browser (the smoke saw each kind of link ask for exactly one open, with a recorder in place of the browser; no link in AIM's own pages was found to click); the event stream of a reconnecting page cancelled by the shell after the web ends, and a service worker's request after it (both need tooling that sees the session's requests: left to the unit tests, the smoke does not reach them); the Linux checks (tray area, notification body markup, `aim.desktop`, sandbox): the Linux app is a later wave; a policy or a virus scanner that keeps the start entry from being written (the read-back refuses it and the switch goes back; it needs such a machine).

### Loop devices (`preflight:loop`)

The suite, `apps/worker/src/sources/block.loop.test.ts`, needs root, loop devices and `mount`, so it
runs only inside the throwaway privileged container that `scripts/preflight-loop.mjs` starts. The
script builds that container's image once (`aim-loop-test`), sends in the tree as the next commit
would hold it, and detaches every loop device the run attached, also after a failure or Ctrl+C. Its
JUnit report goes to `results/vitest-loop/`. Anywhere else, Windows, `preflight:linux` and Jenkins'
`test:ci` included, the suite reports itself skipped.

The suite also covers HFS+. It needs `mkfs.hfsplus` (Debian `hfsprogs`, from `non-free`, installed in the suite's own image
only) and the kernel's `hfsplus` driver; when either is missing the case is skipped with a warning that says which, and its
title reads `hfsplus (SKIPPED: <reason>)`. Each filesystem's image is hashed before AIM sees it and after the job unmounts it,
and the suite asserts the partition is read-only (`blockdev --getro` is 1). A dirty ext4 image (one whose journal needs
recovery) is refused as `Unsupported filesystem ext4` with its bytes unchanged. The suite also runs the source's own
`blockdev --setro` and `mount` on that image, and a control mount without setro that does change the image, which shows why
setro is there. Further cases run a bind mount that lsblk attributes to a disk (the worker's own disk is skipped, with one log
line) and a partition something else holds, read-only or read-write.

If your Docker daemon sets `"init": true` in `daemon.json`, `docker run` puts its own init in front of the loop suite and the
clean-up in `scripts/preflight-loop.mjs` no longer runs as PID 1 of its container; it then says so loudly, kills no stray process
and only detaches the loop devices it can. Turn `init` off for the host that runs the loop suite (or run that container with
`--init=false`).

`scripts/with-loop-lock.sh <command>` runs a command under the loop host lock; its exit codes are the command's own, 213 (the
lock stayed held for the wait), 214 (`flock` missing) and 215 (no command), and 216 (the lock file could not be opened).
`AIM_LOOP_LOCK_DIR` and `AIM_LOOP_LOCK_WAIT_S` (seconds, default 1200) exist for its tests. The command replaces the script
(exec), so a SIGTERM sent to the job reaches the command itself and its own clean-up runs. The lock is an exclusive `flock` on
`aim-loop.lock` (in `$JENKINS_HOME`, else `/tmp`, on the agent) that waits up to 20 minutes and then fails the step with exit 213;
the agent needs `flock` from util-linux (exit 214 says so). No Jenkins plugin is involved. The push job's "Run Loop Tests" stage runs
the suite through this script, and so does the nightly job's loop lane, so the two never bind loop devices at once.

The nightly stack's loop helper (`docker-compose.e2e.loop.yml`) has a 30 s `stop_grace_period`, so `down` gives its trap time to
detach the loop devices, and at start it detaches a loop device an earlier helper left bound to an image that has since been
deleted (`losetup` lists its backing file as `/loop/… (deleted)`); a loop whose image still exists is left alone (R941).

Mounting an exFAT or NTFS image needs the kernel's `exfat` and `ntfs3` drivers; check with
`grep -E 'exfat|ntfs3' /proc/filesystems`. Docker Desktop's kernel has neither, so on such a machine
leave those two out, loudly:

```sh
AIM_LOOP_SKIP=exfat,ntfs corepack pnpm preflight:loop
```

The run says before it starts and again at its end that it did not cover them, its result line reads
`preflight:loop PASSED WITHOUT exfat,ntfs (AIM_LOOP_SKIP)`, and the skipped tests are titled
`(SKIPPED: AIM_LOOP_SKIP)`. `AIM_LOOP_SKIP` is for a developer's machine only. The script
refuses it when `CI`, `JENKINS_URL` or `BUILD_ID` is set, and Jenkins clears it, because CI must
cover every filesystem. Only a host whose kernel has both drivers runs all three.

### The real-tool lane (`preflight:lane`)

The suites that need real binaries skip themselves where a binary is missing, which is right on a developer's machine and wrong on
CI, where a skip is a green build that proved nothing. Jenkins' "Run Real-Tool Tests" stage runs them in an image that
`scripts/lane-image.mjs` builds: `node:24-bookworm-slim`, the tools of `scripts/lane-tools.mjs` (rclone, restic, dnglab and the
Immich CLI at the releases the `Dockerfile` pins, the ASC MHL reference tool from `scripts/ascmhl-requirements.txt`, ffmpeg, libheif,
Hugin, enfuse and enblend), and the workspace's dependencies installed for the `node` user. The image is tagged
`aim-lane-test:<hash>`, the hash covering the lane Dockerfile, the `Dockerfile`'s version `ARG` lines (only those: an edit
elsewhere in it rebuilds nothing), the ASC MHL requirements, the lockfile, the workspace file and the four manifests. A bump of a pin or a dependency
builds a new image of about 0.75 GB (the first build downloads the tools and takes several minutes); anything else finds the
cached one. The newest three tags are kept, and an older one is removed only when it is also over a week old. To refresh the
Debian packages under a tag that has not changed, remove the image.

`scripts/preflight-lane.mjs` pipes `git archive` of the tree into `docker run --rm -i --user node`, which runs
`scripts/assert-lane-tools.mjs` and then `vitest run --project worker` over the suites in `LANE_SUITES`
(`scripts/lane-suites.mjs`, 20 files) with the JUnit reporter and `--hookTimeout=180000` (`LANE_HOOK_TIMEOUT_MS` in `scripts/lane-suites.mjs`: a hook there builds fixtures with real programs; see the native lane below). The container sends its JUnit report on stdout, between two marker
lines in base64, and the script writes it to `results/vitest-lane/test-results.xml`: no bind mount, so there is no host path to
get right on the Jenkins agent (a container on the host's Docker), and no stopped container for another build's `docker system
prune` to take. The run ends when the container's output is drained, and the container is removed on a signal. If `docker run`
itself fails, the script checks the image and tries once more.

Two checks make it a gate and not a skip (R534). Before any suite, `assert-lane-tools.mjs` asks each of 19 tools for its version
(the rclone, restic, dnglab, Immich CLI and ASC MHL answers must match the `Dockerfile` and requirements pins) and fails the run
naming every tool that is missing. After the suites, `node scripts/junit-skips.mjs --lane <report>` fails the run when a case
was skipped that is not on `LANE_ALLOWED_SKIPS` (the cases that need the owner's own camera files) or a suite of `LANE_SUITES`
ran no case, so a suite that skipped itself on its own probe is red too. The suites' own `skipIf` stays for developer machines.
A new worker test file that calls `commandExists(` must be added to `LANE_SUITES` (or to `NOT_LANE_SUITES` with a reason);
`scripts/lane-suites.test.mjs` fails otherwise, and fails an allowed skip that matches no case and a `ctx.skip(` or `it.skip(` in a
lane suite (a skip at run time writes no `<skipped/>`). The Immich CLI's version is the `Dockerfile`'s `ARG IMMICH_CLI_VERSION`,
which the image and the lane read alike. Its suite, `immich-cli.lane.test.ts`, runs the real `immich` CLI through the
`immich-cli` exporter against the fake Immich (`test/msw/immich.ts`) served on a loopback port by `test/msw/serve.ts`, and the fake
answers the requests the CLI makes before it uploads (ping, `api-keys/me`, media types, statistics, `.well-known`). That suite runs
on both machines: since the Immich CLI ships inside AIM (D74) the guard is `commandExists('immich')`, which the bundled copy answers everywhere, and the
exporter starts it with AIM's own Node on its entry file.

**The rclone cancel case waits for its copy.** The case "stops the copy in flight when cancelled after the first file, and the generator ends" in `exporters/rclone.test.ts` (real rclone) cancels at the first file's result and expects exactly one `stopJob`, for the big file's job. It used to cancel without knowing the big file's copy had been submitted; when the cancel came first there was nothing to stop and the case saw none (the gate on `77b9439`, once; it passed in the lanes before and in 12 runs after the change). It now holds the first file's job status until the big file's job id is back from rcd (seen through a wrapper on `copyFile`), so the copy is in flight when the cancel comes. The interleavings of a cancel with a copy's submission (before the claim, during the stat, after rclone accepted the job and before the exporter holds its id, with the consumer already gone, after the id is known) are pinned on a fake rcd in the same file ("a cancel that lands while the copy is being submitted"), where they cannot depend on the machine's timing.

### The native real-tool gate (`preflight:lane:native`)

The same 20 suites (`LANE_SUITES`) have a second gate that runs on the Windows development PC itself, against the programs that `corepack pnpm tools:fetch` put in the clone's `vendor\tools` folder, with no other step ([Tools on Windows](deploy.md#tools-on-windows)). Jenkins has a Windows agent, but since `v1.19.0` no stage of the release pipeline uses it (the Windows container image it built is gone, [below](#the-platform-image-arm64)), and it runs no suite, so this gate is local: it is part of `preflight` right after `preflight:native`, and on any
other system it prints ``preflight:lane:native: not Windows, nothing to do (the real-tool lane of the Linux image is `corepack pnpm preflight:lane`)`` and exits 0 (a `package.json` script cannot branch on the platform, so `preflight` stays one command line everywhere).
`scripts/preflight-lane-native.mjs` runs four steps (the first failure ends it, except that the skip check still runs after a failed vitest), after **step 0, what the programs need** (since Jenkins build 13): `corepack pnpm tools:pe-needs` (`scripts/pe-needs.mjs`) reads the import tables of the fetched programs and fails the stage, with the program and the DLLs named, when one needs a DLL that is neither beside it nor Windows' own. A PC that has Microsoft's Visual C++ runtime installed starts such a program and passes every probe below; a fresh Windows does not (Hugin's nine programs `exited 3221225781`, 0xC0000135, on the agent in build 13), so this step does not ask the PC. It also means that a Hugin fetched before the fetch kept the runtime files fails here on every PC until it is fetched again ([deploy.md](deploy.md#tools-on-windows)). A probe that does exit 0xC0000135 prints "exited 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135)".

1. **The tools.** It asks the probes of `scripts/lane-tools.mjs` the way `node scripts\assert-lane-tools.mjs --host` does: 17 on Windows, 18 on Linux, because `heif-enc`, which only the Linux lane's HEIC files need, is not asked off Linux (the HEIC transform needs no program on any system). Each program is looked up with the worker's own `resolveTool`
   (the tools folder, each folder inside it and its `bin`, then what ships with AIM, which is where `tools:fetch` put the programs and where the Immich CLI is, then `PATH`, with `PATHEXT`; a `.cmd` shim is never run, except npm's Immich shim, which is started the way the exporter starts it, with AIM's Node on the
   package's entry, and the shipped Immich CLI, which is started the same way), then run by the path it was found at, and its answer is held to the same pins and probes as the Linux lane (the `Dockerfile`'s rclone, restic, dnglab and Immich CLI releases, the ASC MHL pin;
   the others by their usage text). A program that does not answer within 30 seconds (`PROBE_TIMEOUT_MS`) is ended and counts as not ready: "did not answer in time and was ended (30 s)". The ones that answer print
   `ok <name>  <path>`. If any is missing or wrong, the stage prints **one** message: a header with every name, `preflight:lane:native: N of 17 tools are not ready (<every name>).`; the way out, `Fetch them with: corepack pnpm tools:fetch   (what it downloads: docs/deploy.md, "Tools on Windows"), then run this again:`; then for each program
   its problem and `see: docs/deploy.md:<line> (<group>)`, the line of that program's row in the table; and `No suite was run: the native gate never skips a missing tool, it fails.` A last line, `preflight:lane:native FAILED with exit 1`, ends it, and it exits 1.
   The check alone, with a line per program and the summary `assert-lane-tools: all 17 tools answer`, is `node scripts\assert-lane-tools.mjs --host`. A program that was never fetched reads `not found in the tools folder, the bundled tools or on PATH (run corepack pnpm tools:fetch)`. When the last fetch recorded that Hugin's installer did not unpack, a Hugin program that is not found prints `skipped  <name>: hugin did not unpack: <reason>` and is not run (one that is found, a Hugin of your own in the tools folder, is checked like any other).
   A checkout that fetched nothing finds the programs only through `AIM_BUNDLED_TOOLS_DIR`, set to another checkout's `vendor\tools\win32-x64` in the shell that starts the command.
2. **The old report is removed**, so a report left by an earlier run cannot pass for this one.
3. **The suites.** `vitest run --project worker` over `LANE_SUITES` with `--passWithNoTests=false`, the JUnit reporter and `--hookTimeout=180000`, with `AIM_REAL_TOOL_LANE=1` in its environment (the one run in which a lane suite keeps the fetched tools, as the paragraph on `AIM_BUNDLED_TOOLS_DIR` below says), into `results/vitest-lane-native/test-results.xml` (with `CI` set as on Jenkins too: the command line's `--outputFile.junit` wins over `vitest.config.ts`'s default since the fix of Jenkins build 16, and the unit stage's `results/vitest/test-results.xml` is no longer overwritten by this stage). The hook time is `LANE_HOOK_TIMEOUT_MS` (180 s, the suites' own test bound): vitest's default for a `beforeAll`, `beforeEach`, `afterAll` or `afterEach` is 10 s, a suite's `describe` option `timeout` bounds only its tests, and a hook here makes its fixtures with real programs on a machine on which a mostly sequential stage ran about 2.5 times slower on the agent than on the development PC (`preflight:native`: 7.1 minutes against 2.8), parallel work 8 to 10 times (build 16, `focus-stack.lane.test.ts`); the focus-stack, HDR and panorama suites also give their own `beforeAll` and `afterAll` an explicit bound in the file. It is started from the repository's path
   with an upper-case drive letter, because vitest names a project's files by the path it was started from.
4. **The skip check.** `node scripts/junit-skips.mjs --lane --allow=windows <report>` runs even when vitest failed (the line says both exit codes), and no report is a failure. It fails a case that was skipped
   and is on neither `LANE_ALLOWED_SKIPS` nor `WINDOWS_ALLOWED_SKIPS`, and a suite that ran no case, so a suite that skips itself on its own probe is red here as in the Linux lane. `--allow` without
   `--lane`, or a list that does not exist, is exit 2, like a missing or empty report. When step 1 skipped a Hugin program, the stage says so and adds `--allow=windows-no-hugin`, which lets the four suites in `HUGIN_SUITES` (the HDR merge, the focus stack, the panorama and the exit check, which also covers ffmpeg, dnglab and restic) skip whole, and nothing else:
   in that state the exit check gives no coverage of the others.

`WINDOWS_ALLOWED_SKIPS` (`scripts/lane-suites.mjs`) is for what cannot exist on Windows, never for what is red: a red case is fixed. Each entry names its suite, a pattern for one case's title and a reason, and
`scripts/lane-suites.test.mjs` fails an entry with no reason of its own (at least 20 characters, none copied from another entry), a suite that is not in `LANE_SUITES`, a title that is no longer in its suite's source
and a pattern that would match a whole suite. The entries are matched against `<file> <case name>` with the suite compared as the JUnit report spells it (relative to the project or to the repository). Today it holds three: the ASC MHL
writer's case whose root folder is named `My: Trip?` (Windows refuses a colon and a question mark in a name), the Restic suite's case that makes a file unreadable with mode 000 (a Windows file has no such mode; an
unreadable file does exist there, from a deny entry or an exclusive lock, but no Windows case stands in for it and nothing asserts restic's message for one), and the HEIC describe that needs `heif-enc` (the files `heif-enc` makes, among them the only 10-bit ones: `heif-enc` has no Windows build, and the built-in decoder's own cases run in the describe before it). A case that is skipped for a Windows reason that is not on the list fails the gate until it has a twin or an entry.

**Where the gate stands.** On the development PC, with the builds `tools:fetch` downloads (ffmpeg 9.0.2, rclone 1.75.2, restic 0.19.1, dnglab 0.8.0, Hugin 2025.0.1, ASC MHL 1.2 and the Immich CLI that ships with AIM), the gate ended green: the 20 suites ran 876 cases and skipped 41 on purpose, all of them cases on the two lists (one ASC MHL case, one Restic case and 39 of the HEIC suite's libheif-tool cases),
and the skip check printed `junit-skips: every lane suite ran (876 cases ran, 41 skipped on purpose)`. That run was made before D114 and its list of skips then held four entries (two HEIC describes that needed `heif-convert` as well as `heif-enc`); the counts have not been measured again. That is one PC, one build of each program and the version they print; it says nothing of another version, of a PC that has not fetched the tools, or of a Linux machine. The Linux lane runs the same suites against Debian's ffmpeg 5.1 and Hugin 2022, and since `v1.19.0` (D115) the timelapse and alignment arguments below are the same on both.

Three things the real tools showed, which the code or the tests now account for: restic reports a file's snapshot path, not the path it was given (`/C/Users/...` for `C:\Users\...`), so the exporter maps it back before it decides a file was saved ([operations.md](operations.md#restic-on-windows)); ffmpeg 9 tags a timelapse made from JPEG frames as full range and adds a frame at some rates, and Hugin 2025's focus-stack alignment needs a larger control-point error on a bracket that breathes, so the timelapse and every alignment take a few arguments on every system (the alignment's `-t 5` only as a second run: [deploy.md](deploy.md#tools-on-windows)); and ffmpeg 9's libx265 does not write the colour primaries and transfer a clip is told, so the HLG test clip says them to x265 itself.
The folder exporter's case-collision case runs on a destination that folds case (default NTFS) as well as on one that does not: on NTFS the older sidecar is untouched, the transform's sidecar is refused with its warning and the card's own `.XMP` is not listed as placed, nothing is left over.

Every suite and helper starts a program through `realToolFile(name)` (`test/helpers/real-tool.ts`, which is `resolveTool` and throws for a program that is missing, a `.cmd` shim or the Immich package), never by a bare name or a fixed Linux path, so a suite finds the program the way AIM does. A test that means "no fetched tool here" sets `AIM_BUNDLED_TOOLS_DIR` to nothing (`thumbs.test.ts` does, for its "without ffmpeg" cases), because a machine that ran `tools:fetch` has an ffmpeg that the resolver finds before `PATH`. Every other file of the worker project gets that setting from `apps/worker/test/hermetic-tools.ts` (the project's `setupFiles`), and so does a lane suite in every run but the lane: only `preflight:lane:native` sets `AIM_REAL_TOOL_LANE=1` (`LANE_RUN_ENV` in `scripts/lane-suites.mjs`), and only with it does a suite listed there keep the environment it was started with. So the unit run (`corepack pnpm test`, the gate's `test:ci`) starts no program from the fetched folder (`AIM_BUNDLED_TOOLS_DIR`, `vendor\tools`): the real-tool cases of the lane suites skip there on a PC that has only fetched tools, and run once, in the lane. A program in the tools folder or on `PATH` is still found and still started by a plain `corepack pnpm test` (this setting does not touch them), and the unit run of `preflight:linux` runs every lane case against its `PATH` tools by design; Jenkins' unit stage has no tools, so its lane suites skip as they do here. A contributor who ran `tools:fetch` and wants one lane suite against the real tools runs `$env:AIM_REAL_TOOL_LANE = '1'; corepack pnpm exec vitest run apps/worker/src/exporters/rclone.test.ts` (or the whole lane with `preflight:lane:native`). Starting rclone takes a fraction of a second on an idle PC and seconds on a busy one, and a start that waited for it went red on the load of the machine (the gates of `d1325da`, a unit test, and `5f3b0ff`, the sftp helper of a lane suite): in one run before the setting 15 files that are not lane suites started 186 real programs. Measured on the development PC (12 logical cores, 16 GB) in five unit runs with the lane suites inside: a new `rclone.exe` was silent for 10.9 to 13.4 s (three starts) in 2 of the 5 runs, the helper waits 15 s, and while one of Hugin's programs (each uses every core) was alive a test canary `rclone version` took about five times as long to start as when none was (median about 1.0 s against 0.2 to 0.4 s). That is a correlation inside the runs, beside eleven busy workers, restic and ffmpeg; this PC also pages in a full run, and Windows Defender's part was not examined, so the mechanism is not shown. With the lane suites in the lane alone the unit run starts no program from the fetched folder and takes about 120 s instead of 207 to 244; in two lane runs the slowest `rclone.exe` start was 1.1 and 1.9 s, which is two runs, not a bound. The probes take the platform (`probesFor(pins, platform)`): Hugin's Windows builds print their usage banner with `.exe` after the program's name, which the probe accepts on Windows only and still checks the program's name and description.

The product probes nothing: `tools.ts` and `tool-needs.ts`, which Settings and the Dashboard read, ask the file system and never start a program or read a banner, so a banner cannot make AIM call a working Hugin missing (a test pins that).

The Linux lane does not use any of this: the in-container script still runs `node scripts/assert-lane-tools.mjs || exit 1` with no `--host` and no `--allow`, and `scripts/preflight-linux.mjs`, `scripts/lane-run.mjs`,
`scripts/preflight-lane.mjs` and `scripts/lane-image.mjs` do not mention the native stage (`scripts/preflight-lane-native.test.mjs` pins both); the `Jenkinsfile` does not run it.

## What CI runs

Jenkins runs the `Jenkinsfile` on every push to every branch, in this order:

| Stage | What it runs | Local equivalent |
| --- | --- | --- |
| Checkout, Version | A clean workspace and the build's version number ([versioning.md](versioning.md)) | `bash scripts/ci-version.sh` |
| Install | `pnpm install --frozen-lockfile`, then `cypress install` | `corepack pnpm install` |
| Lint | `pnpm lint:report` | `corepack pnpm lint` |
| Typecheck | `pnpm typecheck` | `corepack pnpm -r --if-present typecheck` |
| Unit & Integration | `pnpm test:scripts`, then `pnpm test:ci` with the coverage gate | the same, with `corepack` |
| Real-tool | `node scripts/preflight-lane.mjs` in the cached lane image ([below](#the-real-tool-lane-preflightlane)); a missing tool or a skipped suite fails it | `corepack pnpm preflight:lane` |
| Loop | `sh scripts/with-loop-lock.sh node scripts/preflight-loop.mjs`, only when the Jenkins global `AIM_ALLOW_LOOP` is `1` | `corepack pnpm preflight:loop` |
| Build image | `docker build` of the image | part of `preflight:image` |
| Component | `pnpm --filter @aim/web cypress:component` | `corepack pnpm cypress:component` |
| E2E | The fixture cards, the e2e stack, `scripts/smoke.mjs`, then the Cypress suite on a fresh stack | `corepack pnpm preflight:image` |
| SonarQube analysis, quality gate | The scan, then a wait for the gate | `corepack pnpm sonar` |
| `Image: linux-arm64` (the platform lane) | Only on `main` or when asked (`BUILD_PLATFORMS`), in a top-level `parallel` right after Version beside the stages from Install to the quality gate (`failFast`): the Linux arm64 image on the `linux-arm64` agent (10 minutes to get it), started once and required to stop cleanly on `docker stop -t 90` ([below](#the-platform-image-arm64)); nothing is pushed there; a platform failure fails the build when the controller's stages end, a red controller stage stops the lane | none |
| `Windows app: *` (the Windows lane) | Only on `main` or when asked (`BUILD_PLATFORMS`), the third lane of the same top-level `parallel`, on the `windows-desktop` agent (10 minutes to get it, 354 for the work, one node block): checkout, install, `tools:fetch`, the version stamp, `preflight:app --fetch`, `build:desktop --fetch`, the collect of the installer and the zip, the version put back, `test:scripts`, `test:ci:lane`, `preflight:native`, `preflight:lane:native`, the hand-over (the stash, last), and a clean-up that always ends it ([below](#the-windows-app-lane)); it has run nine times (builds 4, 7, 9, 11, 13, 16, 18, 19 and 20); build 19 passed `preflight:lane:native` and reached `preflight:app` for the first time, where it failed at its first launch, build 20 failed at the same step, and none has reached `build:desktop` or the hand-over | `corepack pnpm preflight` on a Windows PC, then `corepack pnpm build:desktop` |
| Platform agents ready | Only on a build that made the platform image and will release, before the tag: on the agent (the same 10-minute bound on getting it) the engine must answer as `linux/arm64` and this build's image must still be there; the registry's answer to `GET /v2/` is printed as information only | none |
| `Windows app ready` | Only on a build that did platform work and will release, before the tag: the lane's installer and zip are unstashed on the controller and checked against the lane's record (the version in the names, exactly those two files, neither empty, each size and SHA-256) | none |
| Release | On a green `main`, or the current sprint's `sprint-<N>/<name>` (the gate runs with the platform image `off` when the build made none, and refuses a platform release whose arm64 image **or Windows app** was not delivered): the git tag, then the Linux x64 image pushed to the registry (`:<sha8>`, `:<version>`, and `:latest` only from `main`) | none |
| `Archive Windows app` | After the tag, on a build that did platform work: `SHA256SUMS` is written from the files that are there and `aim-desktop/*` is archived on the build page; the build is marked "Keep this build forever" | none |
| `Push platform images` | After the tag, and only when this build made it: the arm64 image pushed by the agent that holds it (a build that made it and did not release removes it at once) | none |
| `Release verdict` | After the push: what the release lacks (the app's archive, the arm64 push) said once as `RELEASE vN IS INCOMPLETE ...` with the repair, then the failure thrown | none |
| Cleanup | Local image tags, `docker system prune -f`, the workspace | none |

Each test stage publishes its JUnit report (`results/vitest/`, `results/vitest-lane/`, `results/vitest-loop/`,
`results/cypress-component/`, `results/cypress-e2e/`) before a failure stops the build, and the E2E
stage also keeps the stack logs and a listing of the exported files. The `Run …` stages differ from
their local equivalents only in where things run: the agent is a container on the host's Docker, so
the e2e stack joins the agent's network and is reached by its name there rather than by a published
port. The job's Jenkins globals (`AIM_ALLOW_LOOP`, `AIM_APP_IMAGE`, `AIM_REGISTRY`,
`AIM_SONAR_PROJECT_KEY`, `AIM_GIT_CREDENTIALS_ID`, `AIM_PLATFORM_IMAGES`, `AIM_AGENT_REGISTRY`) are described at the top of the `Jenkinsfile`. `AIM_PLATFORM_IMAGES=off` takes away **both** pieces of platform work, the arm64 image and the Windows app.

A loop stage that did not cover everything makes a build UNSTABLE, not green. That is the case when the global `AIM_ALLOW_LOOP`
is not `1`, and when the suite ran but skipped a case itself: `node scripts/junit-skips.mjs results/vitest-loop/test-results.xml`
lists them, and an HFS+ case without `mkfs.hfsplus` or the kernel's driver is one (its title reads `hfsplus (SKIPPED: <why>)`,
R771). The mark applies on a branch that releases (`scripts/ci-release.mjs --check` exits 0: `main` and the current sprint's
branch); on any other branch the log says the stage skipped and the build stays as it is. UNSTABLE holds the release back: the
Release stage pushes a tag and an image only for a build whose result is SUCCESS (R940), so a host that loses its loop driver
stops releases until the suite runs again instead of shipping a version whose card path went untested.

### The platform image (arm64)

Since `v1.18.5` (D100, replacing D86) only a build of `main`, or a build of another branch that ticked the build parameter `BUILD_PLATFORMS` (called `BUILD_PLATFORM_IMAGES` until `v1.19.0`), makes the platform image (and, since `v1.19.1`, the Windows app); a sprint branch's release is the linux/amd64 image only. Until `v1.18.6` the platform lane also built a Windows container image; `v1.19.0` removed it (design §6.11), together with its base check, its stage on the `windows-x64` agent and its `-win` tags, so the image's lane is one agent now (the Windows app has a lane of its own since `v1.19.1`: [The Windows app lane](#the-windows-app-lane)). A build that makes the image runs, right after Version, a top-level `parallel` (`failFast`) of the controller's stages, the platform lane and the Windows app's lane: the Linux arm64 image, built and started on the `linux-arm64` agent (10 minutes to get it, 120 for the work); the lane pushes nothing, the image is pushed after the quality gate, the tag and `Platform agents ready`. The agent has one executor, so a `main` build and an asked build wait for each other, and the second fails after 10 minutes (D95); a failed platform lane fails the build when the controller's stages end, before the tag, with a red stage `Platform images failed` ([deploy.md](deploy.md#what-the-release-does-before-it-tags) has the rule and how to ask; [the two images](deploy.md#the-two-images) has what the images are).

**Status.** The arm64 image was built, start-checked and pushed by Jenkins builds 8 (`v1.18.2`, 187.9 minutes with the Windows image in the lane), 10 (`v1.18.3`, 70.2), 11 (`v1.18.4`, 84.9) and 13 (`v1.18.5`, 43.0), each figure one measurement on one agent; it also passed its start check in builds 3 (with one warning: the password-hash check looked where the web does not look), 5 and 6. In the builds that timed it (8, 10, 11 and 13) its health answered after 4 s, with 15 programs and 0 problems (4 modules and 129 worker package versions, all in the lockfile, in builds 11 and 13); builds 3, 5 and 6 passed their start check too, and nothing here claims a health time for them. In build 11 the stop was only LOGGED and showed the arm64 container clean (exit 0, no line: the Linux supervisor never prints `start: stopped`); since `v1.18.5` the stop is a requirement and build 13 got it (`docker stop -t 90` took 0 s, exit 0). Before the tag a stage `Platform agents ready` (`ci-images.mjs ready arm64`, on the agent through the same 10-minute `onAgentSoon`) checks that the engine answers as `linux/arm64` and that this build's image is still there, so a missing agent or image fails the build before a version number is used; a push that fails is tried once more after 30 seconds (`pushWithRetry`), and a release whose tag exists but whose image was not pushed says `RELEASE vN IS INCOMPLETE ...` with the repair (run the build again on the same commit). Builds 12 and 13 (`v1.18.5`, commit `bef5a70`) ran the pipeline of that release: build 12, a plain branch build, took 27.1 minutes and made the Linux x64 image only; build 13, the same commit asked for the platform images (a rebuild of the release: the tag was already on HEAD), took 43.0 minutes. No run of any pushed image beyond its start check is recorded. **Since `v1.19.0`.** Jenkins build 1 of the sprint's branch (29.3 minutes, a plain build: every stage green, the SonarQube gate included) released `v1.19.0` as the linux/amd64 image only, and taught the job the renamed parameter. Build 2 (32.4 minutes) asked for the platform work (`BUILD_PLATFORMS` ticked) on the same commit, which found the tag on HEAD and treated it as a rebuild: the arm64 image was built and started on the Raspberry Pi agent (health answered 200 with version `1.19.0` after 4 s, 14 programs asked, 4 modules, 0 problems, 129 worker package versions, the HEIC decoder child decoded a picture to a JPEG in the container), `docker stop -t 90` took 0 s and the container exited with 0, and `:1.19.0-arm64` was pushed without a new number. That is the one-platform lane's first run; each figure is one measurement on one agent. **Not yet run:** a build of `main`, a failing platform lane and the 10-minute agent bound on a busy agent.

The image is started once, as a **start check**. It is not a test lane: no unit, integration, real-tool, Cypress or SonarQube run happens on an agent. The check is `scripts/ci-images.mjs check arm64`:

- It runs the image as one container (as shipped, the login on, nothing published) and polls `GET /api/health` inside it, through `docker exec`, until it answers 200 with the build's own version. The poll that fails says why (`HTTP 500`, `ECONNREFUSED`), and when health never answers, or the proof below fails, the check also loads the native modules inside the container and logs the chain of why one does not.
- It then asks the running worker for its tools, starts each program the worker lists, by the path it found, and judges the answer with the real-tool lane's own table (`scripts/lane-tools.mjs`, `scripts/assert-lane-tools.mjs`). A program the worker does not list (`enblend`, `heif-enc`) is not asked, the Immich CLI is not started, and a group of which the worker lists none fails. It loads `sharp` the way the worker does. Before that it **signs in**: `POST /api/auth/setup` creates the first user (a throwaway name and a random password made and kept inside the container, never printed), `POST /api/auth/login` signs in, and the later requests carry the session. That is the proof that the password hash works in the web (on the Linux image with its argon2 binding removed, the web answers HTTP 500), and the password-hash module is loaded the way the web loads it (the hashed folder in `.next/node_modules`, from `.next/server/chunks`) and is a hard check like `sharp`.
- **It proves the HEIC decoder (`v1.19.0`, D114).** The image has no libheif program any more, so nothing else would notice a decoder child missing from it. `scripts/heif-child-proof.mjs` makes one `node -e` command that writes the committed `test/fixtures/heic/scene-320.heic` (660 bytes, carried inside the command: no mount, because the Jenkins agent is a container on the host's Docker) to a temp folder inside the container and starts the worker's decoder child (`heif-wasm-child.mjs` beside the worker's `main.mjs`) as `heif-decode.ts` does: the same Node (`--no-warnings`), the same arguments (the same limits of 64 megapixels and 256 MiB), and judges the child's answer outside the container. It fails with one of: the child is not in the image (with the hint to look at `apps/worker/tsup.config.ts`), the child exited N (with its last line of stderr, or "was ended by SIGKILL"), exited 0 but wrote no file, wrote a file that does not start like a JPEG (with its first three bytes), or the check could not run in the container. The x64 image gets the same proof in `scripts/smoke.mjs` (`checkHeifChild`), which the e2e stage runs; the arm64 start check on the Raspberry Pi is the first place the decoder has run on arm64.
- A failure fails the build before the git tag, so no version number is used, and the failing program or module is named. The container is removed by name with its volumes, also after an aborted build (the next run on that agent sweeps a leftover). Its log is printed from both streams (a container's errors are on stderr), the first lines and the last, a repeated block once with a count.

What it proves, once it has run: the image builds on that platform, starts, answers its health check, the programs it ships start inside it, and its HEIC decoder decodes a picture. What it does not prove: that a job runs, that an import, a transform or an export produces the right files, that a card or a camera is seen, that the login page and later sign-ins work in a browser (one sign-in is proven, over HTTP), or that the Immich CLI or `enblend` start (the check does not start them). The in-container probe also loads `libheif-js` (its factory loads and its `.wasm` file is not empty) and finds the `@immich/cli` package as modules that must be there, and it asks the container for every `name@version` its worker holds and warns, never refuses, when the host's `pnpm-lock.yaml` does not list one (R1199; run only against folders made by tests so far). After a passed check the check stops the container with `docker stop -t 90` and REQUIRES a clean stop (`v1.18.5`): exit 0 (arm64: the exit code alone, the Linux supervisor prints no `start: stopped` line), and prints the container's last 40 lines sorted by docker's timestamps; `docker run` is quiet (R1230).

`scripts/ci-images.test.mjs` (the logic against a recorded Docker), `scripts/ci-images-probe.test.mjs` (the in-container script, run against a stand-in of the web server's rules, and the decoder check's three failures), `scripts/heif-child-proof.test.mjs` (the command made for the decoder check, run for real on the development machine against fake children and against the real one), `scripts/jenkinsfile.test.mjs` (the stage order, that nothing is tagged unless the image started, the timeouts, the cleanup by name, that the Linux x64 build and push are unchanged, and a lexical check that the Groovy closes: it is not a parser) and `scripts/windows-image-gone.test.mjs` (no tracked file outside `docs/`, the CHANGELOG and the original spec at the root names `Dockerfile.windows`, a `-win` image tag, `aim-ci-win` or `AIM_IN_CONTAINER`) run in `test:scripts`. They run no engine. What a real Jenkins run showed for this lane: builds 1 and 2 of the Sprint 19 branch ran the Groovy with the renamed parameter on the branch, the one-agent platform lane under `failFast`, the agent's checkout and the time of a lane that is only the arm64 image (32.4 minutes against 29.3 for the plain build; [Status](#the-platform-image-arm64), above). What no Jenkins run has shown: the Windows app's lane ([below](#the-windows-app-lane)), a `main` build, a failing platform lane and a busy agent.

### The Windows app lane

Since `v1.19.1` (design §6.11, D112) a build that does platform work (a build of `main`, or a branch build with `BUILD_PLATFORMS` ticked, and `AIM_PLATFORM_IMAGES` not `off`: the same decision as the arm64 image's, `platformsNow` in the `Jenkinsfile`) runs a third lane in the top-level `parallel`, beside the controller's stages and `Image: linux-arm64`. A plain branch build has none, and stays as fast as before. The lane is **one node block on the `windows-desktop` agent** (the-windows-agent, a Windows 11 virtual machine with a real logged-in desktop; one executor, 2 cores, 8 GB), asked for through `onAgentSoon` (D95: 10 minutes to get the agent, 354 for the work), so the workspace and what `tools:fetch` put in it serve every step. Each step is its own stage and a step that fails stops the lane (the stages after it never start); the steps' bounds add up to 339 minutes, and 339 + 10 + 5 = 354 is the lane's bound, so a hung step is reported as that step. The four app stages (the stamp, `preflight:app`, `build:desktop` and the collect of the two files) run first, right after `tools:fetch`, and the four test stages after them: the newest stages go first, so a failure in them is known in minutes. The version is put back (`Windows app: version back`) before the tests, which must run on the tree's own version. The stash for the controller is made by the LAST stage (`Windows app: hand over`), so that several hundred megabytes do not go to the controller while it may still be in its SonarQube analysis; the lane counts as done only after that stage and the clean-up, so a lane that failed before it made no stash and one that failed later is never used. `bat` steps only; nothing in the lane touches Docker.

| Stage, in order | Command | Bound (minutes) |
| --- | --- | --- |
| `Windows app: checkout` | `deleteDir`, `checkout scm` (the commit must be the one built), then `node scripts/ci-desktop.mjs baseline` (the crash dialogs and, since `v1.19.5`, the system dialogs already open on this shared desktop, kept in `.aim-ci-baseline.json` under `systemDialogs`; exit 3 when the window list cannot be read or holds no window) | 10 |
| `Windows app: install` | `corepack pnpm install --frozen-lockfile` | 20 |
| `Windows app: tools:fetch` | `corepack pnpm tools:fetch` (the Windows programs and AIM's own Node) | 20 |
| `Windows app: version` | `node scripts/ci-desktop.mjs stamp` (the release's number into the root `package.json` and every `package.json` of `packages/*` and `apps/*`, after recording what they held in `aim-stamp-record.json`; `Windows app: version back` puts it back before the tests, because `workspace-packages.test.mjs` wants every manifest at `1.N.0`) | 2 |
| `Windows app: preflight:app` | `corepack pnpm preflight:app --fetch` (the app's smoke: [the stage](#the-apps-smoke-preflightapp)) | 45 |
| `Windows app: build:desktop` | `corepack pnpm build:desktop --fetch` | 60 |
| `Windows app: collect` | `node scripts/ci-desktop.mjs collect` (exactly the installer and the zip into `aim-desktop/`, with `aim-desktop-record.json`: their size and SHA-256; the release's number is `VERSION`) | 5 |
| `Windows app: version back` | `node scripts/ci-desktop.mjs unstamp` (puts every manifest the stamp wrote back to the bytes it held, from the record `stamp` made; fails naming a manifest that cannot be written or still differs, and, before writing anything, one that was edited since the stamp; a no-op when the stamp never ran) | 2 |
| `Windows app: test:scripts` | `corepack pnpm test:scripts` | 30 |
| `Windows app: test:ci:lane` | `corepack pnpm test:ci:lane` (`vitest run --maxWorkers=2`: no coverage, two workers; the controller's `test:ci` with coverage feeds SonarQube) | 75 |
| `Windows app: preflight:native` | `corepack pnpm preflight:native` | 20 |
| `Windows app: preflight:lane:native` | `corepack pnpm preflight:lane:native` | 30 |
| `Windows app: hand over` | the `stash` of `aim-desktop/*` and `aim-desktop-record.json` alone, the LAST stage of the lane: several hundred megabytes go to the controller only when everything before it passed, and not while the controller may still be in its SonarQube analysis | 15 |
| `Windows app: leave the desktop clean` (in a `finally`, whatever happened) | `node scripts/ci-desktop.mjs clean` (fails on a leftover process of the workspace and, since `v1.19.5`, on a system dialog that was not there at the lane's start; exit 3 when the window list cannot be read) | 5 |

The bounds are estimates for 2 cores, not measurements; they add up to 339 minutes, and 339 + 10 (the wait for the agent) + 5 (the gaps between stages) = 354, which is the lane's bound. Three of them were raised after Jenkins build 16 (`test:scripts` 20 to 30, `preflight:app` 25 to 45, `build:desktop` 30 to 60, the lane's total 290 to 350, the sum 272 to 332; the two minutes of `version back` and the five of `collect` came after, 339, and the total 350 to 354) and are sized from what that build measured: `test:scripts` took about 14.5 minutes there, and a mostly sequential stage ran about 2.5 times slower on the agent than on the development PC (`preflight:native`: 7.1 minutes against 2.8), parallel work 8 to 10 times. `preflight:app` (2.7 minutes on the development PC: about seven starts of the app and the first fetch of what the packager needs) and `build:desktop` (a 7z payload at `-mx=9` and a zip at `-mx=7` of about 1.1 GB in 11,000 files, about 6 minutes on the development PC, on two slower cores with a virus scanner reading every file): `build:desktop` has never run on the agent and `preflight:app` ran 8.2 minutes in build 19, to its failure at the first launch, and failed at the same step in build 20, so both bounds are still unmeasured there. When the lane fails it ends normally with the failure kept and shows a red marker stage, `Windows app failed`; the build then fails after the join, before `Platform agents ready` and the tag, so no version is used.

- **The shared desktop is left clean.** The agent has one desktop that the next build inherits. `clean` lists the processes (Windows PowerShell by its full path, output read as UTF-8), and any process whose program lies inside this workspace is reported by name and process id and ended with `taskkill /F /PID`, and a crash dialog (`WerFault.exe`) that was not open at the lane's start is reported. Since `v1.19.5` it also lists the top-level windows (read-only, Windows PowerShell by its full path, 60 s bound): a visible window of class `Shell_SystemDialog`, or of `PickerHost.exe` titled "Windows Security", that `baseline` did not record **fails the stage** (exit 1) with "SYSTEM DIALOG '<title>' (<program> pid N, class <class>) is open and was not there when this lane began. Windows shows this, for example, when a program with no firewall rule listens beyond loopback ..." and "the lane left a system dialog on the shared desktop: that is a failure of the lane"; it is not clicked, closed or ended (the answer is the owner's), titles are cleaned of control characters and cut at 120, and an old dialog is said not to be charged to the lane (exit 0). A window list that cannot be read, or that holds no window at all (a session with no desktop), is exit 3 in `baseline`, and in `clean` when nothing else is wrong (a leftover process or a new dialog is exit 1 even when the list could not be read): the check is never blind. It has run for real on the development PC (29 windows, none a system dialog) and on the agent in builds 13 and 16 (9 and 13 windows read, none a system dialog). A leftover fails the lane: it is a failure of the smoke, not a thing to tidy. It cannot tell a stranger's modal dialog from the process list, and a build tool (an `esbuild.exe` in `node_modules`) still running after the last step would be named as a leftover. This is the one place in the sprint where a leftover AIM may be ended by force, and only on the agent; a list that cannot be read is a failure of its own that says it is not a finding about the smoke.
- **The files.** After the tag, `Archive Windows app` writes `SHA256SUMS` and archives `aim-desktop/AIM-<version>-win-x64-setup.exe`, `aim-desktop/AIM-<version>-win-x64.zip` and `aim-desktop/SHA256SUMS` on the build page ([deploy.md](deploy.md#the-windows-apps-lane): the repair, the keep mark). The job keeps the artifacts of its **five newest builds** (`artifactNumToKeepStr: '5'`; every build record is kept, as before), and the build that archived a release is marked to be kept, so a release's installers are not dropped by five later builds. This limit also applies to the other archived reports (ESLint, lcov, screenshots) of older builds.
- **What it does not publish.** No JUnit report comes from the lane (its results would double the controller's under the same names): a red test shows in that stage's console.
- **The local equivalent** is `corepack pnpm preflight` on a Windows PC, then `corepack pnpm build:desktop`; the lane's extra work is the stamp (and its undo), the collect of the installer and the zip, the hand-over (the stash) and the clean-up.

**What the lane's runs showed** (Jenkins builds 4, 7, 9, 11, 13, 16, 18, 19 and 20 of the sprint's branch, each asked for with `BUILD_PLATFORMS`, and the plain builds 8, 12, 14, 15, 17 and 21; the arm64 lane and the controller's stages were fine in builds 4 and 7; each figure is one measurement on the one agent):

| Build | Version | The Windows lane | Result |
| --- | --- | --- | --- |
| 4 | `v1.19.1` | checkout, install and `tools:fetch` passed; `test:scripts` ran 1602 tests and **3 failed** (1591 passed, 8 skipped): the lane's plain Windows `PATH` (System32 first, only Git's `cmd`, the variable spelled `Path`) differs from Git Bash's: `tar` was Windows' bsdtar (it turned the long dash of the spec file's name into other characters), `bash` was System32's WSL launcher, and a test read `PATH` off a copy of the environment by that exact spelling. Test assumptions; the product reads `PATH` without regard to case | FAILURE after 26 minutes; no installer (`v1.19.2` fixed the three) |
| 7 | `v1.19.2` | the same stages passed (`test:scripts`: 1602, none failed: the fixes hold on the agent); `test:ci` with coverage on one worker ran out of its 40 minutes after 332 of about 388 test files, none failed | ABORTED after 63 minutes; no version consumed |
| 8 | `v1.19.3` | a plain build: no Windows lane | SUCCESS after 28 minutes; tag `v1.19.3` |
| 9 | `v1.19.3` | checkout, install, `tools:fetch`, `test:scripts` passed; `test:ci:lane` (no coverage, two workers, 75 minutes allowed) ran the whole suite in **29 minutes**: 9430 tests passed and **one failed**, the worker's 4 GiB camera-transfer test, which timed out at its 20 s bound (3.9 s on the Linux controller, 7.4 s on a loaded development PC); the lane stopped there | FAILURE after 51 minutes; its bound is 120 s in `v1.19.4`, released by build 10 |
| 11 | `v1.19.4` | checkout, install, `tools:fetch`, `test:scripts` and `test:ci:lane` passed (the whole suite for the first time, about 30 minutes); `preflight:native` **failed after 4.7 minutes** making its long test clip: making the test clip (150 s of 1080p) failed with the line "Command failed" and no reason (the controller's reading: the script's 30 s bound ended ffmpeg; a run ended by its time-out gives exactly that line, which w3clip showed against a real child, and nothing else was seen on the agent) | FAILURE after 56 minutes; no version consumed; the bounds are wider and named in `v1.19.5` ([below](#the-smokes-bounds-on-a-slow-machine)) |
| 12 | `v1.19.5` | a plain build: no Windows lane | SUCCESS after 29 minutes (2026-11-25 20:38Z); tag `v1.19.5` |
| 13 | `v1.19.5` | the first run after `the-windows-agent` was restarted (20:56:53Z, at the owner's word, firewall notifications off; the baseline read 9 windows, 0 crash dialogs, 0 system dialogs). Checkout, install, `tools:fetch`, `test:scripts` (about 14 minutes) and `test:ci:lane` (about 29 minutes) passed; **`preflight:native` passed in 6.8 minutes, the first time on the agent**; `preflight:lane:native`, reached for the first time, **failed**: "9 of 17 tools are not ready", each Hugin program "exited 3221225781" (0xC0000135, a DLL not found: the Hugin folder held none of the four Microsoft runtime files its programs import, and the agent has no Visual C++ runtime installed). The clean-up ran ("the desktop is clean ... no system dialog came up"). The Linux side passed as in build 12 | FAILURE after 61 minutes (requested 21:01Z, ended 22:02:36Z); no tag, no version consumed; `v1.19.6` fixed it, as build 16 showed on the agent (row 16) |
| 16 | `v1.19.6` | the platform build of `v1.19.6` (builds 14 and 15 were plain builds of `v1.19.6`, so there is no Windows lane to show: 14 failed in its SonarQube stage with every code stage green, 15 succeeded and tagged `v1.19.6`). The Visual C++ fix **worked on the agent**: `tools:fetch` kept Hugin's four runtime files and completed dnglab, the guard passed in the fetch, in `build:app` ("6 tools checked in the build folder") and as step 0 of the lane ("6 tools … meet their imports"); `preflight:native` **passed in 7.1 minutes**; in `preflight:lane:native` all 17 tools answered `ok`. The real-tool suites then ran on the agent for the first time: **19 of 20 files passed, 916 tests passed, 39 skipped, in 612 seconds** (`hdr.lane.test.ts` 38 s, `panorama.lane.test.ts` 79 s). **Two causes, both of the test harness, stopped the stage.** (1) `focus-stack.lane.test.ts` failed with `Hook timed out in 10000ms` in its `beforeAll`, which makes the focus bracket: a suite's `{ timeout: 180_000 }` bounds its tests and not its hooks, which have vitest's 10 s default, and the agent has two cores. (2) The JUnit report went to the wrong file: with `CI=true` (the Jenkinsfile sets it) `vitest.config.ts` named `results/vitest/test-results.xml` as the reporter's own option, which beats the command line's `--outputFile.junit=results/vitest-lane-native/test-results.xml`, so the stage said "vitest ended 1 and wrote no JUnit report" (and would have overwritten the unit stage's report). No local gate had seen it: they run with `CI` unset. `preflight:app` and `build:desktop` were not reached | FAILURE; no tag, no version consumed; both causes are fixed in `v1.19.7`, which build 19 then ran on the agent (row 19) |
| 18 | `v1.19.7` | the first platform build of `v1.19.7` (build 17, the plain build, SUCCESS, had made the tag `v1.19.7` on `12900f90`). The lane ran: `tools:fetch` and `test:scripts` passed (`test:scripts` **15.2 minutes**) and it was in `test:ci:lane` when the build ended, because the controller's SonarQube stage failed ("the bridge server is unresponsive") while another project's build was running on the same Jenkins. No code cause | ended by that failure; no installer; the lane's later stages did not run |
| 19 | `v1.19.7` | the platform build of `v1.19.7` (the controller's stages all passed, its SonarQube stage among them, with no other build on that Jenkins: builds 14 and 18 had failed there, 14 while the report of a local scan was being processed on that machine (build 15 then passed that stage on 14's code) and 18 beside another project's build (build 19 passed that stage on 18's code); no code cause for either). In the lane, each against its bound: `test:scripts` **15.3 minutes** (30), `test:ci:lane` **29.8** (75), `preflight:native` **passed in 7.1** (20) and `preflight:lane:native` **passed in 13.1** (30): the first time the real-tool lane passed on the agent, so the report's path under `CI=true` and the 180-second hooks of `v1.19.7` hold there. **`preflight:app` was reached for the first time, 73 minutes into the lane** (the order of `v1.19.7` put it after the four test stages). The packager made the unpacked app and the layout check passed ("build-desktop: the layout is right (19 files, the shell's archive, the tools, no link)"). The first step with the built program failed: `preflight:app: FAILED at --quit with no AIM running: expected exit 0 at once with no output, observed exit 1 after 43401 ms`, and `preflight:app FAILED in 8.2 min`. `build:desktop` was not reached: it has still never run on the agent | FAILURE after 82 minutes (requested 06:08Z, ended 07:31Z); no tag, no version consumed, no installer archived. The cause was not known then (row 20 and below); `v1.19.8` makes the smoke say what a launch that could not start was told, and runs the app stages first |
| 20 | `v1.19.8` | the platform build of `67aa11b8` (`v1.19.8`'s candidate; the controller's stages all passed, its SonarQube stage ("EXECUTION SUCCESS" at 09:38:36Z) among them, with no other build on that Jenkins). The first run of the lane in its new order: `checkout` 09:11:28Z, `install` 09:15:40Z, `tools:fetch` 09:17:58Z, then `version`, and **`preflight:app` was entered at 09:20:25Z, nine minutes into the build** (build 19: 73 minutes into the lane). The packager made the unpacked app ("build-desktop: the layout is right (19 files, the shell's archive, the tools, no link)"); "the copy of the unpacked app took 93204 ms"; "the first launch began 541 ms after the copy ended"; then `preflight:app: FAILED at --quit with no AIM running: expected exit 0 at once with no output, observed exit 1 after 43664 ms; smoke mode's own line from it (the only sign that the program's own code ran): 1 printed, the first "aim smoke: AIM_DESKTOP_SMOKE is set: ..."; asked once more: exit 1 after 316 ms, smoke mode's own line from it: 1 printed, ...`. The program started, ran its own code and answered 1, the second time at once. The lane ended at 09:29:44Z. Not reached, and never run on the agent: `build:desktop`, `collect`, `version back`, the four test stages after a build, `hand over` | FAILURE after 28 minutes (requested 09:10:58Z, ended 09:38:56Z); no tag, no installer. The cause is in "What build 20 showed, and the cause" (below): as the controller found it, AIM did not start where the system names no Pictures folder (Electron's throw there not yet seen); the code is changed for it in `v1.19.9` |
| 21 | `v1.19.8` | the plain build of the same commit (the push's own trigger): no Windows lane | SUCCESS at 10:06:25Z after 28 minutes; Jenkins made the tag `v1.19.8` on `67aa11b8` in it (a plain build makes no installer) |

`v1.19.4` (released 2026-11-21 by build 10: a test fix only) was the fourth try. Build 13 was the fifth: the first to get past `preflight:native` on the agent (its smokes carry the wider, named bounds of `v1.19.5` for a machine this slow, and it passed in 6.8 minutes, which fits the controller's reading of build 11's failure and does not prove it) and the first to reach `preflight:lane:native`. **Builds 19 and 20 are the only builds that have reached `preflight:app` there (each failed at its first launch), no build has run `build:desktop`, no build has archived the app, and nobody has installed it.** What stopped build 13 is one finding about the programs, not about the agent: Hugin's programs import Microsoft runtime files that its folder lacked ([Tools on Windows](deploy.md#tools-on-windows)); the Jenkins agent shows it because it has no Visual C++ runtime installed and the development PC has one, which is why every local gate passed since `v1.19.0`. `v1.19.6` keeps the files from Hugin's installer, gives dnglab one of them and adds a guard (`corepack pnpm tools:pe-needs`); it was proved with stand-in files, and the first real fetch was build 16's, on the agent: it kept the files, the guard passed and `preflight:native` passed (row 16). That is shown on the agent and on no other PC.

**What was checked on the agent after build 19 (read-only), and what it was worth.** The first launch's failure ("exit 1 after 43401 ms" for `AIM.exe --quit` with no AIM running) had no known cause when build 19 ended, and nothing was reproduced. On the agent afterwards: the folder of kept logs was empty; there was no prefetch file and no entry in Windows' record of programs run; there was no crash, no application error and no Microsoft Defender detection or block; Defender was on, with cloud protection and no exclusion of the workspace, and its log shows two cloud look-ups inside those 43 seconds; Smart App Control was in its evaluation mode (it observes, it does not block); the process listing that `--quit` runs took about 2 seconds there (its bound in the product is 10). In the code `--quit` answers 1 by itself only after its 90-second wait or at once when its plan or folders fail (or when the wait itself throws), and the smoke of `v1.19.7` reported a program that could not be started as "exit 1", so the line could not say whether the program had started: [the smoke](#the-apps-smoke-preflightapp) says it now. **What those observations turned out to be worth:** the missing prefetch file and the missing entry in the record of programs run were read then as no trace that the program had run its own code, and build 20's launches ran their code (each printed the program's own smoke-mode line) and left neither (checked again after build 20; the folder of kept logs was empty again too), so those two say nothing about whether a program ran. Defender's two cloud look-ups in build 19's 43 seconds, Smart App Control in its evaluation mode and the slow machine were observations, never a cause: none of them is the cause.

**What build 20 showed, and the cause.** Build 20 was the platform build of `67aa11b8` (`v1.19.8`'s candidate; row 20): the smoke was entered nine minutes into the build (build 19: 73 minutes into the lane; the controller's estimate for the new order had been "about twelve"), and its new lines said what the old one could not. The copy of the unpacked app took 93204 ms and the first launch began 541 ms after the copy ended; the first bare `--quit` ended with exit 1 after 43664 ms with one smoke-mode line printed, the program's own, and asked once more it ended with exit 1 after 316 ms with one printed. So the program started and ran its own code both times and answered 1, the second time at once. **The cause** (found 2026-11-26 about 09:31Z; each link measured or read, the last still to be shown): (1) in the code a `--quit` launch answers 1 at once only when its plan cannot be made or its folders cannot be prepared, and it showed nothing then; the plan asked Electron for the Pictures folder and the home folder with no guard, and Electron's `app.getPath` throws when the system cannot name the folder (its typings say so); (2) on the agent both signed-in users register the Pictures folder the Windows default way, `%USERPROFILE%\Pictures`, and a fresh process started with `USERPROFILE` on a folder that has no `Pictures` is answered an empty Pictures folder when Windows checks that the folder exists (and `<that folder>\Pictures` when it does not check); the smoke starts the app with `USERPROFILE` on its own made profile, which has none; (3) on the development PC the Pictures folder is registered as an absolute path on another drive, which exists whatever `USERPROFILE` says, so every local smoke passed and none could meet it; (4) **not yet shown:** that Electron throws on the agent (it is read from the typings and inferred from the exit code and its timing), and that the fixed app starts there. The 43 seconds of the first launch (43.4 in build 19, 43.7 in build 20) are that machine's cold start of the freshly copied program; the second launch took 0.3 seconds. It was a defect of the product, not of the test: on a PC where the system cannot name the Pictures folder AIM did not start, as the controller found it (a normal launch would show Electron's own bare words in a box and end; `--quit` would answer 1 each time, which an installer reads as "AIM is still running"). `v1.19.9` takes such a folder as an empty answer ([the smoke](#the-apps-smoke-preflightapp) keeps a profile with no `Pictures`, so it is the test of the fix wherever the registration follows the profile) and has not run on the agent. **Not reached in build 20, never run on the agent:** `build:desktop`, `collect`, `version back` (`unstamp`), the four test stages after a build and `hand over`.

**A dialog left on the agent (reported 2026-11-25, a reading and not a proven cause).** Another project's GUI tests on the shared agent `the-windows-agent` failed because a "Windows Security" dialog (`PickerHost.exe`, window class `Shell_SystemDialog`) sat on its desktop; its last clean run there was 2026-11-21 03:24Z and the only builds in between were this branch's builds 6 to 11. The controller's reading is that it is Windows' firewall question, raised, as the controller reads it, when the lane's `test:ci` really listened on `0.0.0.0` with the agent's `node.exe` (a case of the free-port test). Nobody has confirmed on the VM what raised it, and the owner has to dismiss it. Since `v1.19.5` no test or script of the repository listens beyond loopback by default and the lane's clean-up fails the build when a system dialog it did not find at its start is on the desktop (below). The Groovy has otherwise been read by tests (`scripts/jenkinsfile.test.mjs` and a lexical check) and by these runs as far as they went. What the runs showed of the questions a full run was to settle, and what is still open:

1. Whether the standard user (`the-windows-agent\ci-agent`) can run the unsigned app it just built (Smart App Control, SmartScreen or Defender may refuse `AIM.exe`: the smoke fails to start, and a left-over crash dialog shows as `LEFTOVER WerFault.exe` in the clean-up stage). **Seen in build 20**: the unsigned `AIM.exe` started under this user and ran its own code (each of its two launches printed the program's own smoke-mode line); the checks after build 19 had found no Defender detection or block and Smart App Control in its evaluation mode. **Open**: everything after the first launch there (the smoke's later steps; the installer and the zip, which no build has made on the agent), and that the fixed app starts (the first launch answered 1, for the cause above).
2. How long each step takes on 2 cores, against the bounds. **Seen**: `test:scripts` (about 14 minutes in build 13) and `test:ci:lane` (29 to about 30 of 75 minutes; the first form, with coverage and one worker, was too slow), `preflight:native` (read as too tight in build 11: 4.7 minutes to the clip, against about 37 seconds on the development PC, about 8 times slower, an estimate (build 16 measured the two ratios named under the bounds table: about 2.5 times for a mostly sequential stage, 8 to 10 times for parallel work); 6.8 minutes and passed in build 13 with the wider bounds of `v1.19.5`). **Seen in build 19**: `test:scripts` 15.3 minutes of 30, `test:ci:lane` 29.8 of 75, `preflight:native` 7.1 of 20 and `preflight:lane:native` 13.1 of 30 (the real-tool lane passed whole). **Open**: `preflight:app` (45) and `build:desktop` (60) whole: build 19's `preflight:app` ran 8.2 minutes to its failure at the first launch, build 20's failed at the same step (it was entered nine minutes into the build), and `build:desktop` has not run there.
3. Whether the downloads work from the agent. **Seen**: `tools:fetch` (ffmpeg, rclone, restic, dnglab, ASC MHL through the machine's Python, Hugin through `msiexec /a`, Node) in builds 4, 7, 9, 11, 13, 16, 18, 19 and 20. **Seen in build 16**: Hugin's MSI carries the four Visual C++ runtime files the fetch keeps (`tools-manifest.json`, the `runtime` entry of Hugin), and `tools:pe-needs` passed for every tool on the agent. `dnglab.exe` imports `VCRUNTIME140.dll` too and its zip has none: the last pass of `tools:fetch` copies Hugin's file beside it once Hugin is in place (checked against the hash Hugin's marker recorded), which is how dnglab completed on the agent; `tools:pe-needs` is strict, with no accepted gap. **Seen in build 19**: in the smoke's build step the packager downloaded Electron's zip and unpacked it (the console shows "downloaded label=electron progress=100%" and "downloaded electron zip extracted successfully"), made the unpacked app, and the layout check passed. **Open**: the installer's own pieces of the build (7-Zip, NSIS: `build:desktop` was not reached), and the size and time of the stash of a few hundred megabytes to the controller.
4. MAX_PATH, `better-sqlite3` and `argon2` prebuilds that match the fetched Node, Python's `pip` and `venv` as the agent's user, memory and disk, Defender's scanning time. **Seen**: install, `tools:fetch`, a whole test suite and the build folder with AIM's own Node, its `better-sqlite3` and the HEIC decoder ran (a path or prebuild problem would have stopped them). **Open**: memory and disk under `build:desktop` (8 GB shared with Docker Desktop's Linux machine).
5. Whether an aborted `bat` step ends its whole process tree (the clean-up then ends what is left and names it), and whether the clean-up reports a false positive. **Seen** in builds 13 and 16 (the clean stage ran in 16 too): in build 13 the baseline read 9 windows, 0 crash dialogs and 0 system dialogs, and the clean-up printed "the desktop is clean ... no system dialog came up" after a lane that stopped at `preflight:lane:native` (it found nothing; whether anything was there to find is not known beyond that, and no dialog was raised, by rule). **Open**: whether an aborted step ends its tree, and what the clean-up does with a real leftover on the agent.
6. Whether `currentBuild.keepLog = true` is accepted by this Jenkins. **Open.**
7. Whether `VERSION` reaches the `bat` steps (the stamp prints "stamped <version> into N manifest(s)"), that `--fetch` reaches the smoke and the build through `corepack pnpm`, and that the installed app and Settings show the release's number, not `1.19.0`. **Open.**
8. A failing lane, the INCOMPLETE text of a failed archive and an aborted build. **Seen** (build 4's console): a failing lane ends normally with its failure kept and the build fails after the join, as designed, with no tag. The INCOMPLETE text: **open**.

### The nightly job

`Jenkinsfile.nightly` is a second Jenkins job, `aim-nightly`, that runs at about 03:00 every night
on `main`. Locally the same lanes run with `corepack pnpm preflight:nightly`.

- **Immich E2E** starts the e2e stack together with `docker-compose.e2e.immich.yml`: an Immich
  server pinned to the release AIM's Immich support targets (machine learning off), its Postgres and
  Valkey, and an ntfy server. `apps/web/cypress/e2e/nightly/immich.cy.ts` creates an Immich admin
  and API key, imports `basic` into an album, checks the assets through Immich's API, re-imports
  after "Forget history" and checks that Immich skipped every file, then reads the ntfy messages
  back, non-ASCII title included.
- **Loop E2E**, only when `AIM_ALLOW_LOOP` is `1`, runs the loop-device suite, then starts the image
  privileged with `AIM_ALLOW_LOOP=1` and no fake devices (`docker-compose.e2e.loop.yml`). A helper
  container plugs a FAT32 image of `basic` in as a loop device, and
  `apps/web/cypress/e2e/nightly/loop-import.cy.ts` imports it through the real mount path.

The nightly job keeps its last 14 builds and gives each lane 60 minutes (a lane that runs over fails, and the other lane still
runs). The loop lane runs its two loop-binding steps (the loop suite and the loop e2e spec) through
`scripts/with-loop-lock.sh`, so two builds on one agent never bind loop devices at once; the push job's loop stage takes the same
lock. A nightly loop lane that is skipped (the global is not `1`) or whose suite skipped a case itself is UNSTABLE (the nightly releases
nothing, so there is no releasing-branch test).

The nightly specs live under `cypress/e2e/nightly/`, which the push runs leave out. They run only
with `AIM_E2E_NIGHTLY=1`, and each needs its lane's stack. A host that runs Loop E2E sees the host's
own removable disks too, so it should have no camera cards attached.

## The local showcase

`corepack pnpm showcase` takes a screenshot of every state of every screen that a stack can produce, so a person can look through
the whole UI in one page. It is **local only**: it is not part of `preflight`, `preflight:linux`, `preflight:image` or any Jenkinsfile,
and has no Jenkins job (the owner's rule, D29 and D36: "i never want to run it on jenkins"). `scripts/showcase.test.mjs`, part of
`test:scripts`, fails if any of those mentions it. Run it by hand when the UI changed and a look is wanted; it needs Docker, Node 24
and Google Chrome (the local one; Cypress's Electron times out on screenshots after a colour-scheme change, see
[accessibility](accessibility.md#the-visual-pass)), and takes about half an hour.

```sh
corepack pnpm showcase                              # everything
corepack pnpm showcase --spec dashboard-cards,jobs  # only the specs whose names contain these
corepack pnpm showcase --keep                       # leave the stack up at http://127.0.0.1:8095 (no visual pass: it empties ./e2e)
corepack pnpm showcase --reuse --spec jobs          # run specs against the stack a --keep run left up (writing specs)
corepack pnpm showcase --no-visual-pass --no-build  # skip the a11y visual pass; use the image as it is
```

**What it does.** It builds the image `aim-showcase` (`AIM_SHOWCASE_IMAGE` names another), empties `./e2e` through the image, builds
the fixture and demo cards, starts [the demo stack](demo.md) with the test hooks on (`docker-compose.demo.yml` plus
`docker-compose.demo.hooks.yml`, compose project `aim-showcase`, ports 8095 for AIM, 8096 for the webhook sink, 8097 for ntfy; the
hooks file also mounts the drop-in fixtures `slow-exporter`, `slow-transform`, `slow-upload-exporter`, `flaky-transform`,
`url-exporter`, `proxy-transform`, `missing-create` and `throws-on-import`, and keeps the stack's folders under `./e2e`, so the e2e
specs' own `cy.resetAim()`, `cy.dropCard` and camera tasks work unchanged). It then runs `apps/web/cypress/e2e/showcase/*.cy.ts` in
Chrome, restarts the stack with `AIM_AUTH=off` for `login-off.cy.ts` (a page with no login), takes the stack down, and runs the
accessibility specs' visual pass (below). Whichever stack is up goes down on any way out: an error, a failed start, Ctrl-C or SIGTERM
(unless `--keep`), the visual pass's e2e stack included, and a run that took no picture leaves no run folder behind. It refuses to empty
`./e2e` while any stack that mounts it (`aim-e2e`, `aim-e2e-showcase`, `aim-showcase`) is up, and when it cannot tell (a compose error or a
daemon that does not answer) it refuses too. The push run and the nightly lanes never pick the showcase specs up
(`cypress.config.ts` excludes them unless `AIM_E2E_SHOWCASE=1`).

**What it writes**, to `results/showcase/<UTC time>/` (gitignored; the five newest full runs are kept, and the five newest `--spec` runs on a count of their own, so a few
`--spec` runs never push a full run out):

- `index.html` and `index.css`: a contact sheet grouped by screen, each state with its looks; no inline style or script. Open
  `index.html` in a browser.
- `shots/<screen>/<state>/<look>.png`: every picture, full page (a toast state shows the window as it is, because a full-page capture
  repeats a fixed toast stack). The looks are `desktop-light`, `desktop-dark` (1280×800),
  `phone-light`, `phone-dark` (375×812), and for the base state of each page also `narrow-light`, `narrow-dark` (320 px wide) and
  `zoom-light`, `zoom-dark` (640×400).
- The diff against the latest earlier **full** run: the index lists the changed, new and missing pictures, and `diff/` holds a picture
  of the changed pixels for each (`pixelmatch`, `pngjs`). A `--spec` run is never a baseline; it is compared with the same latest full
  run for the states it took, and the states it did not take are not listed as missing. It is information only: nothing fails because a
  picture changed. Every `job-page/*` picture differs from a run made before the Hide skipped box was added: the box and its line are in the heading, so the index lists them as changed once.
- axe, report only: each state is checked once at 1280×800 in light, and the index lists the violations beside the state. Nothing
  fails on them; the push gate's a11y suite stays the gate.
- Three checks on the pictures themselves, in the index: a light and a dark picture of one size must be equally tall (else one was shot
  before the page settled), no mask may be a block of solid black as wide as the picture and 40 rows tall, and "States that never
  settled" lists every look whose page was still changing after 12 s and was shot as it was (such a state's pictures may differ from run
  to run, and the height check is what notices it otherwise).
- The states that failed to produce, from the junit report in `junit/`, with Cypress's failure screenshot in `raw/`; `stack.log`;
  `run.json` and `manifest.json`; and `visual-pass/`, the accessibility specs' pictures and measurements.

**How a shot stays the same from run to run.** Every spec asserts what shows the state before it shoots, so a picture cannot
silently show another state. History is seeded with `POST /test/seed`, counted back from a fixed instant, today at 12:00 UTC
(`AIM_SHOWCASE_AT`; it moves with the day because the worker deletes seeded rows older than 90 days). The browser clock is frozen
(`cy.clock(…, ['Date'])`, never the timers) where "N min ago" renders. Animations, transitions and the caret are switched off, and
toasts are hidden unless the state is about them. Text that changes by itself (times, durations, rates, free space) carries
`data-volatile` on that text alone (not on the line around it) where it renders, and every picture paints it solid black by a style the
shoot injects (not `cy.screenshot`'s blackout, which mis-places its boxes in a scrolling box). A duration in a notification's or toast's text
is a span of its own with the same attribute (the rest of the text is the worker's, unchanged), a progress bar reads 40 %, and the browser's user agent is fixed, so the upload card does not say which host took the
pictures. Every look first waits for the page to settle: fonts in, nothing reading "Loading…", its height unchanged for 400 ms. Export
roots are named by spec and state (`/import/<spec>-<start of the test title>-<4 hex of the whole title>`, about 50 characters at most), not by
a counter or the clock, because every run starts from an empty `./e2e`; a state claims its root with the run, and a second state that
would use the same root fails at once, naming both. A few states show a value the page marks volatile everywhere else (a fixture
card's capture date, which is fixed) by taking the attribute off for that state alone (`shoot`'s `unmask`). A state the run's timing decides (how many files a cancel had copied) is seeded instead of produced. Job ids restart at 1 after a reset and the stack runs in UTC.

**The Service badge's two outages are real ones.** `shell/service-down` kills the stack's container under the open page (`stackKill`, `docker compose kill`), so
the event stream ends and the badge reads "down"; `shell/service-hung` pauses it (`stackPause`), which leaves the browser's connection open and silent, so the badge
reads "down" only after the page's 45-second silence bound (the worker's `ping` event every 15 seconds stops arriving, D55), and the state takes about 50 seconds.
Both first wait for an open event stream (the badge's "ok" before that is the server's word, not the stream's), and an `afterEach` unpauses and restarts the stack
so a failed state leaves it usable. They are the last tests of their spec, so no other state's export root moves.

**The accessibility visual pass.** The last stage starts the e2e stack (`docker-compose.e2e.yml`, project `aim-e2e-showcase`, port
8098) and runs `cypress/e2e/a11y/*.cy.ts` with `CYPRESS_A11Y_SHOTS=1` in Chrome, copying `apps/web/cypress/screenshots/` into the
run's `visual-pass/`, so the visual pass no longer needs a manual run that the next Cypress run empties. A run with `--spec`,
`--no-visual-pass`, `--keep` or `--reuse` leaves it out. After the login-off stage a kept stack stays on `AIM_AUTH=off`; start a new run
to get the login back (`corepack pnpm showcase` takes the stack down first), or bring the stack up again with its own files and no
`AIM_SHOWCASE_AUTH`: `AIM_DEMO_IMAGE=aim-showcase AIM_DEMO_PORT=8095 AIM_DEMO_SINK_PORT=8096 AIM_DEMO_NTFY_PORT=8097 docker compose -f
docker-compose.demo.yml -f docker-compose.demo.hooks.yml -p aim-showcase up -d --wait` from the checkout. (A bare `docker compose -p aim-showcase
up -d` would start the production `docker-compose.yml` under the showcase's project name.)

| Variable | Read by | What it does |
| --- | --- | --- |
| `AIM_E2E_SHOWCASE` | Cypress e2e | `1` runs `cypress/e2e/showcase/**` and only those; `scripts/showcase.mjs` sets it |
| `AIM_SHOWCASE_DIR` | Cypress e2e | The run's folder, where shots, records and the junit report go |
| `AIM_SHOWCASE_AT` | the showcase specs | The ISO instant seeded history counts back from, and the frozen clock's base |
| `AIM_SHOWCASE_IMAGE` | `scripts/showcase.mjs` | The image to run (default `aim-showcase`, built from the working tree) |
| `AIM_SHOWCASE_AUTH` | `docker-compose.demo.hooks.yml` | `off` for the login-off stage; `on` otherwise |
| `GPHOTO2_STATE_FILE` | the fake `gphoto2` | The camera's state file in the stack (BUSY, MODEL, …), which the camera tasks write |

## Variables the test runners read

| Variable | Read by | What it does |
| --- | --- | --- |
| `CI` | Vitest, Cypress | Set: write JUnit reports under `results/` (vitest's default is `results/vitest/test-results.xml`; a path given on its command line wins). Jenkins sets it. |
| `CYPRESS_BASE_URL` | Cypress e2e | The stack's address; `http://127.0.0.1:8000` by default |
| `SMOKE_URL` | `scripts/smoke.mjs` | The same for the smoke test |
| `AIM_REAL_TOOL_LANE` | `apps/worker/test/hermetic-tools.ts` | `1` is set by `preflight:lane:native` for its vitest run and by nothing else: only then does a lane suite keep `AIM_BUNDLED_TOOLS_DIR`; in any other run it is set to nothing for every test file. |
| `AIM_BUNDLED_TOOLS_DIR` | the worker's tool lookup, so every script and test that starts AIM or a tool | The folder of programs that ship with AIM: a checkout that fetched nothing names another checkout's `vendor\tools\win32-x64`; a test that means "no fetched tool" sets it to nothing. `preflight:native` passes it, and `AIM_TOOLS_DIR`, on to the AIM it starts and drops every other `AIM_` variable. |
| `AIM_DESKTOP_SMOKE` | the desktop shell (`apps/desktop/src/smoke.ts`) | A file name. The shell writes what it observed of itself and its window there, as data, and, only then: it records the address of a link instead of opening it in the system's browser, it runs probes against its own two loopback servers in an in-memory session with a made-up secret, and it asks its page to try to leave its origin. It changes no file of the user's and says that it is on in a line starting `aim smoke:` on its standard error. Set by `preflight:app` and by nothing else (left set in a user's environment it makes the app open no link in the browser); blank counts as unset. [The stage](#the-apps-smoke-preflightapp) says what it reads. |
| `SMOKE_USERNAME`, `SMOKE_PASSWORD` | `scripts/smoke.mjs` | The user the AIM under test already has (the desktop app's, made from `AIM_USERNAME` and `AIM_PASSWORD`): the smoke skips the setup page and signs in as that user. Both or neither. |
| `SMOKE_RCLONE_DIR`, `SMOKE_CONFIG_DIR`, `SMOKE_FAKE_DIR` | `scripts/smoke.mjs` (native runs only) | The folder the rclone exporter writes into, the AIM under test's config folder (for the tools lookup) and the fake devices folder the smoke plugs its one-clip card into. `preflight:native` sets them; the image run sets none. |
| `AIM_E2E_PORT` | `docker-compose.e2e.yml` | The host port the stack publishes; `0` picks a free one |
| `AIM_E2E_NIGHTLY` | Cypress e2e | `1` runs the nightly specs, and only those |
| `CYPRESS_A11Y_SHOTS` | the a11y specs | `1` takes the visual pass's screenshots and measurements as well |
| `AIM_E2E_IMMICH_URL`, `AIM_E2E_NTFY_URL` | the Immich spec | Where Cypress reaches Immich and ntfy; by default the ports the Immich compose file publishes |
| `AIM_E2E_IMMICH_PORT`, `AIM_E2E_NTFY_PORT` | `docker-compose.e2e.immich.yml` | Those host ports, `2283` and `2586` by default |
| `AIM_E2E_ROOT`, `AIM_E2E_ALIAS` | the e2e compose files | On Jenkins: the checkout's path as the Docker host sees it, and the stack's name on the agent's network |
| `AIM_LOOP_SKIP` | `preflight:loop`, the loop suite | Filesystems to leave out (`exfat`, `vfat`, `ntfs`, `hfsplus`), such as `exfat,ntfs`. Never on CI. |
| `AIM_LOOP_CONTAINER` | the loop suite | Set by `preflight:loop` inside its container; the suite runs only there |
| `AIM_LOOP_LOCK_DIR`, `AIM_LOOP_LOCK_WAIT_S` | `scripts/with-loop-lock.sh` | The folder of the lock file and the wait for it in seconds (default 1200). For the script's own tests. |
| `PREFLIGHT_IMAGE` | `preflight:linux` | The image to run in; `node:24-bookworm-slim` by default. `preflight:lane` always uses its own image. |
| `AIM_GATE_LABEL` | `preflight:linux` | Set by `scripts/sdd/gate.mjs`: the container gets the label `aim-gate=<value>` so the gate can remove it |
| `GPHOTO2_FIXTURE_DIR`, `GPHOTO2_STATE_FILE`, `GPHOTO2_BUSY`, `GPHOTO2_MODEL`, `GPHOTO2_MAKER`, `GPHOTO2_LISTED`, `GPHOTO2_PORT`, `GPHOTO2_SERIAL`, `GPHOTO2_DELAY` | the fake `gphoto2` | The camera's storage folder and, for the e2e stack, the state file that switches it at run time; the others set its identity, a busy state and a per-file delay (the fake's header describes each) |

The variables the app itself reads, `AIM_TEST_HOOKS` and `AIM_FAKE_DEVICES` among them, are in the
README's [environment reference](../README.md#environment-reference).
