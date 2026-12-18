# Contributing to AIM

AIM is a small project with one maintainer, and a pull request is welcome. This page is how to get the code running, what to run before you
open one, and the conventions it is judged by. By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md); a security
problem goes through [SECURITY.md](SECURITY.md), not an issue. The code is released under the [MIT licence](LICENSE), and a contribution is
licensed the same way.

New to the code? [docs/architecture.md](docs/architecture.md) shows how the three packages fit together. For a bug or an idea, open an issue
first with the templates under "New issue"; for a small fix, go straight to a pull request.

## Prerequisites

- Node 24.2 or newer (`engines.node`; `.node-version` names the one the project uses).
- pnpm through corepack, at the version `package.json` pins. Every command here is spelled `corepack pnpm …`, so pnpm need not be on `PATH`.
- Docker, only for the image, the end-to-end tests, the real-tool lane and the loop suite (see "Tests and the lanes").
- On Linux, Perl for exiftool, which the fixture cards and the worker's date reading use.

```sh
git clone https://github.com/hotdog-Studio/aim.git
cd aim
corepack pnpm install
```

The install also downloads Cypress's binary.

## Run it locally

The repository is four packages in a pnpm workspace:

| Package | Path | What it is |
| --- | --- | --- |
| `@aim/core` | `packages/core` | Types, zod schemas, the SQLite schema and migrations, the layout engine; no side effects |
| `@aim/worker` | `apps/worker` | The long-running process: finds cards, imports, exports, notifies; a loopback API on `127.0.0.1:8001` |
| `@aim/web` | `apps/web` | The Next.js app: login, pages, the API the browser calls, a relay of the worker's event stream |
| `@aim/desktop` | `apps/desktop` | The Electron shell of the Windows desktop app (Windows only for now): window, tray, installer; it starts the same worker and web |

`corepack pnpm dev` (`scripts/dev.mjs`) starts the worker and the web app together, with no hardware and no Docker. Each process runs from its own package
folder, so do not give it relative paths: it sets three variables for you, unless you set them, all under `.aim/dev/` in the checkout (ignored by git):
`AIM_CONFIG_DIR` (`.aim/dev/config`, the database, settings and worker token), `AIM_FAKE_DEVICES` (`.aim/dev/devices`, where each subfolder is a plugged-in card) and
`AIM_ALLOWED_ROOTS` (`.aim/dev/import`, the folder the directory picker offers). If you set one yourself, use an absolute path.

```sh
node scripts/make-fixture-cards.mjs basic                      # a fake card, generated into test/fixtures/cards/
corepack pnpm dev                                              # web on http://localhost:3000, worker on 127.0.0.1:8001
cp -r test/fixtures/cards/basic .aim/dev/devices/basic         # "plug in" the card, from a second terminal
```

Open `http://localhost:3000`, create the login at `/setup`, and under Settings add a Folder destination whose root is the `.aim/dev/import` path that `dev` prints on its first
line; the card then imports into it. Delete the card's folder to unplug it. On Windows, copy the card's folder with Explorer or `Copy-Item -Recurse` instead of `cp -r`. [docs/operations.md](docs/operations.md#run-it-locally) has the full steps, and the other variables are in the
[README](README.md#environment-reference).

To run the real thing in a container, `docker compose up -d --build` as the README's quick start says.

## Tests and the lanes

AIM has four test layers, and a few lanes that put real tools behind the fakes. [docs/testing.md](docs/testing.md) is the full reference;
this is the part a contributor needs.

| Layer or lane | Command | Needs | What it proves |
| --- | --- | --- | --- |
| Unit and integration (Vitest) | `corepack pnpm test` | Node | Pure logic, the importer, exporters, the worker's HTTP API and the web's route handlers, against a real SQLite file and fixture cards |
| The scripts | `corepack pnpm test:scripts` | Node | The repo's own tooling: the supervisor, the release rules, the licence notices, the lint-rule samples |
| Component (Cypress) | `corepack pnpm cypress:component` | The Cypress binary | Each client component, with intercepted requests and a fake event stream, and the accessibility contrast checks |
| End to end (Cypress on the image) | `corepack pnpm preflight:image` | Docker | The built image with fake devices: first run, imports, re-inserts, uploads, a fake camera, phone width, axe |
| Real-tool lane | `corepack pnpm preflight:lane` | Docker | The suites that need rclone, restic, ffmpeg, Hugin, dnglab and the rest, in a cached image |
| Linux | `corepack pnpm preflight:linux` | Docker | Lint, typecheck, `test:scripts` and the whole Vitest suite as an unprivileged Linux user, so the POSIX-only and tool-dependent tests run |
| Native smoke (Windows or Linux) | `corepack pnpm preflight:native` | Node, ffmpeg, ffprobe and rclone | AIM built as a folder starts, imports, encodes a clip, writes it with the rclone exporter and stops; ended outright with an encode running it leaves nothing on Windows and, on native Linux, it reports what the killed AIM left behind (a known limit), and a proper stop leaves nothing on both |
| Native real-tool lane (Windows) | `corepack pnpm preflight:lane:native` | Windows 10 or 11 and `corepack pnpm tools:fetch` | The same real-tool suites as the lane above, run on the PC itself against the fetched programs; on any other system it prints that it has nothing to do |
| Loop devices | `corepack pnpm preflight:loop` | Docker that allows `--privileged` | The real card path (`lsblk`, `blockdev --setro`, `mount -o ro`) on exFAT, FAT32, NTFS and HFS+ images |

Run one file while you iterate: `corepack pnpm exec vitest run apps/worker/src/lsblk.test.ts` (add `--project core|worker|web` for a whole
project), and `corepack pnpm cypress:component --spec src/components/job/LogView.cy.tsx` for one component spec, relative to `apps/web`.

- Tests that need a tool (rclone, restic, ffmpeg, gphoto2) or POSIX features skip on a machine without it. A skip is not a pass: the lanes
  above are where those tests run, and the maintainer's CI runs them on every push.
- **Cameras have no real device behind any test.** The three camera sources are tested through stand-ins: a fake `gphoto2` script (`test/fixtures/bin/gphoto2`), the fake Windows helper with a `--wpd=<file>` script of devices (`apps/worker/test/fixtures/fake-win-helper.mjs`; the real helper runs only on Windows, against a machine with no device), and a PTP/IP "camera" written from the packet layouts that shares no code with the client
  (`apps/worker/test/fixtures/ptpip-responder.ts`). The camera rules are the camera core's and are tested with a fake transport (`apps/worker/src/sources/camera/core.test.ts`); a new transport adds only what is its own. What a stand-in proves, and what only a real camera or phone can, is in [docs/testing.md](docs/testing.md#the-desktop-app).
- **On Windows** the tools come from one command, run in the clone: `corepack pnpm tools:fetch` downloads ffmpeg, rclone, restic, dnglab and Hugin (and, for the tests, ASC MHL, which needs Python 3.11 or later) into `vendor\tools`, which git ignores. It needs network access, changes no `PATH` and asks for no administrator rights (whether Windows lets Hugin's installer unpack without them is known only for the development PC), and `--dry-run` shows what it would
  fetch without downloading anything. AIM and the native smoke find the programs there. Without them the real-tool suites skip, as on a Linux box without the tools. With them `corepack pnpm test` still skips those suites' real-tool cases, because the unit run uses no program from the fetched folder (so it stays quick and does not depend on how busy the PC is; a program of your own in the tools folder or on `PATH` is still found and started), and `corepack pnpm preflight:lane:native` runs them, once; `preflight:native` and `preflight:lane:native` stop at once and say what is missing. What the command does, and what it downloads and from whom, is in [docs/deploy.md](docs/deploy.md#tools-on-windows). The Immich CLI needs no fetch: it ships inside AIM. Which tests skip on Windows, and why, is counted in [docs/testing.md](docs/testing.md#platform-skips-counted).
- Mock only at the edges: system commands (`apps/worker/src/sys.ts`), the clock and `fetch`. Database tests use a real SQLite file with the real
  migrations. A test of timing drives an injected clock, never a real wait.
- A change that fixes a bug starts with a test that fails without the fix. A change that adds behaviour adds a test that exercises it
  through its public entry point.

## Before you open a pull request

Run these from the repository root; they are what the push pipeline starts with:

```sh
corepack pnpm lint
corepack pnpm -r --if-present typecheck      # the whole command: it includes the web app's Cypress tsconfig
corepack pnpm test
corepack pnpm test:scripts
```

If you touched a web component, also `corepack pnpm cypress:component`. If you changed the dependencies, regenerate the notices with
`node scripts/third-party.mjs --refresh` and commit `THIRD-PARTY-NOTICES.md` and `scripts/third-party-licenses.json` (`test:scripts` fails on a stale one or a missing licence).

`corepack pnpm preflight` is the whole push pipeline in one command (lint, typecheck, the scripts, the Vitest suite with coverage, the
component suite, the image and its end-to-end tests, then a SonarQube scan). The scan needs the maintainer's SonarQube server, so without
it that last step is the maintainer's to run; everything before it you can run yourself with Docker.

The pipeline, which the maintainer runs on Jenkins for every push (the `Jenkinsfile` at the root), is: install, lint, typecheck, Vitest with
coverage, the real-tool tests, the loop-device tests where the host allows privileged containers, the image build, the Cypress component and
end-to-end suites, the SonarQube analysis and its quality gate. The gate is "Clean as You Code": no new issue in the code a change touches,
new-code coverage of at least 80 % (counted from Vitest alone), and duplication of at most 3 %. Give new non-UI logic a Vitest test.

### Checklist

- [ ] The change does one thing, and the commit messages say what.
- [ ] `lint`, `typecheck`, `test` and `test:scripts` pass; a component change also passes `cypress:component`.
- [ ] A new behaviour or a fixed bug has a test, and the test was seen to fail without the change.
- [ ] A user-visible change updates the docs (see "Docs" below), and a new setting has help text in the Settings form.
- [ ] Nothing writes to a card, and nothing moves or deletes a file that was not recorded as copied (see "What the code must keep true").
- [ ] No secret, token or personal path is in the change, the tests or the fixtures.
- [ ] A new dependency is needed, and its licence is compatible with MIT; `THIRD-PARTY-NOTICES.md` is regenerated.

## Commits and pull requests

Commit messages start with a conventional prefix, `feat`, `fix`, `test`, `chore` or `docs`, with the area in brackets when it helps, and a
subject that says what the commit changes:

```text
fix(worker): a file that failed its copy is not recorded as imported
feat(web): Import what arrived beside Cancel
docs: the destination layouts
```

Prefixes do not move the version number; releases follow the branch (see [docs/versioning.md](docs/versioning.md)). The maintainer works on
sprint branches named `sprint-<N>/<name>` and merges them into `main` when a sprint ends. Open your pull request against `main`; the
maintainer may rebase it onto the current sprint branch. Fill in the pull request template, link the issue it closes, and keep the diff
to what the change needs.

## Conventions

The conventions below are enforced by lint, by the typecheck or by review.

**TypeScript.** Node runs `.ts` directly in the worker's dev mode, so every tsconfig has `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true` and
`module: "nodenext"`, with `strict`. That rules out enums, namespaces and constructor parameter properties, and a type import needs `import type`.
Timestamps are ISO-8601 text; `mtime` is epoch milliseconds; sizes are bytes.

**System commands.** Every command goes through `apps/worker/src/sys.ts`, which uses `execFile` with an argument array. Never a shell string,
and a command is a fixed path or goes through the module that names it. gphoto2 is never passed `--delete-*`, `--set-config` or capture flags.

**Who writes the database.** The worker is the only writer of the import tables (volumes, jobs, files, results, notifications). The web writes
users, sessions and settings, then asks the worker to reload. Migrations run in the worker and live in `packages/core/migrations`
(drizzle-kit generates them; edit the schema in `packages/core/src/db/schema.ts`).

**Secrets.** A zod field marked `.meta({ secret: true })` is masked in every API answer, in the settings snapshot a job keeps and in logs.

**The web UI.** Tailwind only, no component library. Zinc greys, 1 px borders, `rounded-sm`, one blue accent, a 14 px system font, `font-mono`
for paths, sizes, hashes and log lines. No modals (an inline two-step confirm instead). Dark mode follows the OS. The pages target WCAG 2.1 AA:
see [docs/accessibility.md](docs/accessibility.md) before adding a page.

**Lint.** `eslint-plugin-sonarjs` and `unicorn` rules are errors, because the same shapes fail the SonarQube gate: cognitive complexity above 15,
a nested conditional or template literal, a mutating `.sort()` or `.reverse()` on a value you use again (use `toSorted()` and `toReversed()`), a bare
command name in a process call, an `await` in a loop (a same-line `// NOSONAR` with the reason when the sequence is intended), a test with no
direct `expect`. The list is in [docs/testing.md](docs/testing.md#lint-and-the-checks-in-testscripts).

**Rulings.** Some design choices made along the way are cited in code comments, and in the documents, as `R<n>` (a ruling), `D<n>` (a decision of the
owner) or "design §" (a section of the design). The register, the decisions file, the design and the plan that number them are kept outside the
repository, so a clone does not hold them and no check reads those citations; the sentence around a citation says what was decided. A choice of your
own does not need a number; say it in the pull request.

### What the code must keep true

Three properties come before any feature, and a change that weakens one will not be merged:

1. **AIM never writes to a card.** Every mount is read-only, after `blockdev --setro`, and only for the card filesystems on the allowlist. The exception is
   a drop folder whose After import rule is move or delete, and the Folder exporter's fast path for those files.
2. **A file is recorded as imported only after every exporter instance that ran for it did it or skipped it**, and a drop folder's After import step takes a file only on
   a stricter proof (see [docs/architecture.md](docs/architecture.md#invariants) and [docs/operations.md](docs/operations.md#after-import-move-or-delete)). When in doubt, a file stays.
3. **A secret never leaves for another host**, and the Immich API key never reaches the browser.

## Docs

User-facing behaviour is documented in [README.md](README.md) and [docs/operations.md](docs/operations.md); deployment in
[docs/deploy.md](docs/deploy.md); the HTTP API in [docs/api.md](docs/api.md); plugins in [docs/plugins.md](docs/plugins.md). A change that alters what
a user sees updates the page that describes it, in the same pull request. Write plain sentences and say what the code does today.

## Writing a plugin

An exporter, a transform, a notifier or a source is one ES module whose default export is a plugin type, loaded from `/config/plugins` at start.
[docs/plugins.md](docs/plugins.md) has the shapes, a worked example of each kind and the contract suites (`describeExporter`,
`describeTransformer`) that every built-in passes. To add a built-in, put the type in the list in `apps/worker/src/exporters/index.ts`,
`transforms/index.ts`, `notifiers/index.ts` or `sources/index.ts`, write its contract test, and document it in `docs/plugins.md` and the README.
The Settings form, the Test button and the job page's per-destination results need no extra code.

## Reporting a bug

Use the bug template. The most useful report has the version (the footer of every page, or `/api/health`), what you did, what you expected, what
happened, and the job's log (the job page has a download). Remove anything private from a log first: it holds file names and paths.
