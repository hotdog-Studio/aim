# Testing AIM

AIM is tested in four layers. Vitest runs the unit and integration tests, one config across
`packages/core`, `apps/worker`, `apps/web` and `apps/desktop`. Cypress runs the component tests and the end-to-end
tests, which drive the built Docker image through a browser. Every push runs all four without
hardware, using fake devices and fixture cards. Two more stages put the real tools behind those
fakes to work: the real-tool lane runs the suites that need rclone, restic, ffmpeg and the rest in
a cached image, and the loop stage mounts card images as loop devices on an agent that allows
privileged containers. A nightly job adds a real Immich server and a card plugged in as a loop device.

| Layer | Tool | Where | Covers |
| --- | --- | --- | --- |
| Unit | Vitest | `*.test.ts` beside the code | Pure logic: layout tokens, `lsblk` parsing, dedupe keys, settings schemas, Immich response mapping |
| Integration | Vitest, a real SQLite file, temp dirs | `*.test.ts` beside the code | The importer, exporters, migrations and queries, the worker's HTTP API and events, the web's route handlers |
| Component | Cypress component testing | `apps/web/src/**/*.cy.tsx` | Client components in isolation, with props, intercepted requests and a fake event stream |
| End to end | Cypress against the built image | `apps/web/cypress/e2e/*.cy.ts` | Whole flows through the browser: first run, imports, re-inserts, layouts, retries, cancels, settings, browser uploads, a fake camera, phone width |

The container's supervisor, `scripts/start.mjs`, and the other scripts under `scripts/` have their own
`node:test` suites (`scripts/*.test.mjs`), run by `corepack pnpm test:scripts`.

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
corepack pnpm test:scripts                                      # the scripts' node:test suites, the state-fetch check among them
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
  (`kept (not at every destination)`).
- Database tests use a fresh SQLite file in a temp dir, or `:memory:`, with the real migrations.
- **A case that starts a real child process or runs a real tool carries its own budget.** Vitest's default is 5 s, and under the whole suite's load such cases (a kill wait, a cold PowerShell process list, exiftool, libvips, the HEIF decoder, dnglab) can time out. The rule: a case that starts a child or runs one of those tools and took over 500 ms in a measured run gets an explicit budget (the `}, N); // why` closer of the case, or `{ timeout: N }` on a `describe` whose cases all qualify) of at least ten times its slowest measured time and never under 15 s. A case's own budget wins over its describe's, and `hookTimeout` is 10 s. The budgets answer load: no assertion or inner timeout depends on them.
- **No test asserts how long something took, and the scripts' waits have no deadline of their own.** A test asserts the structure (what was called, what came back, in what order) and lets the runner's timeout end a hang: a case that waits sets `{ timeout }`. In `scripts/*.test.mjs` a wait goes through `scripts/test-polls.mjs` (`pollsForFile`: `poll(<name>, <check>, <ms>)`), which gives each wait a name and has no deadline; a wait still going when the file's cases are over is said on stderr (`still waiting for <name> when the file's cases ended`) and stopped. The one lower bound that stays is `start.test.mjs`'s.
- `apps/worker/test/harness.ts` starts a whole worker in the test process, on a free port, with a
  temp config dir and fixture cards as fake devices, and drives it over HTTP. The rclone rc API gets a free loopback port too, given as a function
  (`rcloneAddr`) that the worker's rcd asks when it starts and asks again, once, when that port was taken in between.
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
  **What none of this proves** is what a real camera, phone or driver says: the helper's busy and gone codes are from documentation, not observed, and a camera's PTP/IP answers are what the stand-in was written to give. That proof is a person with a real device, listed under [The desktop app](#the-desktop-app).

### Lint, and the checks in `test:scripts`

`corepack pnpm lint` carries the Sonar rules that have failed quality gates as errors, so an implementer meets them in their own
run and not at the end of a gate: cognitive complexity above 15 (S3776), a nested conditional expression (S3358), a nested
template literal (S4624), a mutating `.sort()` or `.reverse()` on a value used again (S4043), a bare command name passed to a
process call (S4036), a shell string (S4721), a redundant `| undefined` on an optional property (S4782), a boolean parameter that picks which of two actions a function takes (S2301: give each action a function of its own), a promise inside a `try` that is neither awaited nor `.catch`ed (S4822: keep the `try` for one synchronous call, or `await` inside it; `.then(a, b)` does not count), regular expressions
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
`lint` takes up to a minute. These are errors: a string with escaped backslashes (a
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
passes `lint`, and Sonar flags it. Write `loaded?.url !== url` when `url` cannot be `undefined`, so a missing `loaded` still takes the early return.
`corepack pnpm lint` and `lint:report` start ESLint as `node --max-old-space-size=4096 node_modules/eslint/bin/eslint.js`: the type-reading
`@typescript-eslint/no-floating-promises` needs more than the 2 GB heap a Linux container's Node allows by default, and without the bound `eslint .` aborts with a V8
out-of-memory (exit 134), as `preflight:linux` found. The bound is a ceiling, not a reservation; a machine with under about 4 GB
free could swap. `scripts/lint-script.test.mjs` pins it (and that no inline environment variable carries it, so it is the same in cmd, PowerShell and sh). Lint the merged
head before a gate starts: a rule added on one branch fails the files written on another, and that same gate found a `String.raw` error from a branch that
predated the rule.
The Sonar analyzer's Node.js heap is set the same way, in `sonar-project.properties` (`sonar.javascript.node.maxspace`). On a machine with little memory, keep the analysis from running beside other heavy work.
`scripts/lint-rules.test.mjs` pins each rule with a failing and an allowed sample. It sets `TSESTREE_SINGLE_RUN=false` for its own process: with
`CI=true` (Jenkins sets it) typescript-eslint takes the process for a single command-line run and builds its programs from the files on disk, so a
sample linted at the path of an existing file reports that file's own text, not the sample. `corepack pnpm lint` itself is such a run and keeps the inference.

`corepack pnpm test:scripts` also runs a check over the tracked sources:

- `scripts/check-state-fetches.mjs` fails on a component spec that counts the page's `/api/state` requests (it intercepts
  `/api/state` under an alias and reads `cy.get('@alias.all')`) without calling `holdStateFetches()`. The check is per file.

It lists files with `git ls-files`, or walks the folder where there is no `.git` (the archive tree of `preflight:linux`).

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

The test runner and its coverage tool are vitest 4. Coverage is measured over every source file of `packages/core/src`, `apps/worker/src`, `apps/web/src` and `apps/desktop/src`, whether a test loads it or not (a file no test loads counts at 0 %), less tests, specs, the Cypress component specs, declaration files and a dot folder inside a tree. vitest 4 has no `coverage.all`, so `vitest.config.ts` names the trees in `coverage.include` (`apps/desktop/src` is also in `sonar.sources` and `sonar.tests`, and `scripts/workspace-packages.test.mjs` fails when a package's source folder is in one of those lists and not another). The patterns start at the repository root, so nothing outside the trees is measured. `test:coverage` runs the web project alone and measures `apps/web/src/server` the same way, so a server file no test loads counts against the 80 % rule there exactly as in `test:ci`.

vitest's own "All files" line also counts the web's components and hooks, which SonarQube leaves out, so it is not the SonarQube figure; compare percentages, not line totals.

On Windows start either command from `C:\`, not `c:\`: a program that starts node itself with a lower-case drive letter (an editor's test runner can) makes vitest lose the hits of every loaded file, and the 80 % rule then fails at 0 %. PowerShell and Git Bash both start node from `C:\`, so the commands, the gates and Jenkins are not affected.

### Tests that skip on some machines

- POSIX-only tests (file modes, the execute bit, file symlinks, the supervisor's signal handling, `sh`, the fake `gphoto2`, `with-loop-lock.sh`) skip on
  Windows, each with its reason in its title (in its skip string, in a node:test file) and a Windows twin where one can exist; [Platform skips, counted](#platform-skips-counted) lists every skip.
  The mountpoint cases and the folder-link cases run on both machines (a folder junction stands in for a link to a folder on Windows and needs no privilege; a link to a
  file needs Developer Mode or administrator rights, so `walk.test.ts` skips that one case at run time where the account may not make one). The cases in `sys.test.ts` that start real processes and kill their tree with signals also skip on Windows
  (`endTree`'s ladder to the children and grandchildren, and a `run` whose tool already exited and left a grandchild holding its pipes); the cases that read the process table through its seam
  (`/proc`, the `ps` fallback, neither) and the Windows branch of `endTree` (through an injected process list and `taskkill`) run on both machines.
- **A CI controller is a third environment for `test:scripts`.** It can run as root in a Linux container with few system programs. So a case that needs an unprivileged user skips under uid 0 and says why in its skip string, and a suite that runs a real system program (`tools-unpack-real.test.mjs`: tar, gzip, bzip2, dpkg-deb) looks it up first and skips naming the program when it is not found. These skips sit on entries that are already on the list (`posix-modes`, `posix-archive-tools`); the lane image runs the same cases with every program present.
- **A test or script never listens beyond loopback** (`scripts/listen-guard.test.mjs` refuses a `.listen(` in a tracked source without a written `127.x.y.z` or `::1` host, with a table of named exceptions): on Windows a program with no firewall rule that does so raises the "Windows Security" question, which stays on the Jenkins agent's shared desktop ([the lane's runs](#the-desktop-app)). The few cases that need a real wildcard holder (`apps/desktop/src/free-port.test.ts`: a program on `0.0.0.0` or on Node's dual-stack default is seen as taken) run only with `AIM_TEST_WILDCARD_LISTEN=1` (set by hand, on a machine whose `node.exe` has a firewall rule; the local gate and the Jenkins lane never set it) and are skipped otherwise, with the reason in their titles. They are not platform skips: they are not in [Platform skips, counted](#platform-skips-counted).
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
  committed). `apps/worker/src/transforms/exit-check.lane.test.ts` is the 1.14 exit check: it builds one card
  (an HEVC clip, an AVCHD clip, a Motion-JPEG AVI, a 3DS MPO, an iPhone-style HEIC, an exposure bracket, an overlapping
  sequence, a focus bracket, 30 interval frames and a PNG), enables all ten built-in transforms once, runs one job through a
  real worker and asserts each variant comes out exactly once with every original kept. Its title says which tools are
  missing when the whole block skips, and it prints the time each transform took. The lane has no RAW (no tool can make one),
  so the dng transform runs with nothing to convert and the HDR runs on the JPEG bracket alone.
  `test/helpers/heic-patch.ts` adds an item property (a rotation, a colour description, an ICC profile) to a finished HEIC,
  which `heif-enc` cannot write. The HEIC lane suite (`heif.lane.test.ts`) has two parts, both about the one decoder there is: a describe for the built-in decoder, which runs on both machines over the four small HEIC files in `test/fixtures/heic/` (made with the Windows HEIF encoder by `wic-encode.ps1`, which is why they are committed: an exception to the rule that media is generated, because no tool on Windows can make them; every tag in them is made up) and their variants (the patch adds a rotation, a mirror, a grid's colour description, an ICC profile), with the decoded picture judged against the known source picture, not against another decoder; and a describe over the files `heif-enc` makes, which needs `heif-enc` (the lane image still installs `libheif-examples` for this one purpose) and so runs on Linux, and judges a real 10-bit file against the known source scene, with limits set from a measurement run in the Linux lane image (the mean difference came out 1.12 of 255 and the worst quarter 1.0; the limits are 2.5 and 3, so a wrong colour matrix, which costs 5 to 30 in a quarter on these colours, still fails), and shows that a PQ and an HLG file give the same pixels, which is why they pass through. There is no libheif program to compare with any more. `heif-wasm.test.ts` fails if that 10-bit case is dropped or loses its two assertions (unless the decoder refuses bit depths above 8), because it is the only evidence for the 10-bit case. The test that cuts a grid file short and expects a refusal is what fails when `libheif-js` is bumped to a release whose internals differ.
- The Restic exporter's suites skip where `restic` is missing: `apps/worker/src/exporters/restic.lane.test.ts` (a local repository in a
  temp folder: one snapshot per job with every file `done`, a second job that skips them, the tags and the card as host, a
  later job of other files finding the earlier snapshot as its parent, a wrong password, `init_if_missing`) and the exporter
  contract in `restic.contract.test.ts`. `restic.test.ts` (arguments, JSON parsing, the environment, `validate()`) needs no
  binary and runs everywhere. The lane installs the release the `Dockerfile` pins and fails loudly without it.
- The loop-device suite skips everywhere except inside its own container (see
  [Loop devices](#the-preflights)).

The real-tool lane ([below](#the-preflights)) runs the suites that skip for a missing tool, and fails instead of
skipping when a tool is missing. `corepack pnpm preflight:linux` runs them as well, among everything else.

### Platform skips, counted

A test that does not run on one of the two machines for a platform reason is one of three things: a Windows twin that proves the same behaviour by
the Windows means, a case run through an injected platform on both machines, or a skip that stays and says why in its title (vitest prints no
skip reason; node:test prints its `skip` string, which says it the same way). The list is `scripts/platform-skips.json` (file, title, group, how many cases the skip covers); the groups
and their reasons are in the same file. `scripts/platform-skips.test.mjs` (in `test:scripts`) reads the test sources, finds every platform skip and fails when one is
not on the list, when a listed one is gone or renamed, when a vitest title that must carry its reason does not, and when this table differs from the list: each group's
skips and cases, the "N cases in M places" figures (a skip counts as one place) and the two per-machine case totals below are compared; the case count of a skip on a `describe` is also compared with the tests the file holds under it (found by indent; not where the describe has an `.each`, a template-literal title or a loop that makes tests: the list holds what its writer counted there). It reads
sources only, so it gives the same answer on Windows and on Linux. `node scripts/platform-skips.mjs` prints what it finds.

**A list that is pinned is refreshed in the change that moves it.** A change that adds, removes or renames a platform skip edits `scripts/platform-skips.json` and this table in the same
commit, and when two branches each change the list, the merge that joins them runs `test:scripts` again and refreshes it before it goes anywhere: a count that was right on each branch is wrong on
the merged head. A skip that is keyed by its title fails the pin when its site is renamed or removed, until the list is updated, which is meant. The real-tool lane's guards used to have a group of their own (the Windows half of the reference-tool cases of `ascmhl.test.ts` and `folder.test.ts`, and of the Immich suite): those
run on Windows now, the group and the `fs-probe` one are gone, and no real-tool suite skips itself on Windows except through the allow-lists below.

| group | skips | cases | skipped on | why |
|---|---|---|---|---|
| `posix-modes` | 20 | 30 | Windows | mode bits (chmod 000/555, the execute bit); an ACL deny or a real access list is the Windows twin where the product does the real operation. The superuser ignores the write bits, so the cases that need an unprivileged user also skip on a Linux machine whose account is root, such as the Jenkins controller's container (they are written as `it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)`, as in `apps/worker/src/sources/walk.test.ts`, `write-test.test.ts` and `drop.test.ts`); they run in the lane image as the user `node` and in the gate's Linux half (a skip on the controller is not counted in "skipped on" below, which is about the two machines of the gate) |
| `posix-processes` | 19 | 33 | Windows | sh, /proc, process groups, a grandchild holding its parent's pipes, the descriptors a tool the worker starts holds (no socket above its stdio and none of the worker's, `apps/worker/src/sys-ipc.test.ts`), the shell's reads of its own process's /proc files (`apps/desktop/src/proc-linux.test.ts`; the same readers run on made-up files on both machines), the start of the new AppImage after an update, whose grandchild must hold none of the descriptors its parent inherited without close-on-exec (`apps/desktop/src/update-spawn.real.test.ts`; the same rules run on a made-up descriptor table on both machines), and the port holder's reads of the real /proc and of real listening sockets, which signal nothing (`apps/desktop/src/port-holder-linux.real.test.ts`; the same rules run on made-up tables on both machines), the smoke's reads of the real /proc (`scripts/app-inspect.test.mjs`; the same rules run on made-up files on both machines), the smoke that ends by itself while a read of a FIFO with no writer stays blocked in its tree listing's own program (`scripts/preflight-app.test.mjs`; the listing's program runs over made-up files on both machines), the smoke's fake programs run by sh (`scripts/app-linux.test.mjs`), the smoke's own process reads of this test's process (`scripts/preflight-app-linux.test.mjs`), and the camera holder search's read of the real /proc for this test process's own open file (`apps/worker/src/sources/camera/usb-access-linux.test.ts`; the same rules run on a made-up /proc on both machines); the Windows twin kills a real tree with taskkill |
| `posix-shell` | 5 | 47 | Windows | `#!/bin/sh` files: shell hooks (Node `.mjs` twins on both machines), the fake `gphoto2`, `with-loop-lock.sh`, the stand-in programs of a fetched Linux folder run by the worker's real resolver and spawn (`tools-run-settings-real.test.mjs`), and the built check program of the AppImage's "runs anywhere" proof run over a made-up server folder of such programs, with ExifTool on the machine's own Perl standing in for the shipped one (`appimage-anywhere.test.mjs`; the verdict, the arguments and the build run on both machines) |
| `posix-fs` | 11 | 33 | Windows | ENAMETOOLONG at ext4, a file symlink, a folder named with `:` or `?`; a Linux build folder's tool links (`build-app.test.mjs`: real relative links, made after the files, never through a link; the rule itself runs on both machines over a made-up tree; `tool-links-parity.test.mjs` feeds the same real links to the fetch and to the build and requires one verdict; and the write bits of the group and of others: the build's last step that clears them and the walks that refuse them, in `build-app.test.mjs`, the same rules over a fake file system on both machines) |
| `posix-signals` | 7 | 7 | Windows | SIGTERM and SIGINT to a supervisor; the Windows stops are tested in `start-stop`, `start-console`, `start-job` |
| `posix-no-op` | 1 | 1 | Windows | a script that does nothing off Windows |
| `posix-archive-tools` | 5 | 22 | Windows | the system's real `tar`, `gzip`, `bzip2` and `dpkg-deb` (by absolute path in `/usr/bin`) on real archives the case builds with them: the Linux kinds of `tools:fetch`; the same code runs against fakes on both machines. A Linux machine that lacks one of the programs a suite needs also skips that suite, naming the program, and never starts one it did not find: the Jenkins controller's container has no `bzip2` and no `ar`, so the real-bzip2 case skips there (`this machine has no bzip2 in /usr/local/bin, /usr/bin, /bin (the lane image has it)`), while the two hand-made-package cases write their own ar archive and run without `ar`; the lane image has the programs and runs every suite |
| `linux-real-elf` | 1 | 1 | Windows | the machine's own Node program, an ELF file only on Linux, read by `scripts/elf-needs.mjs` and compared with `readelf -V`; the reader's rules run on both machines over ELF files written byte by byte |
| `linux-real-lsblk` | 1 | 1 | Windows | the machine's own `lsblk` and its real folders, through the Linux card lister; `lsblk` is a Linux program, and every rule of the lister runs on both machines over the recorded and written answers in `test/fixtures/lsblk` |
| `linux-real-udisks` | 1 | 1 | Windows and every build stage | the machine's own `udisksctl` for a device node that does not exist, through the Linux card lister; `udisksctl` is a Linux program and no build stage has udisks (the lane image has none, and the Linux desktop stage runs only the desktop check), so the case runs where a person runs it, on a Linux machine that has `udisksctl`, and every outcome of the mount and the unmount runs on both machines over written answers in `apps/worker/src/sources/udisks.test.ts` |
| `symlink-privilege` | 2 | 1 | Windows | a runtime skip where the account may not make a link (a file symlink needs Developer Mode or administrator rights); the junction cases run everywhere |
| `windows-real-os` | 21 | 40 | Linux | real icacls and access lists (the twins skip, with the reason in their title, where the temp folder keeps no access lists), PATHEXT, taskkill trees, PowerShell's real process list and `taskkill` of a real child under a folder with a space and a non-ASCII letter (`ci-desktop.test.mjs`, six cases; since `1.19.23` they judge the real list as a cut-off step's orphan, so they pass inside a Jenkins step too), AutoHotkey v2 loading the install check's script with `/Validate` (`install-check-load.test.mjs`), the read of another process's environment and command line through its PEB (`app-inspect.test.mjs`), console events, the job object; the injected-platform tests of the same code run on both |
| `windows-real-helper` | 6 | 57 | Linux | the real `aim-helper.exe` (needs Windows and the in-box C# compiler); the fake helper runs on both |
| `root` | 5 | 15 | neither | the locked half of `read-only.test.ts` as root (the Linux lane runs as the node user) |
| `fixture-gap` | 2 | 2 | neither | not a platform skip: the transformer contract skips when a fixture lacks something |
| `skip-reason-helper` | 6 | 0 | neither | not a skip: an early return whose answer a suite skips on (`realHelperSkipReason()`, `aclsOnTemp()`), the `beforeAll` of a real-helper suite that returns when the suite is skipped, and `loopSuiteEnabled()` |

Skipped on Windows: **177** cases in 73 places. Skipped on Linux: **98** cases in 28 places.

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
skips (`!HAS_RCLONE`, `!referenceTool`, no C# compiler) and the loop suite are not platform skips and are not on it; the real-tool lane's allow-list (`scripts/lane-suites.mjs`) and `junit-skips.mjs` own them. A root or missing-program condition that is composed onto a platform skip (`tools-unpack-real.test.mjs`'s `NOT_LINUX || lacking(...)`, a root check after a platform test) is counted only through that platform skip, on the entry that is on the list (the controller's skips of them are in [Tests that skip on some machines](#tests-that-skip-on-some-machines)); the same condition on its own would not be on the list.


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

- A spec that asserts a sentence which the screen-reader status region also holds reads it from the element that should hold it (`[data-files-tree]`, say; it is on the tree's `ul`, with no wrapper, and a folder's count reads `A/ 3` with a text space): `cy.contains` finds the status region first, so a sentence that had been replaced in the visible element passed. For the same reason a spec reads the Files tab's `[data-files-loading]` live region, not `cy.contains('Loading…')`, which also matches the hidden "Loading…" of a closed row's details; the ejected card has an axe check, and the tab's rows carry `aria-busy` while a page loads. A spec that says WHAT the page asked for waits for it: `aftersAre(...)` and `pagesAre(...)` in `HideSkipped.cy.tsx` are `cy.get('@x.all').should(...)`, retried until the list matches, because a request reaches the alias list only after a trip through Cypress's proxy and a one-time read of it right after the tiles appeared was final (a gate failed that way: 2 of 12 runs with the change, 0 of 12 before it); only a negative ("not asked") stays a snapshot. The same spec also asserts what the PAGE sent: it spies `window.fetch` before every mount (alias `fetch`), `sentAre(...)`, `sentCountIs(...)` and `pagesAre(...)` read the page's own calls, and a failure prints both sides ("the page sent N request(s) to <path>: <queries>; the proxy listed M: <queries>", and "a duplicate at the harness, not the product" when the proxy listed more than the page sent), so a duplicate seen only by the proxy cannot fail the product assertion and a real one (the page sent two) fails with both numbers. The cases titled "exactly", "once", "none" or "no further" end with an upper bound (a page-side count after the state that ends the sequence), and a held request is chosen by what it asks for (`page=2`, `status=imported`), not by its place in the order, because a late request of the test before took that place once (the case "sends nothing for the list still drawn" never loaded). 20 runs of the whole spec on the fix: 20 x 114/114.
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
status line there and the job to finish while on `/jobs`.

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
mtime and bytes and reads as a rename of it, which a drop scan counts as already imported and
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

`20-settings-file.cy.ts` copies a set-up from one AIM to another through a settings file. The stack is one machine, so "another AIM" is the same
stack after `cy.resetAim()`. The spec sets up a Folder destination, a webhook destination with a bearer token and a card (seeded, with a nickname and
rules that name both destinations); the hook's address carries a token of its own in its path and query, so it works as a password. The spec then saves two files from the Settings page, one without keys and one locked with a password, and takes each from
Cypress's downloads folder (`cy.task('takeDownload')` waits for a `.json` file there that parses (one still being written is waited for), answers its name and text, and removes it, so a second download of the same
day is found whatever name the browser gives it). The plain file holds neither the token nor the hook's address, and names the fields it left out (`left_out` is `hook: ['url', 'token']`); the locked one has only its head in the clear and its
sealed parts. After a reset the plain file is chosen in the Load window (`selectFile` on its hidden input): both destinations and the card come in as `new`, nothing
is stored while the window only lists them, the hook's address and the token are typed into the two boxes the list offers (the item can be ticked once its required box holds something, and the spec ticks it), and the stored token reads back masked (`••••` and its last four characters) with the address as typed and the card's nickname and rules. After another reset the locked file asks for its password; a wrong one leaves the window on its question with its message and stores
nothing, and the right one shows no key box, neither for the token nor for the address, and brings both back from the file. The desktop window's own half of the save (the Save dialog)
is not a browser's, so it has its own tests: see [the desktop app](#the-desktop-app).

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
- A Linux box that ran the lane before the drop folder came may still have that
  root-owned `./e2e`, where `mkdir -p e2e/drop` fails: `sudo rm -rf e2e` once, and the runners make
  it again as you.
- Specs read the exported files through `cy.task` (`apps/web/cypress/tasks.ts`), with paths under
  `e2e/` relative to the repository root.

### Accessibility

The specs in `apps/web/cypress/e2e/a11y/` run axe-core's WCAG 2.1 A and AA rules on every page and
state, at 1280×800 and 375×812, light and dark, and walk each page with the Tab key; they are
ordinary end-to-end specs, so the lane above runs them; `upload.cy.ts` covers the upload panel and
an upload's row, `dashboard.cy.ts` a drop folder's row, and `notifications.cy.ts` the Notifications
page empty, with an unread entry and with it read; the bell is a Tab stop in every page's top bar. The Tab walk judges a focused control that is only partly scrolled into view by its visible part (WCAG 2.4.11, not entirely hidden); one wholly off screen, covered or hidden still fails.
A check waits for the page's `<title>` before axe runs: `checkA11y` (`apps/web/cypress/support/a11y.ts`) first requires a non-empty `document.title`, retrying up to the command timeout
and failing there, naming WCAG 2.4.2, when none ever comes. One e2e run once saw `document-title` fail on `/notifications` after a client-side navigation, with the content
rendered and no `<title>` yet; it was not reproduced in 25 idle runs and about 100 loaded navigations. The probable mechanism, from `next/dist/client/components/app-router.js`, is
that Next re-keys its head on a client-side navigation and renders the title a pass after the content; a gap on a hard load is not excluded. (After such a navigation the
document holds two `<title>` elements with the same text; axe counts the first.)
`contrast.cy.tsx` among the component tests measures every colour pair the UI uses. With
`CYPRESS_A11Y_SHOTS=1` and `--browser chrome` the same specs take the visual pass's screenshots and
measurements into `apps/web/cypress/screenshots/`.
[accessibility.md](accessibility.md) has what is checked, how to add a page, the visual pass's
findings, the known exceptions and the measured ratios.


## The desktop app

The desktop apps' shell (`apps/desktop`, one shell for Windows and Linux) is tested by the `desktop` Vitest project, which runs with
fake Electron objects and fake clocks, and by `corepack pnpm preflight:app`, which starts the app for real with a throw-away profile and fake devices, runs the smoke
against its server, quits it, kills it during an encode and starts it again. On Windows it builds the unpacked app first. On Linux it builds nothing and is given the
built AppImage (`node scripts/preflight-app.mjs --appimage=<file> --expect-sandbox=on|off`).

**Windows.** `scripts/install-check.mjs` runs the installer itself on a Windows test machine with a real desktop: a
new install, an upgrade over a running app, and an uninstall, and two update rounds. In each of them the app is started with a release feed served on the machine's own loopback that offers the installer as the next patch (the feed serves the update file the packager wrote beside the installer, with only its version and the installer's name changed, and refuses to start if that file does not state the installer's hash),
and it updates itself: once with the app quitting once the update is ready and installing it silently (`silentUpdate`) and once with the test switch that makes the app stop and restart to install it
(`restartUpdate`). The restart round ends with one more step, "restartUpdate: the page answers": the page at `/api/health` on the port that `desktop.json` names must answer 200 with the build's version within 180 seconds of the restarted AIM's return. The whole install check is bounded at 207 minutes.

**Linux.** The AppImage build (`scripts/appimage-build.mjs`) runs, in containers with no network, the same smoke twice: once with Chromium's sandbox on, under the seccomp profile
`scripts/seccomp-userns.json` (it lets Chromium make the user namespace it needs; `--expect-sandbox=on`), and once with it off, under Docker's own profile, where the launcher turns the sandbox off
(`--expect-sandbox=off`, the first start only). In the smoke the AppImage runs with `APPIMAGE_EXTRACT_AND_RUN=1`, because a container has no FUSE, so each start first reads the whole file and walks the unpacked folder, and a busy disk can hold that for many seconds. The launch made while AIM quits meets the check's 4 GiB copy, so it runs the unpacked app's `AppRun` with the runtime's variables (`APPIMAGE`, `APPDIR`, `ARGV0` and `OWD`, read from the running shell's environment); every other start of the smoke uses the AppImage file. After a kill, `--quit` answers once the config folder's lock is free, and the server's own Node processes, which end a moment later, get 60 s after the answer, as the killed shell's Chromium children do. On the arm64 board, which has no desktop, the build starts the app once with `--headless-start` instead of the whole smoke. Before either, `scripts/elf-needs.mjs` fails the build when a program or
library inside the app needs a newer glibc or C++ library than Ubuntu 22.04 has, and `scripts/appimage-anywhere.mjs` starts the programs inside the AppImage in clean containers of six systems
(Ubuntu 22.04 and 24.04, Debian 12 and 13, Fedora and Arch on x64; three on arm64). `scripts/desktop-check-linux.mjs` starts the x64 AppImage on a real signed-in Linux desktop, the way a person does, in sixteen steps: first start, FUSE, the sandbox line, the tray, the menu entry and the start entry, a notification, a second launch, Quit, and the update round, where the AppImage updates itself from a release feed on the machine's own loopback (it serves the update file the packager wrote beside the AppImage, with only its version and the file's name changed, and answers a range request as GitHub does, so the update downloads the changed parts of the file first) and
the entries follow the new file name. The round needs electron-updater's own line that only the changed parts were downloaded (`Full: <size>, To download: <size> (<n>%)`) and fails on a line that it fell back to the whole file. The new file's mount is counted as the run's by what runs from it (a process under it whose environment names one of the run's files as `APPIMAGE` and the mount as `APPDIR`), so its shell and its servers are recorded, judged by the quit and ended by the clean-up; when an old AppImage's server outlives the old AIM, the failure names the processes that hold the read end of its keepalive pipe. That desktop is an Ubuntu 24.04, which refuses the sandbox to an AppImage, so the sandbox-off path of every platform build is checked there. The update round's waits are bounded by the largest time measured for each step plus a third, rounded up to the next 10 seconds, with a floor of 30 seconds and never less than a wait inside the step: ready 70 seconds, installed 30, restarted 100, entries 30 and quit 120; the check is bounded at 19 minutes (the checkout and the install before it have bounds of their own). When the run ends it removes the folders it made in the workspace: the downloads folder whenever nothing of the run is left alive, and its own folder after a run that passed every step (a failed run keeps it to be read). The Linux desktop agent and the Windows desktop agent share one small PC, so the desktop check and the Windows lane's app smoke, app build and install check take turns there (the one that has waited longest goes next), and a failed check prints how busy its machine was.

What only a person can check (the tray, notifications, the start entry, a firewall question, card readers and cameras) is tried by hand before a release. On Windows that list is short:

- install, upgrade over a running app, and uninstall;
- the tray, the window, closing the window and quitting during an import;
- "Start when I sign in" and "Open when a card is plugged in";
- a long import with the PC left alone ("Keep the computer awake during imports"): the PC does not go to sleep while it runs (the screen may turn off), and a sleep you ask for still happens;
- notifications and the unread icon;
- a card in a USB reader, a USB camera, a phone over USB, and a network camera of each maker you own;
- "Other devices" from a phone, including Windows' firewall question;
- Windows shut-down or sign-out during a copy (there is no orderly stop in the middle of a copy: a known limit).
- an update, once a newer release exists: the installed app finds it, downloads it and installs it after AIM's own stop, and starts again as the new version.

On Linux there are two sittings by hand, on the two kinds of machine no lane has: a Steam Deck and an Ubuntu 22.04 desktop. Neither needs a source checkout. Each step says what to do and what to see; write down any step that does not show what it says.

### Steam Deck, in Desktop mode

SteamOS is expected to allow Chromium's sandbox, so it should be on without any help, and the Deck's own card slot is a built-in slot that AIM treats with care. Use the Deck in Desktop mode (the Steam button, Power, **Switch to Desktop**), with its keyboard and a mouse, or over a remote desktop.

**Prepare.**

1. Take the x64 AppImage of the build (`AIM-<version>-linux-x86_64.AppImage`) from the build's files or from the release, with its `SHA256SUMS`, and copy it to the Deck.
2. Put it in a folder you can write to, for example `~/Applications` (create it), and keep the name it has.
3. In a terminal (Konsole): `chmod +x ~/Applications/AIM-<version>-linux-x86_64.AppImage`.
4. Have a USB card reader with two slots and two cards with photos or video in a `DCIM` folder (one FAT or exFAT, and one with a different system if you have it; a card with no camera folder is offered as "No camera folders" and its **Import** takes everything on it), a microSD card for the Deck's own slot, and a USB stills camera that can be set to PTP, or a phone set to file transfer. A webcam does not do: it is not a PTP or MTP device, and AIM does not list it.
5. After the first start (step 1 below), in Settings, Pipeline, add an exporter of the type **Folder** (its root starts as the default import folder, `~/Pictures/AIM`) and press Save: an import needs a destination, and a new install has none.
6. Before step 11, copy the older build's AppImage to a folder of its own, for example `~/aim-older`, and keep it there: step 11's update replaces the file in `~/Applications`, and step 12 needs the older file again (a build's files are in its archived files, the folder `aim-desktop/`).

**Steps.**

1. **First start.** Start the AppImage from the terminal (`~/Applications/AIM-<version>-linux-x86_64.AppImage`). See: a window titled AIM that says "Starting AIM…" and then shows AIM already signed in, with no password asked.
2. **The menu entry.** Open the application launcher (the Steam Deck's KDE menu) and look for **AIM**. See: an entry named AIM with AIM's icon, under Graphics.
3. **The sandbox line.** Open Settings, Desktop app. See: **no** line saying "Chromium's sandbox is off: this system does not let AIM use it." (On SteamOS the sandbox is on.) If the line is there, the launcher found the sandbox unusable: note the output of `unshare -Ur true` in a terminal.
4. **The tray.** See: an AIM icon in the system tray at the bottom right. Close the window with its close box. See: the window goes away, the icon stays and a notification says "AIM is still running" (it is shown the first time a close hides the window, so on a start with no earlier `desktop.json` it comes now). Open the icon's menu (right-click it) and choose **Open AIM**: the window comes back.
5. **Second launch and Quit.** Start the AppImage from the terminal again. See: the first window comes up, and the second command ends by itself. Then choose **Quit AIM** in the tray menu. See: AIM stops and the icon goes; `pgrep -fa AIM` shows nothing of it.
6. **Start at sign-in.** Start AIM, tick **Start when I sign in** in Settings, Desktop app, and check that `~/.config/autostart/io.github.hotdog-studio.aim.desktop` is there. Log out of the desktop session and in again (if the Deck comes back in Game Mode, switch to Desktop again). See: AIM is in the tray with no window (unless you ticked **Show the window at sign-in**).
7. **A USB card reader with two slots.** Plug in the reader with a card in each slot. See: both cards are offered. AIM imports a card that has camera folders by itself (automatic import is on); when the import of the first one is done and its badge reads **Imported**, press **Unmount** on it. See: the badge "Ejected — safe to remove" on that card, and the other slot's card still there and still listed. In a terminal, `lsblk -o NAME,FSTYPE,MOUNTPOINTS` shows the unmounted card's partition with no mount point and the other card's with one.
8. **Notifications.** AIM shows a desktop notification only while its window is not the one in front and in focus, and by default a card brings the window forward by itself, so set this up first. In Settings, Notifications, in the box **AIM**, tick **Card detected** (the default list holds no card event) and press Save. Switch **Open when a card is plugged in** off (the tray menu, or Settings, Desktop app). Close the window to the tray. Unplug the reader, then plug it in again with a card in a slot. See: a desktop notification that reads "<the card's name> detected", and AIM's window stays where it was. Switch **Open when a card is plugged in** on again afterwards.
9. **The Deck's own card slot.** Put a FAT or exFAT microSD card in the slot under the Deck. See: it is offered as a card. A microSD card formatted ext4 is **never** offered (the Deck's own slot is a built-in slot: AIM offers only FAT and exFAT cards there). Press **Unmount** on it when you have imported.
10. **A USB camera.** Plug in a USB stills camera set to PTP (or the camera's USB mode). See: it is offered, and an import from it runs. On the Deck whether your user may open the camera is still to learn: if AIM says something about a camera that is busy or that it may not open, copy the message ([Cameras on Linux](deploy.md#cameras-on-linux)) and what `ls -l /dev/bus/usb/<bus>/<device>` says. A camera that answers busy in the middle of the import (a USB 2.0 camera may, with "I/O in progress") is waited for, not failed: the files that landed stay, AIM pauses 1, 2, 4, 8 and 16 seconds and then 30 seconds each time, and asks for the files that are left, and it gives up only after 2 minutes in which no file landed. See: the import ends with every file, and when the camera was busy `~/.local/state/AIM/logs/aim.log` has lines like `ptp: camera <name>: busy while downloading; trying the <n> files left again in <s> s`. If it gives up, each file left reads `Download failed: the camera stayed busy for 2 minutes: <detail>`; copy that and the lines before it.
11. **An update.** Two ways to have an update to find. Use the first when a release of `main` is newer than the AIM that runs; before that, use the second.
    - **A newer release of `main`.** Nothing to set up: choose **Check for updates** in the tray (or Settings, Desktop app). Until a release of `main` has the Linux update file, **Check for updates** can only say that it could not read the release ("AIM could not check for updates: the release could not be read. AIM tries again later.") or that AIM is up to date: the second way is then the one to use.
    - **Two builds of the same branch**, an older one that you run and a newer one that is the update (a sprint branch makes no GitHub release for AIM to find, so the newer build is served from this machine). Put the newer build's `latest-linux.yml` and its x64 AppImage, both from that build's archived files (the folder `aim-desktop/`), together in a folder on this machine, for example `~/aim-feed`. In a terminal serve the folder on this computer only, and leave that terminal running: `cd ~/aim-feed && python3 -m http.server 8765 --bind 127.0.0.1` (SteamOS and Ubuntu normally have `python3`; if the command is not found, note that and serve the folder with any file server that listens on `127.0.0.1` only). Quit AIM, then start the older AppImage from another terminal with the address in front of the command: `AIM_UPDATE_FEED=http://127.0.0.1:8765/ ~/Applications/AIM-<older version>-linux-x86_64.AppImage`. See in `shell.log` (`~/.local/state/AIM/logs`) the line `aim: update: AIM_UPDATE_FEED: the release is looked for at http://127.0.0.1:8765`. AIM checks at its start, so the update may be offered by itself; otherwise choose **Check for updates** in the tray (or Settings, Desktop app).
    **With the second way**, this server answers a ranged request with the whole file, so the updater cannot download only the changed parts: `shell.log` says `aim: update: updater: error: Cannot download differentially, fallback to full download: …` and the whole file is downloaded. With this server that is expected and is not a failure; a release on GitHub answers ranges.
    In either way, see in this order: "Downloading AIM <version>: n%" (n goes up in tens), then "AIM <version> is ready." and a **Restart to update to AIM <version>** button. Press the button. See: "Getting AIM <version> ready…" for a moment (the new file is put next to the old one), then AIM stops, starts again and shows the new version in Settings, Desktop app; the file in `~/Applications` now carries the new version in its name, and the menu entry runs the new file.
12. **An update from the SD card.** Do step 11 again with an older AppImage kept on the Deck's SD card (it is mounted under `/run/media`): step 11 replaced the older file in `~/Applications`, so copy the one you kept in `~/aim-older` (Prepare, step 6) to the card, make it executable and start it from there. A card that Steam formatted in Game Mode is ext4, which runs files; a card formatted FAT or exFAT may not. If the file will not start from the card (the terminal says "Permission denied"), note that, and use a card formatted ext4. With the second way, the feed server of step 11 is still running; quit AIM and start the older file from the card with the same `AIM_UPDATE_FEED=…` in front.
    See, as in step 11, "Downloading…", then "AIM <version> is ready." and the **Restart to update to AIM <version>** button. The update is downloaded to the Deck's own disk, so when you press the button AIM has to copy the whole new file next to the old one on the card: See "Getting AIM <version> ready…" while it copies (note how many seconds it takes, and that the window keeps answering and KDE shows no "not responding" box), then AIM stops and starts again as in step 11, and the folder `.aim-update-copy` next to the AppImage on the card is gone afterwards. The update cache is empty of the download too: `ls -l ~/.cache/aim-updater/pending` shows no `.AppImage` file (the card is another disk than the cache, so the downloaded copy is removed once the new file is in place), and `~/.local/state/AIM/logs/shell.log` has `aim: update: removed the downloaded <version> from the update cache`. These come after the button is pressed: if the card has no room for a second copy of the file, "AIM could not update: the disk that holds the AppImage has no room for the new version. Your AIM stays as it is, and AIM tries again later." and nothing is changed; where the card or its folder cannot be written to, "AIM cannot replace its own file here." with **Get AIM <version>** instead of the button (that line comes instead, before any download, when the card was already read-only when the update was found). Note which of these you see. A third outcome comes from a card that can run files but cannot set the file's mode (FAT or exFAT): the copy next to the AppImage is refused, and you see "AIM could not update: AIM may not write next to its AppImage. Your AIM stays as it is, and AIM tries again later." with nothing changed. Note it, and repeat the step with a card formatted ext4.
13. **A long import, with the Deck left alone.** In Settings, Desktop app, **Keep the computer awake during imports** is on (its hint reads "The screen may still turn off."). In the Deck's Desktop mode set its sleep timer short (in System Settings, under Power Management: suspend after 5 minutes; the menu names differ between KDE versions; note what it was set to), then start an import that lasts longer than that (a card or a camera with several gigabytes of video, or a slow card) and leave the Deck alone: touch no key, no mouse, no touch screen. See: the Deck does not go to sleep while the import runs, and its journal shows no suspend in that time (`journalctl -b --since "<when the import started>" | grep "suspend requested"` prints nothing until the import has ended; when KDE's power manager put the Deck to sleep the journal line read "suspend requested from client ... org_kde_powerdevil"); the screen may turn off, and a touch wakes it with the import still going. `~/.local/state/AIM/logs/shell.log` says `keep awake: on while an import runs` when the import starts and `keep awake: off` when it ends. After the import, leave the Deck alone again: it sleeps on its timer as before. Then switch the setting off and repeat the import: the Deck may now sleep during it. Last, set the sleep timer back to what it was.


### An Ubuntu 22.04 machine

Ubuntu 22.04 is the oldest system the AppImage is built for, and it has no AppArmor restriction on the sandbox, so the sandbox is on. Use the desktop it comes with (GNOME, with Ubuntu's tray support), and also, once, a session with **no** tray, to see what closing the window does.

**Prepare.**

1. Take the x64 AppImage of the build and its `SHA256SUMS` as above, and keep it in `~/Applications`.
2. `chmod +x` it.
3. Have the same USB card reader with two slots and two cards with a `DCIM` folder, and a USB stills camera that can be set to PTP (not a webcam).
4. Install `fuse3` if `fusermount3` is not on the machine (`sudo apt install fuse3`); **do not install `libfuse2`**, AIM needs none. Without FUSE nothing opens when the file is started and the terminal says something about FUSE ([When it does not start, on Linux](deploy.md#when-it-does-not-start-on-linux)).
5. After the first start (step 1 below), in Settings, Pipeline, add an exporter of the type **Folder** and press Save: an import needs a destination, and a new install has none.

**Steps.**

1. **First start.** Start the AppImage from the file manager (a double click, after ticking "Allow executing file as program") or from a terminal. See: a window titled AIM that says "Starting AIM…" and then shows AIM signed in.
2. **The menu entry.** Open the Activities overview (or the menu) and search for AIM. See: an entry named AIM that starts it.
3. **The sandbox line.** Open Settings, Desktop app. See: **no** "Chromium's sandbox is off: this system does not let AIM use it." line; the sandbox is on. (Ubuntu 24.04's path, the sandbox off, is checked by every platform build on the shared Linux test desktop, so it is not a sitting here.)
4. **The tray, or none.** With a tray: closing the window hides it, a notification says "AIM is still running" (the first time only), and the icon's menu (right-click it) has Open AIM and Quit AIM. Without a tray (a session or a desktop that has none): closing the window quits AIM, and `shell.log` in `~/.local/state/AIM/logs` says `tray: no tray host on this desktop; closing the window quits AIM`.
5. **Second launch and Quit.** Start it again while it runs. See: the first window shows itself, and no second AIM starts. Quit (the tray's **Quit AIM**, or `<file> --quit`). See: nothing of AIM left (`pgrep -fa AIM`).
6. **Start at sign-in.** Tick **Start when I sign in**, sign out and in again. See: AIM starts with no window, and with a tray the icon is there.
7. **Notifications.** AIM shows a desktop notification only while its window is not the one in front and in focus, and by default a card brings the window forward by itself, so set this up first. In Settings, Notifications, in the box **AIM**, tick **Card detected** and press Save. Switch **Open when a card is plugged in** off (the tray menu, or Settings, Desktop app). Hide AIM's window: with a tray, close it; with no tray a close quits AIM, so cover it with another window instead (open the file manager over it). Plug in a card. See: a desktop notification that reads "<the card's name> detected", and AIM's window does not come forward. Switch **Open when a card is plugged in** on again afterwards.
8. **A USB card reader with two slots.** Plug in the reader with a card in each slot. See: both are offered. AIM imports a card that has camera folders by itself; when the first one's badge reads **Imported**, press **Unmount** on it. See: "Ejected — safe to remove", and the other slot's card stays listed; `lsblk -o NAME,FSTYPE,MOUNTPOINTS` in a terminal shows the other card still mounted.
9. **A USB camera.** Plug in the camera. See: it is offered and an import runs; if the desktop's own photo program or its file manager holds it, AIM asks the desktop to let go of that camera and tries again, and when something still holds it AIM names the program ([Cameras on Linux](deploy.md#cameras-on-linux)).
10. **An update.** As step 11 of the Steam Deck sitting, either way (the release of `main`, or the two builds with `python3 -m http.server` and `AIM_UPDATE_FEED`), and in the same order: downloading, "AIM <version> is ready." with the button, the press, "Getting AIM <version> ready…", then AIM stops and starts again. See also that the menu entry and (if ticked) the start entry now name the new file: look at `~/.local/share/applications/io.github.hotdog-studio.aim.desktop`. The update cache holds no AppImage afterwards (`ls -l ~/.cache/aim-updater/pending`): where the AppImage is on the same disk as the cache the downloaded file is moved into place, and where it is on another disk it is removed once the new file is in place.


## The preflights

A preflight is a local run of what Jenkins will run, from the same commands.

| Command | What it proves | Needs |
| --- | --- | --- |
| `corepack pnpm preflight` | The whole push pipeline passes here: lint, typecheck, `test:scripts`, `test:ci` with the coverage gate, `preflight:native`, `preflight:lane:native` (on Windows and on Linux, each with its own mode, and on Linux it needs the Linux tools fetched into `vendor/tools/linux-<arch>` first; a one-line no-op on another system), `preflight:app` (the desktop app, on Windows only here; the Linux AppImage's smoke runs inside the AppImage build, [below](#the-preflights), and on another system the command passes with one line), the component suite, `preflight:image`, the ESLint report and the SonarQube scan with its quality gate. About 20 minutes. | Docker, and `.env.sonar` (below) |
| `corepack pnpm preflight:native` | The native smoke: AIM built as a folder (`dist/aim`) starts on this machine, imports a card and an upload, encodes a clip and writes it with the rclone exporter, stops cleanly, and ends AIM outright with an encode running: on Windows nothing may be left, on native Linux a killed supervisor must leave nothing and a killed worker leaves its tools (reported, a known limit), and a proper stop leaves nothing on both ([below](#the-preflights)). About a minute and a half. It needs ffmpeg, ffprobe and rclone (it fails at once without them). It runs in `preflight` after `test:ci` and inside `preflight:linux`. | Node, corepack; network for the first build |
| `corepack pnpm preflight:image` | The image builds, the smoke test passes on it, and every push end-to-end spec passes against it. | Docker |
| `corepack pnpm preflight:linux` | The committed tree passes lint, typecheck, `test:scripts` and `test:ci` on Linux as an unprivileged user, so the POSIX-only tests run, and so do the rclone suites, against the rclone release the `Dockerfile` pins, the restic suites, against the restic release it pins (downloaded, checked against its SHA-256 and unpacked with `bzip2`), and the ASC MHL writer's cases against the reference `ascmhl` tool (a pinned PyPI release in a venv). It installs the same tools as `preflight:lane` (`scripts/lane-tools.mjs`). When that container has passed, `preflight:lane` runs after it (two passes, [below](#the-preflights)), so the real-tool suites on the tools fetched for Linux are part of this command. The command ends with the Docker lane's two passes; it builds no desktop app (the Linux AppImage is built and smoked by its own script, `scripts/appimage-build.mjs`, on the platform builds). | Docker |
| `corepack pnpm preflight:lane` | The worker's real-tool suites (`scripts/lane-suites.mjs`) pass in the lane image `aim-lane-test:<hash>` as an unprivileged user, against real rclone, restic, dnglab, ffmpeg, libheif, Hugin, enfuse, enblend, `ascmhl-debug` and the real `immich` CLI, run against the fake Immich served on a loopback port. It fails, never skips, when a tool is missing. It runs the suites twice in the one container: on the image's own tools, found on `PATH`, and on the tools `tools:fetch` put into the image, with the floor check and the resolver asked with `PATH` empty. | Docker |
| `corepack pnpm preflight:lane:native` | On Windows: the same real-tool suites as `preflight:lane` run on this PC, against the programs that `corepack pnpm tools:fetch` fetched ([Tools on Windows](deploy.md#tools-on-windows)) or that are in the tools folder or on `PATH`: a missing or wrong program stops it with one message before any suite runs, and the only skips it allows are the lane's own (cases that need real camera files) and cases that cannot exist on Windows ([below](#the-preflights)). On Linux it has a mode of its own, the Docker lane's second pass ([below](#the-preflights)): it runs against the folder `AIM_BUNDLED_TOOLS_DIR` names, else `vendor/tools/linux-<arch>` of the checkout, and a folder that is not there fails it (run `corepack pnpm tools:fetch`); on any other system it prints that it has nothing to do and exits 0. | Windows 10 or 11 and the fetched programs of that table, or Linux and the fetched Linux tools |
| `corepack pnpm preflight:app` | On Windows, and on Linux given an AppImage (`node scripts/preflight-app.mjs --appimage=<file> --expect-sandbox=on|off [--first-start-only]`, which `scripts/appimage-build.mjs` runs in its two containers: sandbox on under `scripts/seccomp-userns.json`, sandbox off under Docker's own profile with `--first-start-only`; on the arm64 board the build runs `--headless-start` instead); on Linux with no AppImage given, one line says it needs one and it passes. On Windows the desktop app's smoke: `build:desktop --dir` builds the unpacked app, which is copied to a folder with a space and a non-ASCII letter and started for real (Electron, AIM's own Node, the bundled tools) with a throw-away profile, the fake devices, the test hooks and a `PATH` that holds none of the tools; the shell reports what it saw, including a settings file that the Settings page saved through the window into the smoke's own folder with no dialog (`savedSettingsFile`: its name, `aim-settings-<date>.json`, and its size, more than 0 bytes), `scripts/smoke.mjs` runs against its server as a browser, the app is quit, killed during an encode and started again right after, once the killed AIM.exe is gone, run from a copy nothing may write to, restarted right after the kill and quit again, faced with an impostor on its port and with two leftover AIMs of its own (`--keep-logs` keeps the logs of a green run too). A red run keeps the server's `aim.log`, the shell's `shell.log`, the shell's files and the app's output in `dist/desktop-smoke-logs`; the Windows lane of a platform build archives that folder on the build page, and the first start's line lists the window's page events with their times. The Linux smoke does the same steps against the AppImage it is given, extracted and run under the run's own temp folder. | Windows 10 or 11, the fetched Node and tools, Electron's and the packager's files in their caches (or `--fetch`); on Linux, the built AppImage and the Linux recipe's container |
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


## How CI checks a change

The project's own CI runs the `Jenkinsfile` on every push to every branch: install, lint, typecheck, the script tests, the Vitest suites
with a coverage gate, the real-tool lane, the loop stage (where the agent allows it), the image build, the component and end-to-end
suites, and a static-analysis scan with a quality gate. A build of `main` also builds the Linux arm64 image, the Windows app and the two Linux AppImages on build agents of their platforms,
tags the release, and publishes the GitHub release ([versioning.md](versioning.md)). The CI is the maintainer's private
infrastructure; a contributor's pull request is checked by the same commands you run locally, so `corepack pnpm preflight`
(or at least `lint`, `typecheck`, `test:scripts` and `test:ci`) green on your machine is what the maintainer's CI will ask of it too.
The Jenkins settings the pipeline reads (registry, notification address, GitHub credential, switches) are described at the top of the `Jenkinsfile`.

## The local showcase

`corepack pnpm showcase` takes a screenshot of every state of every screen that a stack can produce, so a person can look through
the whole UI in one page. It is **local only**: it is not part of `preflight`, `preflight:linux`, `preflight:image` or any Jenkinsfile,
and has no Jenkins job (by the maintainer's rule it is never run on the CI). `scripts/showcase.test.mjs`, part of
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
reads "down" only after the page's 45-second silence bound (the worker's `ping` event every 15 seconds stops arriving), and the state takes about 50 seconds.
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
| `AIM_DESKTOP_SMOKE` | the desktop shell (`apps/desktop/src/smoke.ts`) | A file name. The shell writes what it observed of itself and its window there, as data, and, only then: it records the address of a link instead of opening it in the system's browser, it runs probes against its own two loopback servers in an in-memory session with a made-up secret, and it asks its page to try to leave its origin. It changes no file of the user's and says that it is on in a line starting `aim smoke:` on its standard error. Set by `preflight:app` and by nothing else (left set in a user's environment it makes the app open no link in the browser); blank counts as unset. [The stage](#the-desktop-app) says what it reads. |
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
| `AIM_GATE_LABEL` | `preflight:linux` | Set by the sprint gate: the container gets the label `aim-gate=<value>` so the gate can remove it |
| `GPHOTO2_FIXTURE_DIR`, `GPHOTO2_STATE_FILE`, `GPHOTO2_BUSY`, `GPHOTO2_MODEL`, `GPHOTO2_MAKER`, `GPHOTO2_LISTED`, `GPHOTO2_PORT`, `GPHOTO2_SERIAL`, `GPHOTO2_DELAY` | the fake `gphoto2` | The camera's storage folder and, for the e2e stack, the state file that switches it at run time; the others set its identity, a busy state and a per-file delay (the fake's header describes each) |

The variables the app itself reads, `AIM_TEST_HOOKS` and `AIM_FAKE_DEVICES` among them, are in the
README's [environment reference](../README.md#environment-reference).
