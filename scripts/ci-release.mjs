// scripts/ci-release.mjs — the Jenkins Release stage's decision and its git/docker steps.
//
//   node scripts/ci-release.mjs            release (or say why not); exit 0 done or skipped, 4 tag on another commit
//   node scripts/ci-release.mjs --check    exit 0 if this branch would release, 3 (with the reason) if not
//
// Inputs, from the environment the Jenkinsfile sets: BRANCH_NAME (multibranch), VERSION (what
// scripts/ci-version.sh printed), SHA (the first 8 characters of the built commit), TARGET (the
// registry path, <registry>/hotdogstudio/aim) and APP_IMAGE (the local image name). Run it in the
// workspace, with the checkout credential's GIT_SSH_COMMAND set.
//
// The rule (docs/versioning.md): a green build releases when the branch is `main`, or `sprint-<N>/<name>`
// with <N> the root package.json minor (the middle number of VERSION). Every release pushes the git tag
// first, then the image as :<sha8> and :<version>. ONLY `main` also pushes :latest; no other branch moves it.
//
// `decide` and `plan` are pure; `release` takes an injectable `run` (cmd, args, opts) → stdout, so the
// tests drive it without git or docker. The real `run` passes no `cwd`: the stage already is the workspace.
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const SPRINT_BRANCH = /^sprint-([1-9]\d*)\/[^/]+$/;
const EXIT_SKIPPED = 3;
const EXIT_TAG_ELSEWHERE = 4;
const REQUIRED = ['BRANCH_NAME', 'VERSION', 'SHA', 'TARGET', 'APP_IMAGE'];

/** Does this branch release, given the build's version? `{ release: true }` or `{ release: false, reason }`. */
export function decide({ branch, version }) {
  if (branch === 'main') return { release: true };
  const sprint = SPRINT_BRANCH.exec(branch ?? '')?.[1];
  if (sprint === undefined) {
    return {
      release: false,
      reason: `'${branch ?? ''}' is not main or a sprint-<N>/<name> branch (only those release)`,
    };
  }
  const minor = version.split('.')[1];
  if (sprint !== minor) {
    return {
      release: false,
      reason: `'${branch}' is sprint ${sprint}'s branch, not sprint ${minor} (the package.json minor); only main and the current sprint's branch release`,
    };
  }
  return { release: true };
}

/**
 * The ordered steps for one build. `tagCommit` is the commit `v<version>` points at, or null when the
 * tag does not exist; `headCommit` the built commit. Returns `{ kind: 'skip', reason }`,
 * `{ kind: 'fail', code, reason }` or `{ kind: 'release', steps }` with steps `{ do: 'tag', name }`
 * and `{ do: 'image', tag }`.
 */
export function plan({ branch, version, sha, tagCommit, headCommit }) {
  const decision = decide({ branch, version });
  if (!decision.release) return { kind: 'skip', reason: decision.reason };
  const name = `v${version}`;
  if (tagCommit !== null && tagCommit !== headCommit) {
    return {
      kind: 'fail',
      code: EXIT_TAG_ELSEWHERE,
      reason: `tag ${name} already exists on another commit`,
    };
  }
  const steps = tagCommit === null ? [{ do: 'tag', name }] : [];
  const tags = [sha, version];
  if (branch === 'main') tags.push('latest'); // the one place :latest is named
  for (const tag of tags) steps.push({ do: 'image', tag });
  return { kind: 'release', steps };
}

function tagCommitOf(version, run) {
  try {
    run('git', ['rev-parse', '-q', '--verify', `refs/tags/v${version}`]);
  } catch {
    return null;
  }
  return run('git', ['rev-parse', `v${version}^{commit}`]);
}

// What the new tag carries: the commits since the sprint's newest tag, or since the newest tag of any
// sprint when this is the sprint's first release, or since the root commit.
function baseOf(run) {
  const base = run('bash', ['scripts/ci-version.sh', '--base']);
  if (base !== '(none)') return base;
  try {
    // no tag at all is the expected failure here: its "fatal: No names found" is not worth logging
    return run('git', ['describe', '--tags', '--match', 'v[0-9]*', '--abbrev=0'], { quiet: true });
  } catch {
    return run('git', ['rev-list', '--max-parents=0', 'HEAD']).split('\n').at(-1);
  }
}

function createTag(name, version, run) {
  const commits = run('git', ['log', '--no-merges', '--format=- %s', `${baseOf(run)}..HEAD`]);
  const message = `aim v${version}\n\n${commits}`;
  run('git', [
    '-c',
    'user.name=Jenkins',
    '-c',
    'user.email=jenkins@the-ci-host',
    'tag',
    '-a',
    name,
    '-m',
    message,
  ]);
  run('git', ['push', 'origin', `refs/tags/${name}`], { show: true });
}

function pushImage(env, tag, run) {
  const ref = `${env.TARGET}:${tag}`;
  run('docker', ['tag', env.APP_IMAGE, ref]);
  run('docker', ['push', ref], { show: true });
}

/** Run the stage. Returns the exit code; `log` receives the lines for the build log. */
export function release({ env, run, log }) {
  const missing = REQUIRED.filter((key) => !env[key]);
  if (missing.length > 0) {
    log(`ci-release: missing ${missing.join(', ')}`);
    return 2;
  }
  const { BRANCH_NAME: branch, VERSION: version, SHA: sha } = env;
  const decision = decide({ branch, version });
  if (!decision.release) {
    log(`Skipping release — ${decision.reason}`);
    return 0;
  }
  const headCommit = run('git', ['rev-parse', 'HEAD']);
  const p = plan({ branch, version, sha, tagCommit: tagCommitOf(version, run), headCommit });
  if (p.kind === 'fail') {
    log(p.reason);
    return p.code;
  }
  if (p.kind === 'skip') {
    log(`Skipping release — ${p.reason}`);
    return 0;
  }
  if (!p.steps.some((s) => s.do === 'tag'))
    log(`tag v${version} already on HEAD — a rebuild of the release`);
  for (const step of p.steps) {
    if (step.do === 'tag') createTag(step.name, version, run);
    else pushImage(env, step.tag, run);
  }
  const pushed = p.steps.filter((s) => s.do === 'image').map((s) => `:${s.tag}`);
  log(`released v${version} (${sha}): git tag v${version}, registry ${pushed.join(' + ')}`);
  return 0;
}

// The real runner: an argument array, no shell, no cwd. `show` forwards the command's stdout (docker's
// progress, git's push summary) to the build log; the queries stay quiet. `quiet` drops stderr too,
// for a query whose failure is expected (git describe in a repository with no tag).
function realRun(cmd, args, { show = false, quiet = false } = {}) {
  const stdio = ['ignore', 'pipe', quiet ? 'ignore' : 'inherit'];
  const out = execFileSync(cmd, args, { encoding: 'utf8', stdio });
  if (show) process.stdout.write(out);
  return out.trim();
}

function main(argv) {
  const log = (line) => process.stdout.write(`${line}\n`);
  if (argv.includes('--check')) {
    const { BRANCH_NAME: branch, VERSION: version } = process.env;
    if (!version) {
      log('ci-release: missing VERSION');
      return 2;
    }
    const decision = decide({ branch, version });
    log(decision.release ? `releasing '${branch}'` : `Skipping release — ${decision.reason}`);
    return decision.release ? 0 : EXIT_SKIPPED;
  }
  return release({ env: process.env, run: realRun, log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
