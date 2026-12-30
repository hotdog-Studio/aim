// Pins the shape of the Jenkinsfile's platform work: the x64 Linux AppImage lane (built on the node the build holds, its programs checked on six images, stashed, and never beside the code
// analysis), the Windows app lane (the installer and the zip made on the windows-desktop agent, checked before the tag,
// archived after it), the two AppImages' hand-over (each lane records its two files, the controller checks both lanes' before the tag and the seven files are archived and attached to the GitHub release) and the two-images release (the arm64 image, built on the build agent: only on main or on request,
// beside the controller's tests, pushed after the quality gate and the tag; the Windows container image is gone): the stage order, what runs only for a build that makes it,
// the timeouts, the engine check, cleanup by name, and that nothing about the controller's own amd64 build and push changed. Jenkins is not run here, so this reads the file's text; it also checks that every bracket, brace and quote of the Groovy
// closes (no Groovy is installed on the developer machines or the Jenkins controller's test lanes). A comment or a string cannot satisfy a
// check: the matched text is looked up in the code with comments blanked. The script is split into functions so that each stays within Java's method size: the budget of each piece and the script
// fields that carry the run's shared values between the functions are pinned here too. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { DESKTOP_FOLDER, RECORD_FILE, runCommand as runDesktopCommand } from './ci-desktop.mjs';
import { smokeImageTag } from './appimage-build.mjs';
import { CHECK_MINUTES } from './desktop-check-linux.mjs';
import { PLATFORMS, imageTags } from './ci-images.mjs';
import { CLEAN_MINUTES as CHECK_CLEAN_MINUTES, INSTALL_CHECK_MINUTES } from './install-check.mjs';
import { groovyProblems, segments, withoutComments } from './groovy-check.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const raw = readFileSync(path.join(ROOT, 'Jenkinsfile'), 'utf8');

const code = withoutComments(raw);

/** How long a stage waits for its turn on the shared host: the longest turn of the other side, and a minute over. The Linux desktop check waits for the Windows lane's longest turn (the install check's), a Windows step for the Linux check's turn. */
const HOST_WAIT_LINUX_MINUTES = INSTALL_CHECK_MINUTES + 1;
const HOST_WAIT_WINDOWS_MINUTES = CHECK_MINUTES + 1;
/** The Windows app lane's whole bound: the steps' own 564, a full wait at each of its three turns, ten minutes for the node and five for the gaps. */
const WINDOWS_LANE_MINUTES = 639;

/** The index of `needle` in the comment-free code; fails when it is missing. */
function at(needle, from = 0) {
  const i = code.indexOf(needle, from);
  assert.ok(i >= 0, `the Jenkinsfile has no ${JSON.stringify(needle)}${from ? ' after that point' : ''}`);
  return i;
}

/** The text of one stage: from `stage('name') {` to the `}` that closes it, at the same indentation (stages nest: a stage may sit inside a closure or an agent's node block). */
function stageText(name) {
  const start = at(`stage('${name}') {`);
  const column = start - (code.lastIndexOf('\n', start) + 1);
  const close = code.indexOf(`\n${' '.repeat(column)}}`, start);
  assert.ok(close > start, `the stage '${name}' never closes`);
  return code.slice(start, close + column + 2);
}

describe('the Jenkinsfile as Groovy', () => {
  it('has every bracket, brace and quote closed (the check this repo has for a file it cannot run)', () => {
    assert.deepEqual(groovyProblems(raw), []);
  });

  it('the checker catches an unclosed brace and string, so a pass means something', () => {
    assert.notDeepEqual(groovyProblems("def x() {\n  echo 'a'\n"), []);
    assert.notDeepEqual(groovyProblems("echo 'unclosed\n"), []);
    assert.notDeepEqual(groovyProblems('def x = (1 + 2]\n'), []);
    assert.deepEqual(groovyProblems('def x = "${a ? \'b\' : "c"} ${d}"\n'), []);
  });
});

/**
 * Jenkins compiles the script's body (everything outside the functions: the imports, the fields' first values, the job's properties and the main block), and each top-level function, into ONE Java method,
 * and a Java method cannot pass 64 KB of bytecode. Every closure written inside a block is part of that method too. The main block (with its lanes and stages written inside it) failed to compile at 38,088
 * bytes of code and compiled at 31,003, as this test counts them, so each piece stays under 12,000: about two and a half times under what compiled. A lane or a group of stages that grows past it moves into a
 * function of its own. Bytes of code are counted on the comment-free text: the non-blank lines, leading spaces stripped.
 */
const CODE_BUDGET_BYTES = 12_000;

/** The header of a top-level function at the first column, with any return type (`def name(...) {`, `String name(...) {`, `void name(...) {`, `List<String> name(...) {`): its type, its name and its parameters. */
const FUNCTION_HEADER = /^(?:(?:public|private|protected|static|final)\s+)*([A-Za-z_][\w.<>[\]]*)\s+(\w+)\(([^)]*)\)\s*\{$/gm;

/** The first line of a top-level function at the first column, whatever the rest of its signature: its type and its name, then `(`. A call (`properties([`), a block (`node {`) and a field (`@Field def x = f(`) are not. */
const FUNCTION_START = /^(?:(?:public|private|protected|static|final)\s+)*[A-Za-z_][\w.<>[\]]*\s+(\w+)\(/gm;

/** The names of the top-level functions in `text` that FUNCTION_HEADER does not read whole (a signature that spans several lines): the budget and the count above would pass them by, so they are named. */
function unmeasuredHeaders(text) {
  const measured = new Set([...text.matchAll(FUNCTION_HEADER)].map((found) => found.index));
  return [...text.matchAll(FUNCTION_START)].filter((found) => !measured.has(found.index)).map((found) => found[1]);
}

/** Where the first-column blocks other than the main one open: a line that ends in `{`, and the first line of a function whose signature goes on over several lines (which ends in no `{`). */
function blockOpeners(text) {
  const opens = new Set([...text.matchAll(/^\S.*\{$/gm)].filter((line) => !line[0].startsWith('node {')).map((line) => line.index));
  for (const found of text.matchAll(FUNCTION_START)) opens.add(found.index);
  return opens;
}

/** The bytes of code in `text`: its non-blank lines (a comment is blank in `code`), leading spaces stripped, joined by one newline each. */
function codeBytes(text) {
  const lines = text
    .split('\n')
    .map((line) => line.trimStart())
    .filter((line) => line.trim() !== '');
  return Buffer.byteLength(lines.join('\n'));
}

/** What Jenkins compiles to one Java method each, as `{ name, from, to, params }` (offsets in `code`): the main block (from `node {` to the end) first, then every top-level function, whatever its return type (from its header line to the `}` that closes it in the first column). */
function compiledPieces() {
  const mainFrom = at('\nnode {') + 1;
  const pieces = [{ name: 'the main block (node { ... })', from: mainFrom, to: code.length, params: [] }];
  for (const found of code.matchAll(FUNCTION_HEADER)) {
    const close = code.indexOf('\n}\n', found.index);
    assert.ok(close > found.index, `the function ${found[2]} never closes in the first column`);
    const params = found[3].split(',').map((param) => param.trim().split(/\s+/).pop()).filter(Boolean);
    pieces.push({ name: `${found[1]} ${found[2]}`, from: found.index, to: close + 2, params });
  }
  return pieces;
}

/** Everything outside the functions: the imports, the fields, the job's properties and the main block, which Jenkins compiles together. */
function scriptBody() {
  let rest = '';
  let from = 0;
  for (const piece of compiledPieces().slice(1)) {
    rest += code.slice(from, piece.from);
    from = piece.to;
  }
  return rest + code.slice(from);
}

describe('the Jenkinsfile stays within the size Java allows one method (each piece Jenkins compiles is under its budget)', () => {
  it(`has everything outside the functions (the main block among it) and every top-level function under ${CODE_BUDGET_BYTES} bytes of code, and names any piece that is over`, () => {
    const measured = [['the script outside its functions (imports, fields, properties, the main block)', scriptBody()], ...compiledPieces().slice(1).map((piece) => [piece.name, code.slice(piece.from, piece.to)])];
    const over = measured.map(([name, text]) => [name, codeBytes(text)]).filter(([, bytes]) => bytes > CODE_BUDGET_BYTES);
    assert.deepEqual(
      over.map(([name, bytes]) => `${name}: ${bytes} bytes, over the ${CODE_BUDGET_BYTES} a piece may have; move part of it into a function of its own`),
      [],
    );
  });

  it('measures every top-level function there is, and each lane and the stage groups are among them (so the check above cannot pass by finding nothing)', () => {
    const named = compiledPieces().map((piece) => piece.name);
    assert.equal(named.length, 1 + blockOpeners(code).size, 'every line at the first column that opens a block (but the main block) is a function header this test measures, whatever its return type');
    assert.equal(new Set(named).size, named.length, 'one piece for each function');
    for (const lane of ['appImageStages', 'desktopStages', 'controllerStages', 'platformStages', 'onHostTurn']) {
      assert.ok(named.includes(`def ${lane}`), `${lane} is a function of its own`);
    }
    assert.deepEqual(unmeasuredHeaders(code), [], 'every function the file starts at the first column is read whole by FUNCTION_HEADER: one it cannot read (a `)` inside its parameters, say) would escape the budget above and is named here');
    assert.deepEqual(unmeasuredHeaders('def a(String x = f(),\n      int y) {\n  1\n}\nvoid b() {\n}\nString c(int z,\n         int w) {\n}\nproperties([\nnode {\n'), ['a'], 'a header FUNCTION_HEADER cannot read is named; a signature over several lines it reads, a one-line header and a call are not');
    assert.equal(blockOpeners('def a(int x,\n      int y) {\n}\nvoid b() {\n}\nnode { timestamps {\nproperties([\n').size, 2, 'a function whose signature spans several lines is one opener, as a one-line header is; the main block and a call are none');
    assert.ok(codeBytes('  a\n\n   \n    b\n') === 3, 'blank lines and leading spaces are not counted');
    assert.deepEqual(
      [...'String a(int x) {\nvoid b() {\nboolean c(String s, List l) {\nList<String> d() {\ndef e(x) {\nnode { timestamps {\nproperties([\n'.matchAll(FUNCTION_HEADER)].map((found) => found[2]),
      ['a', 'b', 'c', 'd', 'e'],
      'a typed function is a piece; the main block and a call are not',
    );
  });
});

/** The code with comments AND strings blanked (newlines and offsets kept), except what a double-quoted string interpolates: the names a piece uses are looked up here. */
const names = segments(raw)
  .pieces.map((piece) => {
    const text = raw.slice(piece.from, piece.to);
    if (piece.kind === 'code') return text;
    const blank = [...text].map((char) => (char === '\n' ? char : ' '));
    if (piece.kind === 'string' && text.startsWith('"')) {
      for (const hole of text.matchAll(/\$\{[^}]*\}/g)) [...hole[0]].forEach((char, i) => (blank[hole.index + i] = char));
    }
    return blank.join('');
  })
  .join('');
/** The script fields: every `@Field def name` at the first column. */
const FIELDS = [...code.matchAll(/^@Field def (\w+)/gm)].map((found) => found[1]);

/** The names a piece changes with a bare name (no dot before it): `=`, a compound assignment (`+=`, `-=`, `*=`, `/=`, `%=`, `&=`, `|=`, `^=`, `<<=`, `>>=`, `>>>=`, `**=`), the elvis assignment `?=`, `++`/`--` and `<<` (an append). */
function assignedNames(body) {
  const forms = [
    /(?<![\w.$])(\w+)\s*(?:\*\*|<<|>>>|>>|\?|[-+*/%&|^])?=(?![=~])/g,
    /(?<![\w.$])(\w+)\s*(?:\+\+|--)/g,
    /(?:\+\+|--)\s*(\w+)\b/g,
    /(?<![\w.$])(\w+)\s*<<(?!=)/g,
  ];
  return forms.flatMap((form) => [...body.matchAll(form)].map((found) => found[1]));
}

describe('the run\'s shared values are script fields: a function sees and assigns them, and no name is left to become a binding variable', () => {
  it('declares each field once, with a literal first value that reads nothing of the build (a field is made before env and params exist)', () => {
    assert.equal(new Set(FIELDS).size, FIELDS.length, 'one declaration each');
    assert.ok(FIELDS.length >= 20, 'the flags and records the lanes and stages hand to each other are all here');
    assert.match(code, /^import groovy\.transform\.Field$/m);
    for (const found of code.matchAll(/^@Field def (\w+) = (.*)$/gm)) {
      assert.match(found[2].trimEnd(), /^(?:\[\]|null|false|true|'[^']*')$/, `${found[1]} starts as a plain literal`);
    }
    assert.equal(code.split('\n').filter((line) => /^@Field /.test(line)).length, FIELDS.length, 'every @Field line is a declaration of the form checked above');
  });

  it('has no function declare a local of a field\'s name (an assignment to it would then stay in that function), and no field appear as a parameter but where a helper takes it on purpose', () => {
    for (const piece of compiledPieces()) {
      const body = names.slice(piece.from, piece.to).replace(/^[^\n]*/, '');
      for (const field of FIELDS) {
        assert.ok(!new RegExp(String.raw`\b(?:def|int|String)\s+${field}\b`).test(body), `${piece.name} declares a local ${field}`);
      }
    }
    const takes = compiledPieces().filter((piece) => piece.params.some((param) => FIELDS.includes(param))).map((piece) => piece.name);
    assert.deepEqual(takes, ['def releasingBranch', 'def agentEnv', 'def platformImageEnv', 'def cleanPlatformImages', 'def platformsWanted', 'def releasesNow'], 'the helpers that take a field\'s value as a parameter (their own copy, never assigned): the same six as before');
  });

  it('has every name a piece assigns declared in it (def, a parameter, a loop or catch variable) or a script field: an undeclared one would become a binding variable no other function sees', () => {
    for (const piece of compiledPieces()) {
      const body = names.slice(piece.from, piece.to);
      const declared = new Set([
        ...piece.params,
        ...[...body.matchAll(/\bdef (\w+)/g)].map((found) => found[1]),
        ...[...body.matchAll(/for \((?:int|def) (\w+)/g)].map((found) => found[1]),
        ...[...body.matchAll(/catch \((\w+)\)/g)].map((found) => found[1]),
      ]);
      const assigned = assignedNames(body);
      const loose = [...new Set(assigned)].filter((name) => !declared.has(name) && !FIELDS.includes(name));
      assert.deepEqual(loose, [], `${piece.name} assigns a name that is no local, no parameter and no field`);
    }
    // the checker itself sees every form: a made-up piece is reported for each name it changes, and for none it only reads or compares
    const sample = 'a = 1\nb += 2\nc -= 3\nd *= 4\ne /= 5\nf %= 6\ng <<= 7\nh >>= 8\ni >>>= 9\nj **= 10\nk |= 1\nl &= 1\nm ^= 1\nn++\n--o\np << 1\nq.r = 1\ns == 1\nt != 1\nu <= 1\nv >= 1\nw =~ /x/\nx ==~ /y/\nz ?= 1\naa = bb ?: 2\n';
    assert.deepEqual([...new Set(assignedNames(sample))].sort(), ['a', 'aa', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'z'], 'the elvis assignment `z ?= 1` changes z, and `bb ?: 2` (the elvis operator) changes nothing');
  });

  it('runs the stage functions from the main block in the order they are defined in the file (the order tests below read the positions of the definitions), and nothing else is in the main block but the try, its catch and its finally', () => {
    const main = compiledPieces()[0];
    const body = code.slice(main.from, main.to);
    const calls = [...body.slice(body.indexOf('try {'), body.indexOf('} catch (e) {')).matchAll(/^ {4}(\w+)\(\)$/gm)].map((found) => found[1]);
    assert.deepEqual(calls, ['setUpRun', 'checkoutStage', 'versionStage', 'runStages', 'readyStages', 'releaseStage', 'archiveAndPushStages', 'githubImagesStage', 'githubReleaseStage', 'wikiStage', 'finishStages']);
    const defined = calls.map((name) => at(`def ${name}() {`));
    assert.deepEqual([...defined].sort((a, b) => a - b), defined, 'defined in the order they run');
    assert.match(body, /^node \{ timestamps \{\n(?: *\n)* {2}try \{\n(?: {4}\w+\(\)\n)+ {2}\} catch \(e\) \{\n {4}currentBuild\.result = currentBuild\.result \?: 'FAILURE'\n {4}throw e\n {2}\} finally \{\n {4}cleanPlatformImages\(platformsBuilt, imageEnv\)\n {4}notifyNtfy\(\)\n {2}\}\n\} \}\n$/, 'the main block holds the calls, and no stage');
    assert.ok(!/stage\(/.test(body), 'no stage is written in the main block');
  });
});

describe('the controller\'s own amd64 release is untouched', () => {
  it('builds the image with the same docker.build line, no platform flag and no new build argument (the one new label names the licence)', () => {
    const line = code.split('\n').find((l) => l.includes('docker.build(env.APP_IMAGE'));
    assert.equal(
      line?.trim(),
      'app = docker.build(env.APP_IMAGE, "--build-arg APP_VERSION=${version} --build-arg NEXT_PUBLIC_APP_VERSION=${version} --label org.opencontainers.image.revision=${scmVars?.GIT_COMMIT ?: \'unknown\'} --label org.opencontainers.image.version=${version} --label org.opencontainers.image.source=https://github.com/hotdog-Studio/aim --label org.opencontainers.image.licenses=MIT .")',
    );
    assert.equal(code.split('docker.build(').length - 1, 1, 'one docker.build, the controller\'s');
  });

  it('pushes the amd64 tags through scripts/ci-release.mjs only, once, in the Release stage', () => {
    assert.equal(code.split("sh 'node scripts/ci-release.mjs'").length - 1, 1);
    const release = stageText('Release');
    assert.ok(release.includes("sh 'node scripts/ci-release.mjs'"));
    assert.ok(!/arm64|-win|windows/.test(release), 'the Release stage knows nothing of the agents');
  });

  it('keeps the one blanket prune where it was: the controller\'s Cleanup stage', () => {
    assert.equal(code.split('docker system prune').length - 1, 1);
    assert.ok(stageText('Cleanup').includes('docker system prune -f'));
  });
});

/** What the arm64 agent's lane is given: its image's 120 minutes, the AppImage build's 82 and the check's 15, which sum to the lane's one bound. */
const ARM_IMAGE_MINUTES = 120;
const ARM_APPIMAGE_BUILD_MINUTES = 82;
const ARM_APPIMAGE_ANYWHERE_MINUTES = 15;
const ARM_LANE_MINUTES = ARM_IMAGE_MINUTES + ARM_APPIMAGE_BUILD_MINUTES + ARM_APPIMAGE_ANYWHERE_MINUTES;

/** The text of the platforms' build: the function the top-level parallel runs beside the controller's stages (up to the function that runs the parallel). */
const platformText = code.slice(at('def platformStages() {'), at('def runStages() {'));
/** The controller's own stages: the function run alone for a build with no platform images, and beside the platforms' build for the others. */
const controllerText = code.slice(at('def controllerStages() {'), at('def platformStages() {'));
/** The Windows app lane: the function the top-level parallel runs as its fourth lane, up to the controller's own stages. */
const desktopText = code.slice(at('def desktopStages() {'), at('def controllerStages() {'));
/** The arm64 agent's work inside the platforms' build (its one node block, up to the catch that keeps its failure). */
const armText = platformText.slice(platformText.indexOf("onAgentSoon('linux-arm64'"), platformText.indexOf('} catch (e) {'));

/** `steps` appear in `text` in this order (each after the one before it). */
function inOrder(text, steps) {
  let from = -1;
  for (const step of steps) {
    const i = text.indexOf(step, from + 1);
    assert.ok(i > from, `${step} comes after the one before it`);
    from = i;
  }
}

describe('the platform image (on main or on request, beside the tests, pushed after the gate and the tag)', () => {
  it('the stage order: Version, then the controller\'s stages and the platforms\' build in parallel, then the join, Platform agents ready, Release, Push, Cleanup (build before tag, tag before push)', () => {
    const order = [
      at("stage('Version') {"),
      at('def controllerStages() {'),
      at("stage('SonarQube Quality Gate') {"),
      at('def platformStages() {'),
      at('parallel lanes'),
      at("stage('Platform agents ready') {"),
      at("stage('Release') {"),
      at("stage('Push platform images') {"),
      at("stage('Cleanup') {"),
    ];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(at("stage('Install') {") > at('def controllerStages() {'), 'the controller\'s stages start with Install');
  });

  it('is made by main, or by a branch build that asked (BUILD_PLATFORMS), never with the kill switch off: ONE definition, decided once in the Version stage', () => {
    assert.match(code, /def platformsWanted\(scmVars, String mode\) \{\s+if \(mode == 'off' \|\| !scmVars\?\.GIT_COMMIT\) \{ return false \}\s+return env\.BRANCH_NAME == 'main' \|\| params\.BUILD_PLATFORMS\?\.toString\(\) == 'true'\s+\}/);
    assert.equal(code.split('platformsWanted(').length - 1, 2, 'its definition and the one call');
    assert.match(stageText('Version'), /platformsNow = platformsWanted\(scmVars, platformImages\)/);
    assert.match(code, /def platformsNow = false/, 'the default is no platform images');
  });

  it('the build parameter is a boolean that defaults to false and is read null-safely (a pipeline has no parameter until a build has declared it)', () => {
    assert.match(code, /properties\(\[\s+disableConcurrentBuilds\(\),\s+parameters\(\[booleanParam\(name: 'BUILD_PLATFORMS', defaultValue: false,/);
    assert.ok(!/params\.BUILD_PLATFORMS(?!\?\.toString)/.test(code), 'only ever read through ?.toString(): an absent parameter is null');
    assert.equal(code.split('params.').length - 1, 1, 'read in one place');
    assert.ok(!raw.includes('BUILD_PLATFORM_IMAGES'), 'the parameter has one name, BUILD_PLATFORMS (the Jenkins global AIM_PLATFORM_IMAGES keeps its own)');
  });

  it('a build with no platform images runs the controller\'s stages alone: no agent is asked for, nothing is stashed, nothing is cleaned', () => {
    assert.match(code, /\} else \{\s+controllerStages\(\)\s+\}/);
    assert.ok(!/node\(|onAgent|ci-images|linux-arm64|windows-x64|stash|unstash/.test(controllerText), 'the controller\'s function knows nothing of the agents');
    const version = stageText('Version');
    assert.ok(version.indexOf('if (platformsNow) {') < version.indexOf("stash name: 'aim-ci-images'"), 'the stash is made only for a build with platform images');
    assert.match(version, /\} else if \(platformImages != 'off'\) \{\s+if \(releasingBranch\(version\)\) \{\s+currentBuild\.description = 'no platform images \(built on main, or on request: BUILD_PLATFORMS\); a release of this branch is the linux\/amd64 image only'/);
    // a branch that never releases does not claim a release
    assert.match(version, /\} else \{\s+currentBuild\.description = 'no platform images, and this branch does not release \(platform images are built on main, or on request: BUILD_PLATFORMS\)'/);
  });

  it('are built IN PARALLEL with the controller\'s stages, from right after Version, one top-level parallel with failFast', () => {
    assert.match(code, /if \(platformsNow\) \{[\s\S]*def lanes = \['controller': \{ controllerStages\(\) \}, 'platforms': \{ platformStages\(\) \}, 'appimage': \{ appImageStages\(\) \}, 'desktop': \{ desktopStages\(\) \}\]\s+lanes\.failFast = true\s+try \{\s+parallel lanes\s+\} catch \(e\) \{/);
    assert.ok(at("stage('Version') {") < at('def controllerStages() {'));
    assert.ok(!/stage\('(Windows base|Build platform images)'\)/.test(code), 'no platform stage waits for the quality gate any more');
  });

  it('a failed controller stage stops the platform builds and removes what they made; a failed platform build does not stop the tests, and fails the build after the join, before the tag', () => {
    // the controller's failure: parallel throws it, the catch cleans by name and throws it again
    assert.match(code, /\} catch \(e\) \{\s+echo "[^"]*"\s+cleanPlatformImages\(platformsBuilt, imageEnv\)\s+throw e\s+\}\s+if \(platformFailure != null\) \{/);
    // the platforms' failure: caught inside their own branch (so failFast is not triggered by it), kept, cleaned
    assert.match(platformText, /\} catch \(e\) \{\s+echo "the arm64 lane \(its image, then its AppImage\): the build ended early: \$\{e\}"\s+platformFailure = e\s+cleanPlatformImages\(platformsBuilt, imageEnv\)\s+stage\('arm64 lane failed'\) \{\s+catchError\(buildResult: 'SUCCESS', stageResult: 'FAILURE'\) \{\s+error "the arm64 lane \(its image, then its AppImage\) did not get built: \$\{e\}"\s+\}\s+\}\s+\}\s+\}/);
    // the stage view shows the failure, and the marker never touches the build result (a result is only ever made worse): the failure is still thrown after the join
    assert.ok(!/buildResult: '(FAILURE|UNSTABLE)'/.test(platformText));
    assert.ok(!/throw/.test(platformText), 'the platforms\' branch never throws: only the join does');
    // the join throws it before anything is released
    assert.match(code, /if \(platformFailure != null\) \{\s+echo 'the arm64 lane \(its image, then its AppImage\) could not be built \(the failure is above\): no tag, no version is consumed'\s+throw platformFailure\s+\}/);
    assert.ok(at('throw platformFailure') < at("stage('Platform agents ready') {"));
  });

  it('push nothing before the quality gate and the tag: no push or tag step in the platforms\' build, and the push only in the Push stage, after the Release stage', () => {
    assert.ok(!/ci-images\.mjs (push|ready)|ci-release/.test(platformText), 'the platforms\' build only builds and checks');
    assert.equal(code.split('ci-images.mjs push').length - 1, 1, 'one push per platform: arm64');
    assert.ok(stageText('Push platform images').includes('ci-images.mjs push arm64'));
    assert.ok(at("stage('Release') {") < at("stage('Push platform images') {"));
  });

  it('are pushed only when the Release stage pushed the tag and this build made them (a flag set after ci-release.mjs returned, never for a skipped release)', () => {
    assert.match(stageText('Release'), /sh 'node scripts\/ci-release\.mjs'\n\s+released = true/);
    assert.match(stageText('Push platform images'), /if \(released && platformsNow\) \{/);
    assert.equal(code.split('released = true').length - 1, 1);
  });

  it('what a build made and did not push is removed at once: the Push stage cleans when nothing is pushed (a branch build that asked, an UNSTABLE build), and the pipeline\'s finally cleans whatever is left', () => {
    assert.match(stageText('Push platform images'), /\} else \{\s+echo '[^']*'\s+cleanPlatformImages\(platformsBuilt, imageEnv\)\s+\}/);
  });

  it('use the one agent by label, inside a timeout that covers the wait for the agent; the build\'s work through onAgentSoon (ten minutes to START there)', () => {
    assert.match(code, /def onAgent\(String label, int minutes, Closure body\) \{[\s\S]*timeout\(time: minutes, unit: 'MINUTES'\) \{\s+node\(label\) \{/);
    const plain = [...code.matchAll(/onAgent\('([\w-]+)', (\d+)\)/g)].map((m) => [m[1], Number(m[2])]);
    assert.deepEqual(plain, [['linux-arm64', 30]], 'only the push uses the plain onAgent (the clean helper passes a variable label)');
    const soon = [...code.matchAll(/onAgentSoon\('([\w-]+)', (\d+), (\d+)\)/g)].map((m) => [m[1], Number(m[2]), Number(m[3])]);
    assert.deepEqual(soon, [['linux-desktop', 10, DESKTOP_CHECK_LANE_MINUTES], ['windows-desktop', 10, WINDOWS_LANE_MINUTES], ['linux-arm64', 10, ARM_LANE_MINUTES], ['linux-arm64', 10, 30]], 'the x64 AppImage\'s desktop stage, the Windows app lane, the arm64 build, then the ready look: every agent stage has ten minutes to start');
    assert.match(code, /echo "agent '\$\{label\}'/, 'the failure line names the agent');
    assert.ok(!/agentBuilds|parallel/.test(platformText), 'one agent: nothing to run beside it');
    assert.ok(!/onAgent\(/.test(platformText), 'no plain onAgent in the build: its wait for the node counts against the long bound');
  });

  it('gives the arm64 push 30 minutes', () => {
    assert.match(stageText('Push platform images'), /onAgent\('linux-arm64', 30\)/);
  });

  it('the agent checks out its own tree, at the controller\'s commit', () => {
    assert.equal(platformText.split('def got = checkout scm').length - 1, 1);
    assert.equal(platformText.split('if (got.GIT_COMMIT != commit)').length - 1, 1);
  });

  it('the agent\'s work lists its platform as built before anything else, so the clean-up finds what a failed or aborted step left (arm64)', () => {
    assert.match(armText, /stage\('Image: linux-arm64'\) \{\s+platformsBuilt << 'arm64'\s+deleteDir\(\)/);
    assert.equal(code.split('platformsBuilt << ').length - 1, 1);
  });

  it('arm64 starts with the Docker engine check, then the sweep, the build and the start check', () => {
    inOrder(armText, ["'node scripts/ci-images.mjs engine arm64'", "'node scripts/ci-images.mjs sweep arm64'", "'node scripts/ci-images.mjs build arm64'", "'node scripts/ci-images.mjs check arm64'"]);
  });

  it('push from the stashed script on each agent and remove what the build made, by name', () => {
    const push = stageText('Push platform images');
    assert.match(push, /sh 'node scripts\/ci-images\.mjs push arm64'/);
    assert.equal(push.split("unstash 'aim-ci-images'").length - 1, 1);
    assert.match(stageText('Version'), /stash name: 'aim-ci-images', includes: 'scripts\/ci-images\.mjs,scripts\/ci-release\.mjs'/);
    assert.match(push, /ci-images\.mjs clean arm64/);
  });

  it('are cleaned in the pipeline\'s finally, whatever the result, and a clean never fails the build', () => {
    assert.match(code, /\} finally \{\s+cleanPlatformImages\(platformsBuilt, imageEnv\)\s+notifyNtfy\(\)/);
    const clean = code.slice(at('def cleanPlatformImages'), at('def platformsWanted'));
    assert.match(clean, /try \{[\s\S]*onAgentSoon\(labels\[key\], 2, 10\)[\s\S]*\} catch \(e\) \{\s+built\.remove\(key\)\s+echo/, 'one short attempt per platform: 2 minutes to start, 10 to clean, and a failed one leaves the list');
    assert.ok(!/onAgent\(/.test(clean), 'the clean-up has no plain onAgent: its wait for the node was 10 minutes, up to three times');
    assert.match(clean, /clean \$\{key\}/);
  });

  it('never switch an engine or context, never prune on an agent but the build cache once, never run a test lane or Sonar there', () => {
    const agentCode = platformText + stageText('Push platform images') + code.slice(at('def cleanPlatformImages'), at('def platformsWanted'));
    assert.ok(!/docker context|DockerCli|--context/.test(agentCode));
    assert.deepEqual(agentCode.split('\n').filter((line) => line.includes('prune')).map((line) => line.trim()), ["sh 'docker builder prune -f --max-used-space 3GB'"], 'the one prune an agent runs: the build cache, trimmed to its recent 3 GB, in the arm64 AppImage stage');
    assert.ok(!/docker (system|image|volume|container|network) prune/.test(agentCode), 'no other prune');
    assert.ok(!/vitest|cypress|sonar|test:ci|test:scripts|preflight|lint|typecheck/i.test(agentCode), 'no test lane on an agent');
  });

  it('push names, per platform, exactly the tags scripts/ci-images.mjs makes (the same suffixes the docs promise)', () => {
    assert.deepEqual(Object.keys(PLATFORMS), ['arm64']);
    assert.deepEqual(imageTags({ branch: 'main', version: '1.19.1', platform: 'arm64' }), ['1.19.1-arm64', 'latest-arm64']);
    assert.deepEqual(imageTags({ branch: 'sprint-19/desktop', version: '1.19.1', platform: 'arm64' }), ['1.19.1-arm64'], 'a branch build that asked never gets a latest tag');
    assert.ok(!code.includes(':latest'), 'the Jenkinsfile names no tag; scripts/ci-release.mjs and scripts/ci-images.mjs do');
  });

  it('the agent registry is its own global with no default (a build fails without it), apart from the controller\'s loopback AIM_REGISTRY', () => {
    assert.match(code, /env\.AIM_AGENT_REGISTRY \?: error\(/);
    assert.ok(!/ts\.net/.test(code), 'no private host name in the pipeline');
    assert.match(code, /def registry\s+= env\.AIM_REGISTRY \?: '127\.0\.0\.1:5000'/);
  });
});

describe('the Windows container image is gone from the pipeline', () => {
  it('names no `windows-x64` agent, no Windows base, no WIN_BASE and no Windows tag or stage; the one Windows agent left is the Windows app lane\'s `windows-desktop`, and `bat` is that lane\'s steps only', () => {
    const outsideTheLane = code.replace(desktopText, '');
    assert.ok(!/windows-x64|windows-desktop|\bbat\b|WIN_BASE|windowsBase|Windows base|Dockerfile\.windows|ci-images\.mjs (base|chosen)|-win\b/.test(outsideTheLane), 'nothing of the Windows image is left in the code, and the Windows agent is named in the lane alone');
    assert.ok(!/windows-x64|WIN_BASE|windowsBase|Windows base|Dockerfile\.windows|ci-images\.mjs (base|chosen)|-win\b/.test(code), 'not even in the lane');
    assert.ok(!/ci-images\.mjs [a-z]+ win\b/.test(code));
    assert.ok(!/stage\('(Windows base|Image|Ready|Push): windows-x64'\)/.test(code));
  });

  it('pnpm install runs once on the arm64 agent, with no scripts, in the anywhere stage alone: the arm64 image is built inside the image, from the repo\'s Dockerfile', () => {
    const installs = platformText.split('\n').filter((line) => /\bpnpm\s+(?:install|i|add|ci)\b/.test(line)).map((line) => line.trim());
    assert.deepEqual(installs, ["sh 'corepack pnpm install --frozen-lockfile --ignore-scripts'"], 'one install in the platform lane, with both flags');
    assert.ok(stageText('AppImage anywhere: arm64').includes(installs[0]), 'in the anywhere stage');
    assert.ok(!/tools:fetch|build:app/.test(platformText), 'no tools fetch and no build folder on an agent');
  });

  it('the arm64 build starts with the engine check, the sweep, the build and the start check, in the agent\'s one stage', () => {
    inOrder(armText, ["'node scripts/ci-images.mjs engine arm64'", "'node scripts/ci-images.mjs sweep arm64'", "'node scripts/ci-images.mjs build arm64'", "'node scripts/ci-images.mjs check arm64'"]);
    assert.ok(stageText('Version').includes('imageEnv = platformImageEnv(scmVars, version)'), 'one definition of the agent\'s environment');
  });
});

describe('onAgentSoon: an agent that does not answer fails the build fast, with core steps only', () => {
  const soon = code.slice(at('def onAgentSoon('), at('def agentEnv('));
  const onAgentText = code.slice(at('def onAgent('), at('def onAgentSoon('));

  it('runs the stage in the plain onAgent (the long bound) beside a watcher that gives up when the stage has not started within the short one, and says the agent did not answer', () => {
    assert.match(soon, /onAgent\(label, minutes\) \{\s+started = true\s+body\(\)/);
    assert.match(soon, /if \(!started\) \{\s+error "agent '\$\{label\}' did not answer: the stage was not started on it within \$\{answerMinutes\} minutes/);
    assert.match(soon, /branches\.failFast = true\s+parallel branches/);
  });

  it('the watcher polls against a deadline it computes, quietly: no timeout whose abort and expiry look alike, no catch that turns a user\'s abort into "did not answer", no poll line', () => {
    assert.match(soon, /def deadline = System\.currentTimeMillis\(\) \+ answerMinutes \* 60 \* 1000L/);
    assert.match(soon, /waitUntil\(quiet: true\) \{ started \|\| System\.currentTimeMillis\(\) > deadline \}/);
    assert.ok(!/timeout\(/.test(soon), 'the watcher has no timeout step');
    assert.ok(!/catch/.test(soon), 'the watcher catches nothing: an abort stays an abort');
    assert.equal(soon.split('error "agent').length - 1, 1, 'one "did not answer", and only for a real expiry');
  });

  it('the work branch\'s line does not claim a stage that never got a node ran or ran out of its long bound', () => {
    assert.match(onAgentText, /def acquired = false/);
    assert.match(onAgentText, /node\(label\) \{\s+acquired = true\s+body\(\)/);
    assert.match(onAgentText, /if \(acquired\) \{\s+echo "agent '\$\{label\}': the stage failed or did not finish within \$\{minutes\} minutes: \$\{e\}"\s+\} else \{\s+echo "agent '\$\{label\}': the stage was stopped before it got a node/);
    assert.match(onAgentText, /throw e/, 'an abort is thrown again');
  });

  it('uses no plugin step to ask whether the agent is online (nodesByLabel is in no list of what this Jenkins has), and the onAgent header does not promise a fast failure', () => {
    assert.ok(!code.includes('nodesByLabel'));
    assert.match(raw, /It does NOT fail an offline agent quickly/);
    assert.ok(!/never holds a release for hours/.test(raw));
  });
});

describe('a tag never goes up with a platform image that cannot be pushed, and an incomplete release says so', () => {
  it('the agent is asked once more right before the tag, in a stage between the build of the image and the Release stage, that runs only for a release whose start check passed', () => {
    const ready = stageText('Platform agents ready');
    // a build with the platform image whose agent passed its start check AND that will release (a branch build that asked, or an UNSTABLE build, has nothing to tag)
    assert.match(ready, /if \(platformsNow && platformImagesDone\.contains\('arm64'\) && releasesNow\(scmVars, gitCred, version\)\) \{/);
    // through onAgentSoon: the ten minutes to start the stage on the agent hold here too, with 30 for the stage itself
    assert.match(ready, /onAgentSoon\('linux-arm64', 10, 30\)[\s\S]*unstash 'aim-ci-images'[\s\S]*sh 'node scripts\/ci-images\.mjs ready arm64'/);
    assert.ok(!/onAgent\(/.test(ready), 'no plain onAgent: its wait for the node counts against the long bound');
    assert.ok(!/parallel/.test(ready), 'one agent, nothing beside it');
    assert.ok(!/ci-images\.mjs (push|clean|build|check)/.test(ready), 'it only looks');
  });

  it('the push stage records what was pushed and keeps a failed push instead of throwing it: the Release verdict stage tells what is missing (the two deliveries after the tag are independent)', () => {
    const push = stageText('Push platform images');
    assert.equal(code.split("platformsPushed << ").length - 1, 1, 'recorded after the push returned');
    assert.match(push, /sh 'node scripts\/ci-images\.mjs push arm64'\s+\}\s+platformsPushed << 'arm64'/);
    assert.match(push, /\} catch \(e\) \{[\s\S]*if \(!platformsPushed\.contains\(key\)\) \{ notPushed << key \}[\s\S]*pushFailure = e\s+pushNotPushed = notPushed/);
    assert.ok(!/throw/.test(push), 'a failed push is kept, and thrown by the Release verdict stage, after the archive was attempted too');
    assert.ok(!/IS INCOMPLETE/.test(push), 'one text, in one place: the Release verdict stage');
    assert.ok(push.indexOf("onAgent('linux-arm64', 30)") < push.indexOf('pushFailure = e'), 'kept after the push ended');
  });

  it('prints what the arm64 engine holds after the clean, for the owner\'s decision on its build cache, without pruning anything', () => {
    assert.match(stageText('Push platform images'), /ci-images\.mjs clean arm64'\s+\}[\s\S]*sh 'docker system df \|\| true'/);
  });
});

describe('the stash the agents unstash', () => {
  it('holds every file the push and clean steps load: ci-images.mjs imports only node: modules and ci-release.mjs', () => {
    const stash = /stash name: 'aim-ci-images', includes: '([^']+)'/.exec(code)?.[1].split(',');
    assert.deepEqual(stash, ['scripts/ci-images.mjs', 'scripts/ci-release.mjs']);
    for (const file of stash) {
      const imports = [...readFileSync(path.join(ROOT, file), 'utf8').matchAll(/^import [^\n]* from '([^']+)';$/gm)].map((m) => m[1]);
      for (const from of imports) assert.ok(from.startsWith('node:') || stash.includes(`scripts/${from.slice(2)}`), `${file} imports ${from}, which the stash does not hold`);
    }
  });
});

describe('the release decision, the kill switch and the cleanup of a killed stage', () => {
  it('has ONE copy of "will this build release" (releasesNow); the Platform agents ready stage calls it, and a second copy of its conditions fails this test', () => {
    assert.equal(code.split('scmVars?.GIT_COMMIT && gitCred').length - 1, 1, 'the conditions are written once');
    assert.equal(code.split('def releasesNow(').length - 1, 1);
    assert.equal(code.split('releasesNow(scmVars, gitCred, version)').length - 1, 1, 'called once: by the stage that looks at the agents before the tag');
    assert.ok(stageText('Platform agents ready').includes('releasesNow(scmVars, gitCred, version)'));
    assert.ok(!/def willRelease/.test(code));
  });

  it('the Release stage runs the gate before the tag: it reads whether this build makes platform images and the platforms whose check passed, which each agent block records', () => {
    const release = stageText('Release');
    const gate = release.indexOf("sh 'node scripts/ci-images.mjs gate'");
    assert.ok(gate > 0, 'the gate is in the Release stage');
    assert.ok(gate < release.indexOf("sh 'node scripts/ci-release.mjs'\n"), 'and runs before the tag is made');
    // a build with no platform images (a sprint branch) is gated 'off' and never refused; one that makes them must have both
    assert.match(release, /def gateMode = platformsNow \? 'on' : 'off'\s+withEnv\(\["PLATFORM_IMAGES=\$\{gateMode\}", "PLATFORM_IMAGES_DONE=\$\{platformImagesDone\.join\(','\)\}"\]\) \{\s+sh 'node scripts\/ci-images\.mjs gate'/);
    assert.match(platformText, /sh 'node scripts\/ci-images\.mjs check arm64'\n\s+platformImagesDone << 'arm64'/, 'recorded only after the check passed');
    assert.equal(code.split('platformImagesDone <<').length - 1, 1);
    assert.ok(!code.includes('platformImagesBuilt'), 'one record of what was built: the per-platform list');
  });

  it('AIM_PLATFORM_IMAGES: read first (the Version stage, by scripts/ci-images.mjs mode), off says so in the log and the build description, and no platform stage runs (platformsWanted answers false before anything else)', () => {
    const version = stageText('Version');
    assert.ok(version.indexOf("platformImages = sh(returnStdout: true, script: 'node scripts/ci-images.mjs mode').trim()") >= 0);
    assert.ok(version.indexOf('ci-images.mjs mode') < version.indexOf('gitCred'), 'before anything else of the stage');
    assert.match(version, /if \(platformImages == 'off'\) \{\s+currentBuild\.description = 'linux\/amd64 only, no arm64 image and no Windows app \(AIM_PLATFORM_IMAGES=off\)'\s+echo 'AIM_PLATFORM_IMAGES=off: THIS BUILD HAS NO ARM64 IMAGE/);
    assert.ok(version.indexOf("platformImages == 'off'") < version.indexOf('platformsWanted('), 'the switch is read before the decision');
    assert.match(code, /def platformImages = 'on'/, 'the default is on: the arm64 image is required of a build that makes platform images');
    assert.match(raw, /AIM_PLATFORM_IMAGES {4}unset or 'on'/);
    assert.match(raw, /AIM_PLATFORM_IMAGES {4}unset or 'on'[^\n]*\n[^\n]*image and the Windows app \(the default\); 'off': this build is linux\/amd64 only, with NO ARM64 IMAGE AND NO WINDOWS APP/, 'the header says the switch takes the Windows app away too');
  });

  it('a failed or aborted platform build is cleaned at once from the controller (container by name first), not only at the pipeline end', () => {
    const clean = code.slice(code.indexOf('def cleanPlatformImages'), code.indexOf('def platformsWanted'));
    assert.match(clean, /built\.remove\(key\)/, 'a cleaned platform leaves the list, so the pipeline finally does not clean it twice');
    assert.equal(code.split('cleanPlatformImages(platformsBuilt, imageEnv)').length - 1, 4, 'the platforms\' catch, the join\'s catch, the Push stage\'s else and the pipeline\'s finally');
  });

  it('sweeps leftovers of an earlier aborted run at the START of the agent\'s work, right after the engine check, before anything is built', () => {
    assert.equal(platformText.split('ci-images.mjs sweep').length - 1, 1);
    const [engine, sweep, build] = ["engine arm64'", "sweep arm64'", "build arm64'"].map((word) => armText.indexOf(word));
    assert.ok(engine < sweep && sweep < build);
  });
});

/** The lane's stages, in the order they run; each is one step, so the build page shows where the lane stopped. */
const LANE = [
  ['Windows app: free the workspace', "bat 'node scripts/ci-holders.mjs free'", 15],
  ['Windows app: checkout', null, 10],
  ['Windows app: install', "bat 'corepack pnpm install --frozen-lockfile'", 20],
  ['Windows app: tools:fetch', "bat 'corepack pnpm tools:fetch'", 20],
  ['Windows app: version', "bat 'node scripts/ci-desktop.mjs stamp'", 2],
  ['Windows app: preflight:app', "bat 'corepack pnpm preflight:app --fetch'", 45],
  ['Windows app: build:desktop', "bat 'corepack pnpm build:desktop --fetch'", 60],
  ['Windows app: install check', "bat 'node scripts/install-check.mjs'", INSTALL_CHECK_MINUTES],
  ['Windows app: collect', "bat 'node scripts/ci-desktop.mjs collect'", 5],
  ['Windows app: version back', "bat 'node scripts/ci-desktop.mjs unstamp'", 2],
  ['Windows app: test:scripts', "bat 'corepack pnpm test:scripts'", 30],
  ['Windows app: test:ci:lane', "bat 'corepack pnpm test:ci:lane'", 75],
  ['Windows app: preflight:native', "bat 'corepack pnpm preflight:native'", 20],
  ['Windows app: preflight:lane:native', "bat 'corepack pnpm preflight:lane:native'", 30],
  ['Windows app: hand over', null, 45],
];
const APP_STAGES = ['version', 'preflight:app', 'build:desktop', 'install check', 'collect'];
const TEST_STAGES = ['test:scripts', 'test:ci:lane', 'preflight:native', 'preflight:lane:native'];
const CLEAN_STAGE = 'Windows app: leave the desktop clean';
const CLEAN_MINUTES = 5;
const CHECK_CLEAN_STAGE = 'Windows app: install check clean';
const sumOf = (numbers) => numbers.reduce((sum, n) => sum + n, 0);
/** The text of the block whose `{` is the first one at or after `from`, braces included (Groovy's `${...}` inside it is balanced). */
function blockFrom(source, from) {
  const open = source.indexOf('{', from);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') depth -= 1;
    if (depth === 0) return source.slice(open, i + 1);
  }
  throw new Error('the block never closes');
}

describe('the Windows app lane (on main or on request, beside the tests, in one node block of the windows-desktop agent)', () => {
  it('runs these stages in this order, each its own stage with its own command: install, tools:fetch, the stamp, the smoke, the build, the collect, the stamp undone, the tests, then the hand-over', () => {
    inOrder(desktopText, LANE.map(([name]) => `stage('${name}') {`));
    for (const [name, command] of LANE) {
      if (command !== null) assert.ok(stageText(name).includes(command), `${name} runs ${command}`);
    }
    // the files are collected early (the record names them) and handed over at the END: the hand-over is the stash alone, so the controller is not asked to take several hundred megabytes while it is still in its analysis
    const handOver = stageText('Windows app: hand over');
    assert.ok(handOver.includes("stageTimeout('Windows app: hand over', 45) {"), 'the hand-over has 45 minutes');
    assert.ok(handOver.indexOf("stash name: 'aim-desktop', includes: 'aim-desktop/*,aim-desktop-record.json'\n") > handOver.indexOf('stageTimeout('), 'the stash, inside that bound');
    assert.ok(!/\bbat\b(?!\(returnStatus: true, script: ('node scripts\/ci-desktop\.mjs handover-size'|"node scripts\/ci-desktop\.mjs handover-rate ))/.test(handOver), 'the hand-over runs no command but the two information lines');
    assert.equal(code.split("stash name: 'aim-desktop'").length - 1, 1, 'the one stash of the lane is in the hand-over');
    assert.ok(!stageText('Windows app: collect').includes('stash'), 'collecting does not stash');
  });

  it('runs the four app stages (the stamp, the smoke, the build, the collect) right after tools:fetch and BEFORE the four test stages, and the hand-over after the last of them, so a failure in the newest stages is known in minutes', () => {
    inOrder(desktopText, ["bat 'corepack pnpm tools:fetch'", ...APP_STAGES.map((name) => `stage('Windows app: ${name}') {`), ...TEST_STAGES.map((name) => `stage('Windows app: ${name}') {`), "stage('Windows app: hand over') {"]);
    assert.match(desktopText, /withEnv\(laneEnv\) \{\s+stage\('Windows app: free the workspace'\) \{[\s\S]*?\}\s+stage\('Windows app: checkout'\)/);
    assert.match(desktopText, /def laneEnv = \['COREPACK_ENABLE_DOWNLOAD_PROMPT=0', 'CI=true', 'CYPRESS_INSTALL_BINARY=0'\]/);
  });

  it('runs the install check right after the build and before the collect, under the version\'s env, as a command whose failure fails the lane, with the bound the script\'s own waits need', () => {
    inOrder(desktopText, ["stage('Windows app: build:desktop') {", "stage('Windows app: install check') {", "stage('Windows app: collect') {"]);
    const check = stageText('Windows app: install check');
    assert.ok(check.includes("stageTimeout('Windows app: install check', " + INSTALL_CHECK_MINUTES + ') {'), 'the stage has the minutes scripts/install-check.mjs says its waits and clean-up need');
    assert.ok(check.includes("withEnv(['AIM_INSTALL_CHECK=lane']) {"), 'the opt-in the script requires before it uninstalls anything');
    assert.deepEqual([...check.matchAll(/\bbat\b[^\n]*/g)].map((m) => m[0]), ["bat 'node scripts/install-check.mjs'"], 'one command, no returnStatus: a red check fails the stage, the lane and the build');
    assert.ok(!/returnStatus|catch|catchError/.test(check), 'nothing in the stage turns a failure into a pass');
    const stamp = desktopText.indexOf("stage('Windows app: version') {");
    const undo = desktopText.indexOf("stage('Windows app: version back') {");
    const at = desktopText.indexOf("stage('Windows app: install check') {");
    assert.ok(stamp < at && at < undo, 'between the stamp and its undo, where VERSION is set (the check names the installer by it)');
  });

  it('runs the install check\'s own clean-up at the end of the lane, first in the finally and in its own try, before the desktop\'s: --clean under the same opt-in, its own bound, a non-zero exit is a failure of the lane (a killed stage leaves AIM running through the shell)', () => {
    const clean = stageText(CHECK_CLEAN_STAGE);
    assert.ok(clean.includes(`stageTimeout('${CHECK_CLEAN_STAGE}', ${CHECK_CLEAN_MINUTES}) {`), 'the minutes scripts/install-check.mjs says its --clean needs');
    assert.match(clean, /if \(fileExists\('scripts\/install-check\.mjs'\)\) \{\s+withEnv\(\['AIM_INSTALL_CHECK=lane'\]\) \{\s+def cleanStatus = bat\(returnStatus: true, script: 'node scripts\/install-check\.mjs --clean'\)/);
    assert.match(clean, /if \(cleanStatus != 0\) \{\s+leftover = "[^"]*a failure of the lane"\s+currentBuild\.description = leftover/);
    assert.ok(desktopText.indexOf(CHECK_CLEAN_STAGE) < desktopText.indexOf(`stage('${CLEAN_STAGE}') {`), 'FIRST in the finally: a leftover AIM\'s windows are gone before the desktop is judged');
    const tried = desktopText.slice(desktopText.indexOf(`stage('${CHECK_CLEAN_STAGE}') {`), desktopText.indexOf('} catch (cleanError) {'));
    assert.ok(!tried.includes(CLEAN_STAGE), 'the desktop\'s clean-up is outside the try: it runs whatever happened to the install check\'s');
    assert.match(desktopText, /\} catch \(cleanError\) \{\s+leftover = "[^"]*itself failed \(\$\{cleanError\}\)[^"]*a failure of the lane"\s+currentBuild\.description = leftover\s+\}/, 'its own failure is recorded in leftover, as a failed run of --clean is');
    assert.match(desktopText, new RegExp(String.raw`\} finally \{\s+try \{\s+stage\('${CHECK_CLEAN_STAGE}'\) \{[\s\S]*\}\s+\} catch \(cleanError\) \{[\s\S]*\}\s+stage\('${CLEAN_STAGE}'\) \{`), 'the install check\'s clean-up first in the finally, in its own try, then the desktop\'s');
    assert.ok(desktopText.indexOf(CHECK_CLEAN_STAGE) < desktopText.indexOf('desktopStashed = true'), 'before the lane counts as done');
    assert.match(desktopText, new RegExp(String.raw`\} finally \{[\s\S]*stage\('${CHECK_CLEAN_STAGE}'\) \{[\s\S]*stage\('${CLEAN_STAGE}'\) \{[\s\S]*\}\s+if \(leftover != null\)`), 'inside the finally, so it runs whatever happened');
  });

  it('archives the logs and the shell files a red app check kept (dist/desktop-smoke-logs) last in the finally, after both clean-ups of the shared desktop, through the one helper, called once, with an empty archive allowed (a green run keeps none)', () => {
    const call = "archiveSmokeLogs('dist/desktop-smoke-logs/**')";
    assert.equal(desktopText.split('archiveSmokeLogs(').length - 1, 1, 'one call in the lane');
    assert.equal(desktopText.split(call).length - 1, 1, 'with the folder the app check keeps its files in');
    assert.ok(!desktopText.includes('archiveArtifacts artifacts: \'dist'), 'the archive step is the helper\'s');
    const closing = desktopText.indexOf('} finally {');
    assert.ok(closing >= 0 && desktopText.indexOf("stage('Windows app: preflight:app') {") < closing, 'the app check runs inside the try, so the finally archives what a red one kept');
    const cleaned = desktopText.indexOf(`stage('${CLEAN_STAGE}') {`);
    assert.ok(desktopText.indexOf(`stage('${CHECK_CLEAN_STAGE}') {`) < cleaned && cleaned < desktopText.indexOf(call), 'after the install check\'s clean-up and the desktop\'s: an abort during the archive cannot skip them');
    assert.match(desktopText.slice(desktopText.indexOf(call)), /^archiveSmokeLogs\('dist\/desktop-smoke-logs\/\*\*'\)\s+\}\s+if \(leftover != null\)/, 'the last step of the finally: it closes right after');
    assert.ok(/def archiveSmokeLogs\(String pattern\) \{\s+try \{\s+archiveArtifacts artifacts: pattern, allowEmptyArchive: true/.test(code), 'an empty archive is allowed');
  });

  it('puts the version back before the tests (scripts/workspace-packages.test.mjs wants a root version of the form 1.N.0): no test stage between the stamp and its undo, all four after it', () => {
    const stamp = desktopText.indexOf("stage('Windows app: version') {");
    const undo = desktopText.indexOf("stage('Windows app: version back') {");
    assert.ok(stamp < undo);
    for (const name of TEST_STAGES) {
      assert.ok(desktopText.indexOf(`stage('Windows app: ${name}') {`) > undo, `${name} runs after the version is put back`);
      assert.ok(!desktopText.slice(stamp, undo).includes(`stage('Windows app: ${name}')`), `${name} never runs on a stamped tree`);
    }
    // between the stamp and its undo: the four app stages and nothing else (the collect among them: it runs on the stamped tree, with the release's number)
    const between = [...desktopText.slice(stamp, undo).matchAll(/stage\('([^']+)'\) \{/g)].map((m) => m[1]);
    assert.deepEqual(between, APP_STAGES.map((name) => `Windows app: ${name}`));
    assert.match(stageText('Windows app: version back'), /bat 'node scripts\/ci-desktop\.mjs unstamp'/);
  });

  it('asks for the windows-desktop agent through onAgentSoon: ten minutes to START, 639 for the work (the wait for the node, the three waits for a turn on the shared host and the gaps between stages count against it), and the sum of the steps\' own bounds leaves room in it', () => {
    assert.equal(desktopText.split(`onAgentSoon('windows-desktop', 10, ${WINDOWS_LANE_MINUTES})`).length - 1, 1);
    assert.equal(desktopText.split('onAgentSoon(').length - 1, 1);
    const bounds = [...desktopText.matchAll(/stageTimeout\('[^']+', (\d+)\)/g)].map((m) => Number(m[1]));
    assert.equal(sumOf(bounds), sumOf(LANE.map(([, , minutes]) => minutes)) + CLEAN_MINUTES + CHECK_CLEAN_MINUTES, 'the lane\'s steps and the two clean-ups');
    assert.equal(sumOf(bounds), 564, 'the steps\' own bounds and the clean-ups: the install check\'s 169 (the sum of its own waits, the silent update\'s and the restart update\'s included, and a clean-up that has to uninstall, 167.8, and a minute over: from its own table of bounds) and the 11 of its --clean, the test step\'s 75 minutes (no coverage, two workers), the two minutes of the version\'s undo, the five of the collect and the hand-over\'s 45 (a stash measured at 0.73 MB/s needs about 15.5 minutes for 680 MB) are part of it');
    assert.equal(WINDOWS_LANE_MINUTES, 639, 'the steps (564), the three waits for a turn on the shared host (20 each), the ten minutes the node may take to come and five for the gaps between stages');
    assert.equal(sumOf(bounds) + 3 * HOST_WAIT_WINDOWS_MINUTES + 10 + 5, WINDOWS_LANE_MINUTES, '564 + 3 x 20 + 10 + 5 = 639');
    assert.ok(sumOf(bounds) + 3 * HOST_WAIT_WINDOWS_MINUTES + 10 + 5 <= WINDOWS_LANE_MINUTES, 'a full wait at each of the three turns, the ten minutes for the node and the gaps fit in the lane\'s bound, so a hung step is reported as that step');
    for (const [name, , minutes] of LANE) assert.ok(stageText(name).includes(`stageTimeout('${name}', ${minutes}) {`), `${name} has its own bound, under its own name`);
  });

  it('puts every stage of the lane under stageTimeout and under no bare timeout, so a stage that runs out of its bound is named in the failure (the lane\'s total names only itself)', () => {
    assert.ok(!/\btimeout\(/.test(desktopText), 'no stage of the lane has a bound whose expiry is anonymous');
    const named = [...desktopText.matchAll(/stageTimeout\('([^']+)', \d+\) \{/g)].map((m) => m[1]);
    assert.deepEqual(named, [...LANE.map(([name]) => name), CHECK_CLEAN_STAGE, CLEAN_STAGE], 'one per stage, in the order they run, the two clean-ups last (the install check\'s first)');
    const helper = code.slice(at('def stageTimeout('), at('\n}\n', at('def stageTimeout(')) + 2);
    assert.match(helper, /def stageTimeout\(String name, int minutes, Closure body\) \{\s+def started = System\.currentTimeMillis\(\)\s+try \{\s+timeout\(time: minutes, unit: 'MINUTES'\) \{\s+body\(\)\s+\}\s+\} catch \(e\) \{/);
    // only an interruption that ran its whole bound (less 5 seconds: the wall clock here against the clock `timeout` runs on) is this stage's own expiry: a failed step, the lane's total running out while the stage was still inside its bound, or a user's abort passes on as it was
    assert.match(helper, /if \(e instanceof org\.jenkinsci\.plugins\.workflow\.steps\.FlowInterruptedException && System\.currentTimeMillis\(\) - started >= minutes \* 60 \* 1000L - 5000L\) \{\s+error "\$\{name\} did not finish within \$\{minutes\} minutes"\s+\}\s+throw e/);
  });

  it('logs the hand-over\'s size before the stash and its time and rate after it, so every platform build measures the controller\'s link: two information lines printed by scripts/ci-desktop.mjs, no JSON and no arithmetic in Groovy beyond a subtraction and a division by 1000', () => {
    const handOver = stageText('Windows app: hand over');
    assert.ok(!/JsonSlurper|readJSON|Math\.|as long/.test(handOver), 'the sandbox refused JsonSlurperClassic; the size and the rate come from the script');
    assert.deepEqual([...handOver.matchAll(/\bbat\b[^\n]*/g)].map((m) => m[0]), ["bat(returnStatus: true, script: 'node scripts/ci-desktop.mjs handover-size')", 'bat(returnStatus: true, script: "node scripts/ci-desktop.mjs handover-rate ${System.currentTimeMillis() - stashStarted}")'], 'the hand-over runs these two commands and no other, each asking for its exit status');
    const size = handOver.indexOf("script: 'node scripts/ci-desktop.mjs handover-size'");
    const started = handOver.indexOf('def stashStarted = System.currentTimeMillis()');
    const stash = handOver.indexOf("stash name: 'aim-desktop'");
    const rate = handOver.indexOf('script: "node scripts/ci-desktop.mjs handover-rate');
    assert.ok(size >= 0 && size < started && started < stash && stash < rate, 'the size, the start of the clock, the stash, then the time and the rate');
    // a line that cannot be printed never fails the hand-over, and no catch is left in the stage (a catch would also swallow an abort, or the bound expiring during the command): the exit status is read and a non-zero one is echoed
    assert.ok(!/\bcatch\b/.test(handOver), 'no catch in the hand-over');
    assert.match(handOver, /def sizeStatus = bat\(returnStatus: true, script: 'node scripts\/ci-desktop\.mjs handover-size'\)\s+if \(sizeStatus != 0\) \{\s+echo "hand over: the size line could not be printed \(exit \$\{sizeStatus\}\)"\s+\}/);
    assert.match(handOver, /def rateStatus = bat\(returnStatus: true, script: "node scripts\/ci-desktop\.mjs handover-rate \$\{System\.currentTimeMillis\(\) - stashStarted\}"\)\s+if \(rateStatus != 0\) \{\s+echo "hand over: the rate line could not be printed \(exit \$\{rateStatus\}\)"\s+\}/);
  });

  it('never wraps the stash in a catch, and when the stash itself runs out it says how long it had run (a finally that echoes only when the stash did not finish)', () => {
    const handOver = stageText('Windows app: hand over');
    const start = handOver.indexOf('def stashed = false');
    assert.ok(start >= 0, 'the flag the finally reads');
    const around = handOver.slice(start, handOver.indexOf('handover-rate'));
    assert.match(around, /^def stashed = false\s+try \{\s+stash name: 'aim-desktop', includes: 'aim-desktop\/\*,aim-desktop-record\.json'\s+stashed = true\s+\} finally \{\s+if \(!stashed\) \{\s+echo "hand over: the stash ran \$\{System\.currentTimeMillis\(\) - stashStarted\} ms and did not finish"\s+\}\s+\}/);
    assert.ok(!around.includes('catch'), 'a failed or expired stash fails the stage as it did');
  });

  it('names a stage that ran out of its bound in the lane\'s failure line: onAgent\'s line ends in the exception, which carries the stage\'s name', () => {
    assert.match(code, /did not finish within \$\{minutes\} minutes: \$\{e\}"/);
  });

  it('runs the Windows tests WITHOUT coverage and with two workers (the 2-core agent ran out of 40 minutes with coverage and one worker): the stage calls the root script test:ci:lane, which is vitest run --maxWorkers=2 and nothing more; the controller\'s own gate still runs test:ci', () => {
    const scripts = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
    assert.equal(scripts['test:ci:lane'], 'vitest run --maxWorkers=2');
    assert.ok(!scripts['test:ci:lane'].includes('coverage'), 'no coverage in the lane: the controller\'s test:ci feeds SonarQube');
    assert.equal(scripts['test:ci'], 'vitest run --coverage', 'the controller\'s and the gate\'s command is unchanged');
    assert.ok(!/test:ci(?!:lane)/.test(desktopText), 'the lane never calls the coverage run');
    assert.ok(code.includes("runGated('pnpm test:ci')"), 'the controller\'s stage still runs the coverage run');
  });

  it('is ONE node block with a bat step each: one workspace serves every step, nothing runs beside it, and no sh step is asked of a Windows agent', () => {
    assert.ok(!/\bnode\(|onAgent\(|parallel/.test(desktopText), 'no second node block and nothing in parallel: one executor, one window at a time');
    assert.ok(!/\bsh\b/.test(desktopText), 'bat only');
    assert.equal(desktopText.split('checkout scm').length - 1, 1, 'one checkout, at the controller\'s commit');
    assert.match(desktopText, /if \(got\.GIT_COMMIT != commit\) \{\s+error "windows-desktop checked out \$\{got\.GIT_COMMIT\}, not the built commit \$\{commit\}"/);
  });

  it('starts no Windows container image: nothing in the lane talks to docker', () => {
    assert.ok(!/docker/i.test(desktopText), 'the Windows container image is gone; the lane builds an app, not an image');
  });

  it('gives the tests only what pnpm needs, and VERSION only to the steps that make the artifacts (stamp, smoke, build, collect): the tests, the undo and the hand-over do not see BRANCH_NAME, VERSION, SHA or TARGET', () => {
    assert.ok(!/imageEnv/.test(desktopText), 'the arm64 lane\'s environment is not the Windows lane\'s');
    assert.match(desktopText, /withEnv\(\["VERSION=\$\{version\}"\]\) \{\s+stage\('Windows app: version'\)/);
    // the block of the version's environment, from its own opening brace to the brace that closes it: a stage moved inside it is in this text, a stage outside it is not
    const versioned = blockFrom(desktopText, desktopText.indexOf('"]) {', desktopText.indexOf('withEnv(["VERSION=')));
    const staged = [...versioned.matchAll(/stage\('([^']+)'\) \{/g)].map((m) => m[1]);
    assert.deepEqual(staged, APP_STAGES.map((name) => `Windows app: ${name}`), 'exactly the four app stages run with VERSION');
    for (const name of ['checkout', 'install', 'tools:fetch', 'version back', ...TEST_STAGES, 'hand over']) {
      assert.ok(desktopText.includes(`stage('Windows app: ${name}') {`), `${name} is a stage of the lane`);
      assert.ok(!versioned.includes(`stage('Windows app: ${name}')`), `${name} runs without VERSION`);
    }
    assert.equal(desktopText.split('VERSION=').length - 1, 1);
  });

  it('frees the workspace BEFORE the checkout deletes it: the guard script comes from the controller\'s stash, runs under the lane opt-in, and its failure fails the lane (no returnStatus, no catch)', () => {
    inOrder(desktopText, ["stage('Windows app: free the workspace') {", "stage('Windows app: checkout') {"]);
    const free = stageText('Windows app: free the workspace');
    assert.ok(free.includes("stageTimeout('Windows app: free the workspace', 15) {"));
    assert.match(free, /unstash 'aim-ci-guard'\s+withEnv\(\['AIM_CI_GUARD=lane'\]\) \{\s+bat 'node scripts\/ci-holders\.mjs free'\s+\}/);
    assert.ok(!/returnStatus|catch|catchError/.test(free), 'a workspace that cannot be freed fails the lane with the script\'s own line');
    assert.ok(free.indexOf("unstash 'aim-ci-guard'") < free.indexOf('ci-holders.mjs free'), 'the script is there before it runs');
    assert.ok(stageText('Windows app: checkout').includes('deleteDir()'), 'the checkout still deletes the (now empty) workspace itself');
  });

  it('deletes the workspace in the checkout with a short bounded retry (the step before it may still have its own cmd.exe on the way out): three tries, five seconds apart, an abort or an expired bound is never retried, the last failure is thrown as before', () => {
    const checkout = stageText('Windows app: checkout');
    assert.equal(checkout.split('deleteDir()').length - 1, 1, 'one call');
    assert.ok(checkout.indexOf('deleteDir()') < checkout.indexOf('checkout scm'), 'before the checkout');
    const loop = checkout.slice(checkout.indexOf('for (int'), checkout.indexOf('def got = checkout scm'));
    assert.match(loop, /for \(int attempt = 1; attempt <= 3 && !deleted; attempt\+\+\) \{/);
    assert.match(loop, /try \{\s+deleteDir\(\)\s+deleted = true\s+\} catch \(deleteError\) \{/);
    assert.match(loop, /if \(deleteError instanceof org\.jenkinsci\.plugins\.workflow\.steps\.FlowInterruptedException \|\| attempt == 3\) \{\s+throw deleteError\s+\}/);
    assert.match(loop, /sleep time: 5, unit: 'SECONDS'/);
    assert.ok(!/retry\(|JsonSlurper|new File|\.eachFile/.test(loop), 'plain steps only: the sandbox allows nothing else');
    assert.ok(stageText('Windows app: checkout').includes("stageTimeout('Windows app: checkout', 10) {"), 'inside the checkout\'s own bound');
  });

  it('stashes the guard script on the controller for a build that makes platform work, and the stash holds a file that imports only node: modules', () => {
    const version = stageText('Version');
    assert.match(version, /stash name: 'aim-ci-guard', includes: 'scripts\/ci-holders\.mjs'/);
    assert.ok(version.indexOf('if (platformsNow) {') < version.indexOf("stash name: 'aim-ci-guard'"), 'only for a build with platform images');
    assert.equal(code.split("unstash 'aim-ci-guard'").length - 1, 1, 'unstashed once: by the lane\'s step');
    const imports = [...readFileSync(path.join(ROOT, 'scripts', 'ci-holders.mjs'), 'utf8').matchAll(/^import [^\n]* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.ok(imports.length > 0 && imports.every((from) => from.startsWith('node:')), `ci-holders.mjs imports ${imports.join(', ')}, and the stash holds that file alone`);
  });

  it('records the crash dialogs already open right after the checkout, so the clean-up does not charge an old one to the lane', () => {
    assert.match(stageText('Windows app: checkout'), /def got = checkout scm[\s\S]*bat 'node scripts\/ci-desktop\.mjs baseline'/);
  });

  it('tells a leftover or a new system dialog (clean exit 1: a failure of the lane) from a clean-up that could not tell (any other exit: not a finding about the smoke)', () => {
    const clean = stageText(CLEAN_STAGE);
    assert.match(clean, /if \(status == 1\) \{\s+leftover = "[^"]*a failure of the lane"\s+currentBuild\.description = leftover\s+\} else if \(status != 0\) \{\s+leftover = "[^"]*could not tell whether the shared desktop is clean \(exit \$\{status\}[^"]*not a finding about the smoke"\s+currentBuild\.description = leftover\s+\}/);
  });

  it('stops at the step that fails: no catchError around a step (the stages after it never start, so the stage view does not show them), and the one in the lane is the red marker\'s', () => {
    assert.equal(desktopText.split('catchError(').length - 1, 1);
    assert.match(desktopText, /stage\('Windows app failed'\) \{\s+catchError\(buildResult: 'SUCCESS', stageResult: 'FAILURE'\) \{\s+error "[^"]*"\s+\}\s+\}/);
  });

  it('leaves the desktop clean in a finally whatever happened, and a leftover fails the lane (a failure of the lane, said in the description)', () => {
    assert.match(desktopText, new RegExp(String.raw`\} catch \(cleanError\) \{[\s\S]*\}\s+stage\('${CLEAN_STAGE}'\) \{`), 'in the finally, right after the install check\'s own clean-up (which is in its own try)');
    const clean = stageText(CLEAN_STAGE);
    assert.ok(clean.includes(`stageTimeout('${CLEAN_STAGE}', ${CLEAN_MINUTES}) {`));
    assert.match(clean, /if \(fileExists\('scripts\/ci-desktop\.mjs'\)\) \{\s+def status = bat\(returnStatus: true, script: 'node scripts\/ci-desktop\.mjs clean'\)/);
    assert.match(clean, /if \(status != 0\) \{\s+leftover = "[^"]*"\s+currentBuild\.description = leftover/);
    assert.match(desktopText, /\} finally \{[\s\S]*\}\s+if \(leftover != null\) \{\s+error leftover\s+\}\s+desktopStashed = true/, 'delivered only when the desktop is clean too');
    assert.ok(desktopText.indexOf(CLEAN_STAGE) > desktopText.indexOf("stage('Windows app: hand over')"), 'the clean-up is the last thing the lane does');
  });

  it('counts the lane as done only after its LAST stage and the clean-up, and the stash of the hand-over is read by one stage only, which asks for that', () => {
    const lastStage = at("stage('Windows app: hand over') {");
    const done = at('desktopStashed = true');
    assert.ok(done > at(`stage('${CLEAN_STAGE}') {`) && done > lastStage, 'set after the last stage and the clean-up');
    assert.equal(code.split('desktopStashed = true').length - 1, 1);
    // the stash is made by the LAST stage and unstashed in one place, behind desktopStashed: a lane that failed before it made no stash, and one that failed in the clean-up never set the flag
    assert.equal(code.split("unstash 'aim-desktop'").length - 1, 1);
    assert.match(stageText('Windows app ready'), /if \(platformsNow && desktopStashed && [^\n]*\) \{\s+unstash 'aim-desktop'/);
    assert.ok(at('throw desktopFailure') < at("stage('Windows app ready') {"), 'a failed lane ends the build before that stage');
  });

  it('ends normally with its failure kept, like the platform lane: a failed controller stage stops it (failFast), its own failure is thrown after the join, before the tag', () => {
    assert.match(desktopText, /\} catch \(e\) \{\s+echo "the Windows app: the build ended early: \$\{e\}"\s+desktopFailure = e\s+stage\('Windows app failed'\)/);
    assert.ok(!/throw/.test(desktopText.replace('throw deleteError', '')), 'the lane never throws: only the join does (the one rethrow is the checkout delete handing its own failure on, which the catch below keeps)');
    assert.equal(desktopText.split('throw deleteError').length - 1, 1);
    assert.match(code, /if \(platformFailure != null\) \{[^}]*\}\s+if \(desktopFailure != null\) \{\s+echo '[^']*'\s+throw desktopFailure\s+\}/);
    assert.ok(at('throw desktopFailure') < at("stage('Platform agents ready') {"));
    assert.equal(code.split('desktopFailure = ').length - 1, 2, 'declared, then kept by the lane');
  });

  it('records the lane as delivered only after the stash and the clean-up: the flag the controller\'s stage reads', () => {
    assert.equal(code.split('desktopStashed = true').length - 1, 1);
    assert.match(code, /def desktopStashed = false/);
  });
});

/** The x64 AppImage lane: the function the top-level parallel runs as its third lane (it sits after the Version stage, before the Windows app lane's function). */
const appImageText = code.slice(at('def appImageStages() {'), at('def desktopStages() {'));
/** What the build stage is given: 45 minutes, and the anywhere stage 15 (the wait for the controller's install counts against it); the analysis waits for both. */
const APPIMAGE_BUILD_MINUTES = 45;
const APPIMAGE_ANYWHERE_MINUTES = 15;
/** The stage on the Linux desktop agent: the wait for the agent (up to ten), the checkout's 5, the install's 15, the wait for the check's turn on the shared host, the check's own minutes (scripts/desktop-check-linux.mjs says them from its table of bounds) and five for the gaps between the stages. */
const DESKTOP_CHECK_LANE_MINUTES = 10 + 5 + 15 + HOST_WAIT_LINUX_MINUTES + CHECK_MINUTES + 5;
const DESKTOP_CHECK_BOUNDS = [['AppImage desktop: x64 checkout', 5], ['AppImage desktop: x64 install', 15], ['AppImage desktop: x64 check', CHECK_MINUTES]];
/** The lane's function up to the stage on the desktop agent: what runs on the node the build holds. */
const nodeLaneText = appImageText.slice(0, appImageText.indexOf('def commit = scmVars.GIT_COMMIT'));
/** The stage on the desktop agent: from the commit it checks out to the lane's catch. */
const linuxDesktopText = appImageText.slice(appImageText.indexOf('def commit = scmVars.GIT_COMMIT'), appImageText.lastIndexOf('} catch (e) {'));
/** The names of what one build leaves in Docker (scripts/appimage-build.mjs makes them from the container's name). */
const anywhereNames = await import('./appimage-anywhere.mjs');
const APPIMAGE_NAME = 'aim-appimage-x64-${env.BUILD_NUMBER}';

describe('the x64 AppImage lane (on main or on request, beside the tests, never beside the code analysis)', () => {
  it('is the third lane of the one parallel, before the Windows app lane\'s: the lanes map ends with appimage then desktop, and the function is named in its definition and the map alone', () => {
    assert.match(code, /def lanes = \['controller': \{ controllerStages\(\) \}, 'platforms': \{ platformStages\(\) \}, 'appimage': \{ appImageStages\(\) \}, 'desktop': \{ desktopStages\(\) \}\]/);
    assert.equal(code.split('appImageStages').length - 1, 2, 'its definition and the lanes map');
    assert.match(code, /if \(platformsNow\) \{[\s\S]*def lanes = /, 'only a build with platform work has the lane');
    assert.match(code, /\} else \{\s+controllerStages\(\)\s+\}/, 'a plain branch build runs the controller\'s stages alone');
  });

  it('sits after the Version stage and before the Windows app lane\'s function (a spot where no pinned slice moves), and the controller\'s slice still ends where the platforms\' begins', () => {
    const order = [at("stage('Version') {"), at('def appImageStages() {'), at('def desktopStages() {'), at('def controllerStages() {'), at('def platformStages() {'), at('def lanes = ')];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  it('has three stages in this order, each under its own named bound and no bare timeout: the build (45 minutes), the check with the stash (15) and the desktop check (checkout 5, install 15, and the check\'s own minutes)', () => {
    inOrder(appImageText, ["stage('AppImage: x64') {", "stage('AppImage anywhere: x64') {", "stage('AppImage desktop: x64') {"]);
    assert.deepEqual([...appImageText.matchAll(/stage\('([^']+)'\) \{/g)].map((m) => m[1]), ['AppImage: x64', 'AppImage anywhere: x64', 'AppImage desktop: x64', 'x64 AppImage lane failed']);
    assert.ok(stageText('AppImage: x64').includes(`stageTimeout('AppImage: x64', ${APPIMAGE_BUILD_MINUTES}) {`));
    assert.ok(stageText('AppImage anywhere: x64').includes(`stageTimeout('AppImage anywhere: x64', ${APPIMAGE_ANYWHERE_MINUTES}) {`));
    assert.deepEqual([...appImageText.matchAll(/stageTimeout\('([^']+)', (\d+)\)/g)].map((m) => [m[1], Number(m[2])]), [['AppImage: x64', 45], ['AppImage anywhere: x64', 15], ...DESKTOP_CHECK_BOUNDS]);
    assert.ok(!/\btimeout\(/.test(appImageText), 'a bound that runs out names its stage');
  });

  it('builds with scripts/appimage-build.mjs: x64, this build\'s version, into aim-appimage, under a 3 GB memory cap and a name made from the build number', () => {
    const build = stageText('AppImage: x64');
    assert.ok(appImageText.includes(`def name = "${APPIMAGE_NAME}"`));
    assert.deepEqual([...build.matchAll(/\bsh\b[^\n]*node scripts\/appimage-build\.mjs[^\n]*/g)].map((m) => m[0]), ['sh "node scripts/appimage-build.mjs --arch x64 --version ${version} --out aim-appimage --memory 3g --name ${name}"']);
    assert.ok(!/--pull/.test(build), 'the build\'s script has no such flag');
  });

  it('first sweeps what an earlier build left behind when it died with the controller, as the arm64 lane does: the build\'s containers, then its smoke images, by name filter, each ending in || true, before the build\'s bound opens', () => {
    const build = stageText('AppImage: x64');
    const sweep = build.slice(0, build.indexOf('try {'));
    assert.match(sweep, /^stage\('AppImage: x64'\) \{\s+sh 'docker ps -aq --filter name=aim-appimage-x64- \| xargs -r docker rm -f \|\| true'\s+sh 'docker image ls -q --filter "reference=aim-appimage-smoke:aim-appimage-x64-\*" \| xargs -r docker image rm -f \|\| true'\s+$/);
    assert.ok(build.indexOf('docker image ls') < build.indexOf('node scripts/appimage-build.mjs'), 'before the build');
    assert.equal(smokeImageTag('aim-appimage-x64-7'), 'aim-appimage-smoke:aim-appimage-x64-7', 'the script\'s own image tag is the one the filter names');
  });

  it('starts right after Version: the build stage waits for nothing, and runs no install of its own (the lane shares the controller\'s workspace)', () => {
    assert.ok(!/waitUntil/.test(stageText('AppImage: x64')), 'nothing is waited for before the build');
    assert.ok(nodeLaneText.length > 0 && nodeLaneText.includes("stage('AppImage anywhere: x64')"), 'the slice holds both stages of the node\'s work');
    assert.ok(!/pnpm|corepack|npm |tools:fetch|deleteDir|checkout/.test(nodeLaneText), 'no install, no tools, no second checkout, no workspace delete: the controller\'s Install stage serves the one workspace');
    assert.ok(!/\bnode\(|onAgent|label|linux-arm64|windows|agent/.test(nodeLaneText.replace(/appimage/gi, '')), 'no agent: the build and the six-image check run on the node the build holds (the desktop stage after them has its own agent)');
  });

  it('removes in a finally, by name, whatever the script did: both smoke containers, the copy-out container, the smoke image, then the build container (the script\'s own order), each docker command ending in || true; the cache volumes and the build image stay', () => {
    const build = stageText('AppImage: x64');
    assert.match(build, /\} finally \{\s+archiveSmokeLogs\('aim-appimage\/smoke-logs-\*\/\*\*'\)\s+sh "docker rm -f \$\{name\}-smoke-on \|\| true"\s+sh "docker rm -f \$\{name\}-smoke-off \|\| true"\s+sh "docker rm -f \$\{name\}-copy \|\| true"\s+sh "docker image rm -f aim-appimage-smoke:\$\{name\} \|\| true"\s+sh "docker rm -f \$\{name\} \|\| true"\s+\}/);
    assert.ok(build.indexOf('node scripts/appimage-build.mjs') < build.indexOf('} finally {'));
    assert.ok(!/prune|docker rmi|aim-appimage-build|aim-appimage-(pnpm|tools|packager)/.test(appImageText), 'the caches are what makes the next build fast');
    assert.deepEqual([...appImageText.matchAll(/\bdocker\b[^\n'"|]*/g)].map((m) => m[0].trim()), ['docker ps -aq --filter name=aim-appimage-x64-', 'docker rm -f', 'docker image ls -q --filter', 'docker image rm -f', 'docker rm -f ${name}-smoke-on', 'docker rm -f ${name}-smoke-off', 'docker rm -f ${name}-copy', 'docker image rm -f aim-appimage-smoke:${name}', 'docker rm -f ${name}', 'docker ps -aq --filter name=aim-anywhere-x64-', 'docker rm -f', 'docker volume ls -q --filter name=aim-anywhere-x64-', 'docker volume rm -f'], 'docker is named by the removals of the two stages only');
  });

  it('archives the logs a red smoke left (smoke-logs-* in the out folder) on the build page through one helper, first in the finally of each build stage, with an empty archive allowed (a green build has none), and archives nothing else of the AppImage lanes', () => {
    const helper = code.slice(at('def archiveSmokeLogs(String pattern) {'), at('def onAgent(') > at('def archiveSmokeLogs(String pattern) {') ? at('def onAgent(') : code.length);
    assert.match(helper, /^def archiveSmokeLogs\(String pattern\) \{\s+try \{\s+archiveArtifacts artifacts: pattern, allowEmptyArchive: true\s+\} catch \(e\) \{/);
    assert.equal(code.split('archiveArtifacts artifacts: pattern').length - 1, 1, 'the one archive step of the logs is the helper\'s');
    const call = "archiveSmokeLogs('aim-appimage/smoke-logs-*/**')";
    for (const name of ['AppImage: x64', 'AppImage: arm64']) {
      const build = stageText(name);
      assert.equal(build.split('archiveSmokeLogs(').length - 1, 1, `${name}: one call`);
      assert.equal(build.split(call).length - 1, 1, `${name}: it passes the AppImage lanes' own pattern`);
      assert.ok(!build.includes('archiveArtifacts'), `${name}: the archive step is the helper's`);
      const closing = build.indexOf('} finally {');
      assert.ok(build.indexOf('node scripts/appimage-build.mjs') < closing, 'the build is inside the try');
      assert.ok(closing >= 0 && closing < build.indexOf(call) && build.indexOf(call) < build.indexOf('sh "docker rm -f', closing), 'first in the finally, before any container is removed');
    }
    assert.ok(!appImageText.includes('archiveArtifacts') && !armText.includes('archiveArtifacts'), 'the lanes archive the logs only through the helper');
    assert.ok(!/allowEmptyArchive: false/.test(helper), 'a green build has no logs, and must not fail for it');
  });

  it('says so when the archive of the logs fails and changes nothing else: the helper catches the failure and echoes it, throws an abort again, so the stage\'s own error stays the one reported and the removals after it still run', () => {
    const start = at('def archiveSmokeLogs(String pattern) {');
    const helper = code.slice(start, code.indexOf('\n}\n', start) + 2);
    assert.match(helper, /\} catch \(e\) \{\s+if \(e instanceof org\.jenkinsci\.plugins\.workflow\.steps\.FlowInterruptedException\) \{\s+throw e\s+\}\s+echo "the logs of the smoke could not be archived: \$\{e\}"\s+\}\s+\}$/);
    assert.ok(!/\berror\b|currentBuild|unstable/.test(helper), 'it neither fails the build nor marks it');
  });

  it('keeps its comment on the AppImage stages true about the archive: it says the logs of a red smoke are archived on the build page', () => {
    assert.equal(raw.split('the logs of a red smoke are archived on the build page').length - 1, 2, 'one sentence in the comment of each lane');
    assert.ok(raw.includes('A failure of the archive step itself is said and nothing else'), 'the helper\'s comment says what a failed archive does');
  });

  it('sets the flag the code analysis waits for true before the build starts and clears it in a finally that closes the whole lane: after the check and its stash, and on any failure or abort', () => {
    assert.match(appImageText, /try \{\s+appImageRunning = true\s+stage\('AppImage: x64'\) \{/);
    assert.match(appImageText, /\} finally \{\s+appImageRunning = false\s+\}\s+def commit = scmVars\.GIT_COMMIT\s+onAgentSoon\('linux-desktop'/, 'cleared before the stage on the other machine: the analysis never waits for it');
    assert.ok(appImageText.indexOf("stash name: 'aim-appimage-x64'") < appImageText.indexOf('appImageRunning = false'), 'cleared after the stash');
    assert.ok(appImageText.indexOf("stage('AppImage anywhere: x64')") < appImageText.indexOf('appImageRunning = false'), 'cleared after the check');
    assert.ok(!/appImageRunning/.test(linuxDesktopText), 'the desktop stage neither sets nor reads the flag');
    assert.equal(code.split('appImageRunning = true').length - 1, 1);
    assert.equal(code.split('appImageRunning = false').length - 1, 2, 'its declaration and the finally');
    assert.ok(code.indexOf('@Field def appImageRunning = false') < at('\nnode {'), 'a script field, made before the main block, with the lane\'s other flags');
    assert.equal(appImageText.split('appImageRunning').length - 1, 2, 'the lane sets it and clears it, and reads it nowhere');
    assert.ok(!code.includes('appImageBuilding'), 'the flag covers the lane, and its name says so');
  });

  it('makes the code analysis wait, before anything else of its stage, until no AppImage lane is running, inside a stage bound equal to both of the lane\'s stages together, and says how long it waited: the one wait on this flag', () => {
    const sonar = stageText('SonarQube Analysis');
    const waits = [...code.matchAll(/waitUntil\(quiet: true\) \{ ([^}]*) \}/g)].map((m) => m[1]);
    assert.deepEqual(waits, ['started || System.currentTimeMillis() > deadline', 'dependenciesInstalled', '!appImageRunning'], 'the agent watcher\'s, the check\'s wait for the install, and the analysis\'s wait: no other wait');
    assert.equal(code.split('!appImageRunning').length - 1, 1);
    assert.equal(code.split('appImageRunning').length - 1, 4, 'declared, set true, cleared in the finally, and read by the wait');
    assert.match(sonar, /^stage\('SonarQube Analysis'\) \{\s+if \(platformsNow\) \{\s+def waitStarted = System\.currentTimeMillis\(\)\s+stageTimeout\('SonarQube Analysis: wait for the AppImage lane', 60\) \{\s+waitUntil\(quiet: true\) \{ !appImageRunning \}\s+\}\s+echo "[^"]*\$\{System\.currentTimeMillis\(\) - waitStarted\}[^"]*"\s+\}\s+def scannerHome = tool 'SonarScanner'/, 'the wait is for a build that runs the lane; any other build goes straight to the scan, as it did');
    assert.equal(Number(/stageTimeout\('SonarQube Analysis: wait for the AppImage lane', (\d+)\)/.exec(sonar)[1]), APPIMAGE_BUILD_MINUTES + APPIMAGE_ANYWHERE_MINUTES, 'the wait cannot outlast the lane it waits for');
    assert.ok(sonar.indexOf('waitUntil') < sonar.indexOf('sonar-scanner'));
  });

  it('the controller\'s function still names no agent, no stash and nothing of the Windows app, and knows of the AppImage only the two flags', () => {
    assert.ok(!/node\(|onAgent|ci-images|linux-arm64|windows-x64|stash|unstash/.test(controllerText));
    assert.ok(!/desktop/i.test(controllerText));
    assert.ok(!/appimage-build|appimage-anywhere|aim-appimage/.test(controllerText), 'no script or folder of the AppImage');
    assert.deepEqual([...new Set(controllerText.match(/\b\w*[Aa]pp[Ii]mage\w*\b/g))].filter((word) => /^[a-z]/.test(word)), ['appImageRunning'], 'the one flag (the stage\'s words say AppImage in prose)');
  });

  it('tells the controller\'s install is done as the LAST step of its Install stage, once, and the check waits for it inside its own bound', () => {
    const install = stageText('Install');
    assert.match(install, /sh 'pnpm --filter @aim\/web exec cypress install'[^\n]*\n\s+dependenciesInstalled = true\s+\}$/);
    assert.equal(code.split('dependenciesInstalled = true').length - 1, 1);
    assert.match(code, /def dependenciesInstalled = false/);
    const anywhere = stageText('AppImage anywhere: x64');
    assert.match(anywhere, /stageTimeout\('AppImage anywhere: x64', 15\) \{\s+waitUntil\(quiet: true\) \{ dependenciesInstalled \}\s+sh '/);
    assert.equal(code.split('dependenciesInstalled').length - 1, 3, 'declared, set, waited for');
  });

  it('cannot deadlock with the install wait: the controller sets the install flag in its first stage, long before its analysis stage waits for the lane, and the lane waits for nothing else of the controller', () => {
    assert.ok(controllerText.indexOf("stage('Install')") < controllerText.indexOf("stage('SonarQube Analysis')"));
    assert.ok(controllerText.indexOf('dependenciesInstalled = true') < controllerText.indexOf('waitUntil(quiet: true) { !appImageRunning }'), 'the flag the check waits for is set before the controller waits on the lane');
    assert.ok(stageText('Install').includes('dependenciesInstalled = true'));
    assert.deepEqual([...appImageText.matchAll(/waitUntil\(quiet: true\) \{ ([^}]*) \}/g)].map((m) => m[1]), ['dependenciesInstalled'], 'the lane waits for the install flag alone');
    assert.match(raw, /cannot hold each other|cannot deadlock/);
  });

  it('keeps the folder the build writes out of the docker context and out of git, as the Windows app\'s folder is: the build\'s --out folder is in .dockerignore and .gitignore', () => {
    const folder = /--out (\S+) /.exec(stageText('AppImage: x64'))[1];
    assert.equal(folder, 'aim-appimage');
    const lines = (file) => readFileSync(path.join(ROOT, file), 'utf8').split('\n').map((line) => line.trim());
    assert.ok(lines('.dockerignore').includes(folder), '.dockerignore names it: the image build copies the whole context');
    assert.ok(lines('.gitignore').includes(`${folder}/`), '.gitignore names it');
    assert.ok(lines('.dockerignore').includes('aim-desktop') && lines('.gitignore').includes('aim-desktop/'), 'beside the Windows app\'s lines');
  });

  it('removes what an aborted or timed-out check left, in a finally of its stage: its containers and its volume by the name the script gives them, each command ending in || true, and never another name', () => {
    const anywhere = stageText('AppImage anywhere: x64');
    assert.match(anywhere, /^stage\('AppImage anywhere: x64'\) \{\s+try \{\s+stageTimeout\('AppImage anywhere: x64', 15\) \{/, 'the finally closes the bound\'s own block');
    assert.match(anywhere, /\} finally \{\s+sh 'docker ps -aq --filter name=aim-anywhere-x64- \| xargs -r docker rm -f \|\| true'\s+sh 'docker volume ls -q --filter name=aim-anywhere-x64- \| xargs -r docker volume rm -f \|\| true'\s+\}\s+\}$/);
    const { containerNames } = anywhereNames;
    assert.ok(containerNames('x64', 'abcd1234').volume.startsWith('aim-anywhere-x64-'), 'the script\'s own names start with the filter');
    const laneStart = raw.indexOf('// The x64 AppImage lane, run BESIDE');
    const laneEnd = raw.indexOf('def appImageStages() {');
    assert.ok(laneStart >= 0 && laneEnd > laneStart, 'both ends of the lane\'s comment are there');
    const laneComment = raw.slice(laneStart, laneEnd);
    assert.ok(laneComment.length > 0 && laneComment.includes('one executor') && laneComment.includes('aim-anywhere-x64-'), 'the comment block of this lane says why no other build\'s name can be there (the Windows lane\'s comment has the same words, and cannot stand for it)');
    assert.ok(appImageText.indexOf('docker ps -aq') < appImageText.indexOf('appImageRunning = false'), 'before the flag is cleared: nothing of the check runs beside the scan');
  });

  it('checks the programs on six images with scripts/appimage-anywhere.mjs, pulling them by digest first, and stashes the AppImage folder only after the check passed', () => {
    const anywhere = stageText('AppImage anywhere: x64');
    assert.ok(anywhere.includes("sh 'node scripts/appimage-anywhere.mjs --appimage aim-appimage/*.AppImage --arch x64 --pull'"));
    assert.equal(code.split('appimage-anywhere.mjs').length - 1, 2, 'one per architecture: the x64 stage\'s and the arm64 stage\'s');
    assert.equal(appImageText.split('appimage-anywhere.mjs').length - 1, 1, 'the x64 lane\'s own');
    assert.ok(anywhere.indexOf('appimage-anywhere.mjs') < anywhere.indexOf("stash name: 'aim-appimage-x64'"), 'after the check');
    assert.match(anywhere, /--pull'\s+withEnv\(\["VERSION=\$\{version\}", 'ARCH=x64'\]\) \{\s+sh 'node scripts\/ci-desktop\.mjs record-appimage'\s+\}\s+stash name: 'aim-appimage-x64'/, 'the lane records its AppImage after the check and right before the stash, which carries the record');
    assert.equal(code.split('ci-desktop.mjs record-appimage').length - 1, 2, 'one record step per AppImage lane');
    assert.match(anywhere, /stash name: 'aim-appimage-x64', includes: 'aim-appimage\/\*'\s+\}\s+\} finally \{/, 'inside the stage\'s bound, the last thing it does before the clean-up');
    assert.equal(code.split("stash name: 'aim-appimage-x64'").length - 1, 1);
    assert.ok(!/returnStatus|catch|catchError/.test(anywhere), 'a red check fails the stage');
  });

  it('keeps its failure instead of throwing it, like the other lanes: a red marker stage, and the join throws it next to the other two', () => {
    const lane = 'the x64 AppImage lane (built, checked on six images, started on the desktop)';
    assert.match(appImageText, /\} catch \(e\) \{\s+echo "[^"]*"\s+appImageFailure = e\s+stage\('x64 AppImage lane failed'\) \{\s+catchError\(buildResult: 'SUCCESS', stageResult: 'FAILURE'\) \{\s+error "[^"]*"\s+\}\s+\}\s+\}\s+\}\s*$/);
    assert.ok(appImageText.includes(`echo "${lane}: the lane ended early: \${e}"`), 'the echo names the whole lane');
    assert.ok(appImageText.includes(`error "${lane} did not finish: \${e}"`), 'the marker says the lane did not finish, not that the AppImage did not get built');
    assert.ok(!/did not get built/.test(appImageText), 'a failure of the desktop check is not a build that failed');
    assert.ok(!/throw/.test(appImageText), 'the lane never throws: only the join does');
    assert.equal(appImageText.split('catchError(').length - 1, 1, 'the marker\'s alone');
    assert.match(code, /if \(desktopFailure != null\) \{\s+echo '[^']*'\s+throw desktopFailure\s+\}\s+if \(appImageFailure != null\) \{\s+echo '[^']*'\s+throw appImageFailure\s+\}/);
    assert.ok(at('throw appImageFailure') < at("stage('Platform agents ready') {"), 'before the tag');
    assert.match(code, /def appImageFailure = null/);
    assert.equal(code.split('appImageFailure = ').length - 1, 2, 'declared, then kept by the lane');
  });

  it('starts the stashed AppImage on the Linux desktop agent after the flag is cleared and inside the lane\'s outer try, so its failure is the lane\'s and the join throws it', () => {
    assert.match(linuxDesktopText, new RegExp(String.raw`^def commit = scmVars\.GIT_COMMIT\s+onAgentSoon\('linux-desktop', 10, ${DESKTOP_CHECK_LANE_MINUTES}\) \{\s+stage\('AppImage desktop: x64'\) \{`));
    assert.equal(CHECK_MINUTES, 19, 'the check\'s stage has the minutes of the script\'s own table of bounds: its sixteen steps and a minute');
    assert.equal(HOST_WAIT_LINUX_MINUTES, 170, 'the Windows lane\'s longest turn (the install check\'s own bound) and a minute');
    assert.equal(DESKTOP_CHECK_LANE_MINUTES, 224, 'ten minutes of waiting for the agent, the checkout\'s 5, the install\'s 15, the wait for a turn on the shared host (170), the check\'s own bound (19) and five for the gaps');
    assert.ok(appImageText.indexOf('appImageRunning = false') < appImageText.indexOf("onAgentSoon('linux-desktop'"), 'after the flag is cleared');
    assert.ok(appImageText.indexOf("onAgentSoon('linux-desktop'") < appImageText.lastIndexOf('} catch (e) {'), 'before the lane\'s catch');
    assert.equal(appImageText.split("onAgentSoon('linux-desktop'").length - 1, 1, 'the one agent stage of the lane');
    assert.equal(appImageText.split('onAgentSoon(').length - 1, 1);
    const bounds = DESKTOP_CHECK_BOUNDS.map(([, minutes]) => minutes);
    assert.ok(10 + HOST_WAIT_LINUX_MINUTES + bounds.reduce((a, b) => a + b, 0) <= DESKTOP_CHECK_LANE_MINUTES, 'a full ten-minute wait for the agent, a full wait for the turn on the shared host, then the three bounds, fit inside the lane\'s: the outer timeout never cuts the check or its clean-up before the check\'s own bound speaks');
  });

  it('on the desktop agent: deletes the workspace, checks out the commit that was built and fails on another, runs the one install with no scripts, unstashes the AppImage, then runs the check on it, each under its own named bound', () => {
    const stage = stageText('AppImage desktop: x64');
    inOrder(stage, ['deleteDir()', 'def got = checkout scm', 'corepack pnpm install', "unstash 'aim-appimage-x64'", 'desktop-check-linux.mjs --appimage', '} finally {', 'desktop-check-linux.mjs --clean-up']);
    assert.match(stage, /stageTimeout\('AppImage desktop: x64 checkout', 5\) \{\s+deleteDir\(\)\s+def got = checkout scm\s+if \(got\.GIT_COMMIT != commit\) \{\s+error "linux-desktop checked out \$\{got\.GIT_COMMIT\}, not the built commit \$\{commit\}"\s+\}\s+\}/);
    assert.match(stage, /stageTimeout\('AppImage desktop: x64 install', 15\) \{\s+withEnv\(\['COREPACK_ENABLE_DOWNLOAD_PROMPT=0', 'CI=true', 'CYPRESS_INSTALL_BINARY=0'\]\) \{\s+sh 'corepack pnpm install --frozen-lockfile --ignore-scripts'\s+\}\s+\}/);
    assert.equal(stage.split('corepack pnpm install').length - 1, 1, 'the one install on this agent');
    assert.match(stage, new RegExp(String.raw`unstash 'aim-appimage-x64'\s+onHostTurn\('the Linux desktop check', ${HOST_WAIT_LINUX_MINUTES}\) \{\s+checkStarted = true\s+stageTimeout\('AppImage desktop: x64 check', ${CHECK_MINUTES}\) \{\s+sh 'node scripts\/desktop-check-linux\.mjs --appimage aim-appimage\/\*\.AppImage'\s+\}\s+\}\s+checkPassed = true`));
    assert.equal(code.split("unstash 'aim-appimage-x64'").length - 1, 2, 'the stash of the anywhere stage is unstashed twice: here, to be started, and by the controller\'s AppImages ready stage, to be checked against its record');
    assert.equal(appImageText.split("unstash 'aim-appimage-x64'").length - 1, 1, 'the lane\'s own text holds the one on the desktop agent');
    assert.equal(code.split('desktop-check-linux.mjs').length - 1, 2, 'the check and its clean-up, nothing else');
  });

  it('runs the script\'s clean-up in a finally outside the bounds, reads its status, and lets a leftover fail the stage only after a check that passed: a failed check\'s first failure is never hidden', () => {
    const stage = stageText('AppImage desktop: x64');
    const cleanUp = stage.slice(stage.indexOf('} finally {'));
    assert.match(cleanUp, /^\} finally \{\s+if \(checkStarted\) \{\s+def left = sh\(returnStatus: true, script: 'node scripts\/desktop-check-linux\.mjs --clean-up'\)\s+if \(left != 0\) \{\s+if \(checkPassed\) \{\s+error "[^"]*\$\{left\}[^"]*"\s+\}\s+echo "[^"]*\$\{left\}[^"]*"\s+\}\s+\}\s+\}/);
    assert.ok(!/stageTimeout|timeout\(/.test(cleanUp), 'the clean-up has no bound of its own: it is inside the lane\'s');
    assert.ok(cleanUp.includes('the check passed but the clean-up exited ${left}: it ended something the check left on the desktop, or could not tell what is left (its lines above say which)'), 'true for every non-zero status');
    assert.ok(cleanUp.includes('the clean-up after the failed check exited ${left}: it ended something the check left, or could not tell what is left (its lines above say which; the check\'s own failure is above too)'));
    assert.ok(!/ended what the check left/.test(cleanUp), 'the old words said more than the status does');
    assert.ok(stage.indexOf('checkPassed = true') < stage.indexOf('} finally {'), 'the flag is set only after the check came back green');
    assert.match(stage, /def checkStarted = false\s+def checkPassed = false\s+try \{/);
    assert.equal(stage.split('checkPassed = true').length - 1, 1);
    assert.equal(stage.split('checkStarted = true').length - 1, 1);
  });

  it('uses no Docker, no mount and no registry on the desktop agent: it has none, and the check starts the AppImage itself', () => {
    assert.ok(!/docker|-v |--mount|--volume|--network|registry/.test(linuxDesktopText));
    assert.ok(!/\bnode\(|onAgent\(|parallel/.test(linuxDesktopText), 'one agent stage, through onAgentSoon');
    assert.ok(!/waitUntil|stash name/.test(linuxDesktopText));
    assert.ok(!/throw|catchError/.test(linuxDesktopText), 'its failure is the lane\'s, kept by the lane\'s catch');
  });

  it('mounts nothing of the host and names no registry: the build and the check make every container themselves', () => {
    assert.ok(!/-v |--mount|--volume|--network|registry/.test(appImageText));
  });

  it('is announced in the Version stage with the other platform work, and in the header', () => {
    assert.match(stageText('Version'), /echo "the x64 AppImage: \$\{why\}; [^"]*"/);
    assert.match(raw, /THE LINUX APPIMAGE/);
    assert.match(raw, /never beside the code analysis/);
  });

  it('adds no second docker.build and no new stash script: the stashes before it are the ones of the other lanes', () => {
    assert.equal(code.split('docker.build(').length - 1, 1);
    assert.deepEqual([...code.matchAll(/stash name: '([^']+)'/g)].map((m) => m[1]), ['aim-ci-images', 'aim-ci-guard', 'aim-appimage-x64', 'aim-desktop', 'aim-appimage-arm64']);
  });
});

const ARM_BUILD = "sh \"node scripts/appimage-build.mjs --arch arm64 --version ${version} --out aim-appimage --memory 2500m --name ${name} --headless-start --min-free 10g --min-free-cached 9g --remove-older-images\"";

describe('the arm64 AppImage (built on the arm64 agent after its image, the first start only, checked on three images, stashed)', () => {
  it('the lane\'s one bound is its image\'s, the build\'s and the check\'s together, and nothing else of the lane has a bound of its own', () => {
    assert.match(armText, new RegExp(String.raw`^onAgentSoon\('linux-arm64', 10, ${ARM_LANE_MINUTES}\) \{`));
    assert.equal(ARM_LANE_MINUTES, 217);
    assert.deepEqual([...armText.matchAll(/stageTimeout\('([^']+)', (\d+)\)/g)].map((m) => [m[1], Number(m[2])]), [['AppImage: arm64', ARM_APPIMAGE_BUILD_MINUTES], ['AppImage anywhere: arm64', ARM_APPIMAGE_ANYWHERE_MINUTES]]);
    assert.ok(!/\btimeout\(/.test(armText.replace(/stageTimeout\(/g, '')), 'no bare timeout: a bound that runs out names its stage');
  });

  it('has the build, then the check, after the image stage and inside the same agent block, in this order', () => {
    inOrder(armText, ["stage('Image: linux-arm64') {", "stage('AppImage: arm64') {", "stage('AppImage anywhere: arm64') {"]);
    assert.deepEqual([...armText.matchAll(/stage\('([^']+)'\) \{/g)].map((m) => m[1]), ['Image: linux-arm64', 'AppImage: arm64', 'AppImage anywhere: arm64']);
    assert.ok(armText.indexOf("platformImagesDone << 'arm64'") < armText.indexOf("stage('AppImage: arm64')"), 'after the image\'s start check passed');
    assert.ok(!/catch|throw|catchError|returnStatus/.test(armText), 'no catch and no throw inside the lane: the lane\'s own catch keeps its failure');
  });

  it('builds with scripts/appimage-build.mjs: arm64, this build\'s version, into aim-appimage, under a 2500 MB cap, a name from the build number, and the first start only', () => {
    const build = stageText('AppImage: arm64');
    assert.ok(build.includes('def name = "aim-appimage-arm64-${env.BUILD_NUMBER}"'));
    assert.deepEqual([...build.matchAll(/\bsh\b[^\n]*node scripts\/appimage-build\.mjs[^\n]*/g)].map((m) => m[0]), [ARM_BUILD]);
    assert.ok(build.includes(`stageTimeout('AppImage: arm64', ${ARM_APPIMAGE_BUILD_MINUTES}) {`));
  });

  it('gives the build both floors (10g when the build image has to be made, 9g when it is here) and the removal of older build images, and only the arm64 line does', () => {
    const line = ARM_BUILD;
    assert.ok(line.includes('--min-free 10g --min-free-cached 9g') && line.includes('--remove-older-images'));
    assert.ok(!/min-free|remove-older/.test(stageText('AppImage: x64')), 'the x64 lane has no floor and keeps its images');
    assert.equal(code.split('--remove-older-images').length - 1, 1);
    assert.equal(code.split('--min-free-cached').length - 1, 1);
  });

  it('removes no image from the Jenkinsfile: the older build images go through the script\'s option, so the lane never names the build image and the trim is the only prune', () => {
    assert.ok(!/aim-appimage-build|docker image rm [^\n]*arm64-\d/.test(armText));
    assert.deepEqual(armText.split('\n').filter((line) => line.includes('prune')).map((line) => line.trim()), ["sh 'docker builder prune -f --max-used-space 3GB'"]);
  });

  it('says in its comment the two floors and why, the removal of older build images, and that the trim is still the only prune', () => {
    const start = raw.indexOf("// The same agent then makes the arm64 AppImage");
    const comment = raw.slice(start, raw.indexOf('// It CATCHES its own failure', start));
    assert.ok(start >= 0 && comment.length > 0);
    for (const words of ['--min-free-cached', '10 GB when the build image has to be made', '9 GB when it is here', 'older build images', 'the trim is the only prune']) assert.ok(comment.includes(words), words);
    assert.ok(!/v1\.\d+\.\d+ branch build/.test(raw), 'no cited version of a build that was never released');
  });

  it('first sweeps what an earlier build left behind when it died with the agent: the build\'s containers and smoke images, then the check\'s containers and volume, by name filter, each ending in || true', () => {
    const build = stageText('AppImage: arm64');
    const sweep = build.slice(0, build.indexOf('stageTimeout('));
    assert.match(sweep, /sh 'docker ps -aq --filter name=aim-appimage-arm64- \| xargs -r docker rm -f \|\| true'\s+sh 'docker image ls -q --filter "reference=aim-appimage-smoke:aim-appimage-arm64-\*" \| xargs -r docker image rm -f \|\| true'/);
    assert.ok(sweep.indexOf('docker ps') < sweep.indexOf('docker image ls'), 'the containers first');
    assert.match(sweep, /xargs -r docker image rm -f \|\| true'\s+sh 'docker ps -aq --filter name=aim-anywhere-arm64- \| xargs -r docker rm -f \|\| true'\s+sh 'docker volume ls -q --filter name=aim-anywhere-arm64- \| xargs -r docker volume rm -f \|\| true'/, 'then what an earlier check left: its containers, then its volume, by the name the script gives them');
  });

  it('trims the build cache after the sweep and before the build: the cache only (never an image, a container or a volume), keeping the most recently used 3 GB, with no || true so that a trim that cannot run is seen at once', () => {
    const build = stageText('AppImage: arm64');
    const trim = "sh 'docker builder prune -f --max-used-space 3GB'";
    assert.equal(build.split(trim).length - 1, 1);
    assert.equal(code.split('docker builder prune').length - 1, 1, 'one trim in the pipeline');
    assert.ok(build.indexOf('docker volume ls -q') < build.indexOf(trim) && build.indexOf(trim) < build.indexOf('stageTimeout('), 'after the whole sweep and before the build');
    assert.ok(!build.split('\n').find((line) => line.includes('builder prune')).includes('||'));
    const prunes = code.split('\n').filter((line) => line.includes('docker builder prune'));
    assert.equal(prunes.length, 1);
    assert.ok(!/--keep-storage|--all|\s-a\b|--filter/.test(prunes[0]), 'the flags this docker lists, and only the cap: the Jenkinsfile\'s own line has no other');
    assert.ok(armText.indexOf("platformImagesDone << 'arm64'") < armText.indexOf(trim), 'after the image stage: the layers it just used are the recent ones that stay');
  });

  it('removes in a finally, by name, what the build made: the one smoke container, the copy-out container, the smoke image, then the build container (the script\'s own order); the build image and the cache volumes stay', () => {
    const build = stageText('AppImage: arm64');
    assert.match(build, /\} finally \{\s+archiveSmokeLogs\('aim-appimage\/smoke-logs-\*\/\*\*'\)\s+sh "docker rm -f \$\{name\}-smoke-off \|\| true"\s+sh "docker rm -f \$\{name\}-copy \|\| true"\s+sh "docker image rm -f aim-appimage-smoke:\$\{name\} \|\| true"\s+sh "docker rm -f \$\{name\} \|\| true"\s+\}\s+\}$/);
    assert.ok(!/smoke-on/.test(build.slice(build.indexOf('finally'))), 'no sandbox-on run is made, so none is removed');
    assert.ok(build.indexOf('node scripts/appimage-build.mjs') < build.indexOf('} finally {'));
    assert.ok(!/docker rmi|aim-appimage-build|aim-appimage-(pnpm|tools|packager)/.test(armText), 'the caches are what makes the next build short');
    assert.ok(!/prune/.test(build.slice(build.indexOf('} finally {'))), 'the finally prunes nothing');
  });

  it('installs once with no scripts, then checks the programs on the three arm64 images pulling them, then stashes the AppImage folder: all inside the stage\'s bound, the stash only after the check passed', () => {
    const anywhere = stageText('AppImage anywhere: arm64');
    assert.match(anywhere, /^stage\('AppImage anywhere: arm64'\) \{\s+try \{\s+stageTimeout\('AppImage anywhere: arm64', 15\) \{\s+withEnv\(imageEnv\) \{\s+sh 'corepack pnpm install --frozen-lockfile --ignore-scripts'\s+sh 'node scripts\/appimage-anywhere\.mjs --appimage aim-appimage\/\*\.AppImage --arch arm64 --pull'\s+\}\s+withEnv\(\["VERSION=\$\{version\}", 'ARCH=arm64'\]\) \{\s+sh 'node scripts\/ci-desktop\.mjs record-appimage'\s+\}\s+stash name: 'aim-appimage-arm64', includes: 'aim-appimage\/\*'\s+appImagesStashed << 'arm64'\s+\}\s+\} finally \{/);
    assert.equal(code.split("stash name: 'aim-appimage-arm64'").length - 1, 1);
    assert.ok(!/waitUntil|dependenciesInstalled/.test(armText), 'the board\'s lane waits for no flag of the controller: it installs its own tree');
  });

  it('removes what an aborted or timed-out check left, in a finally: its containers and its volume by the name the script gives them, each ending in || true', () => {
    const anywhere = stageText('AppImage anywhere: arm64');
    assert.match(anywhere, /\} finally \{\s+sh 'docker ps -aq --filter name=aim-anywhere-arm64- \| xargs -r docker rm -f \|\| true'\s+sh 'docker volume ls -q --filter name=aim-anywhere-arm64- \| xargs -r docker volume rm -f \|\| true'\s+\}\s+\}$/);
    assert.ok(anywhereNames.containerNames('arm64', 'abcd1234').volume.startsWith('aim-anywhere-arm64-'), 'the script\'s own names start with the filter');
  });

  it('mounts nothing of the host and names no registry', () => {
    assert.ok(!/-v |--mount|--volume|--network|registry/.test(armText.replace(/imageEnv/g, '')));
  });
});

describe('the arm64 lane is named wherever the work of the lane is listed, and its comment says which stages remove what', () => {
  it('names the arm64 AppImage in the description of the build parameter, its header paragraph, the stage list and the announcement of the Version stage', () => {
    const parameter = raw.slice(raw.indexOf("booleanParam(name: 'BUILD_PLATFORMS'"), raw.indexOf("')]),"));
    assert.match(parameter, /the arm64 AppImage/);
    const header = raw.slice(raw.indexOf('// Build parameter: BUILD_PLATFORMS'), raw.indexOf('// Credentials:'));
    assert.match(header, /arm64 image and AppImage/);
    const stages = raw.slice(raw.indexOf('// STAGES, in order:'), raw.indexOf('// Every stage\'s inputs are in the repo'));
    assert.match(stages, /the arm64 image and its AppImage on `linux-arm64`/);
    assert.match(stageText('Version'), /echo "the arm64 AppImage: \$\{why\}; [^"]*"/);
  });

  it('says that the two AppImage stages remove what they made by name, not every stage of the lane (the image stage is cleaned by the catch of the lane)', () => {
    assert.ok(!raw.includes('every stage ends in a finally'));
    assert.match(raw, /the two AppImage stages end in a finally that removes what they made by name/);
  });
});

describe('the whole pipeline has the time of every log line', () => {
  it('wraps the outer node block in timestamps, on one line so the body keeps its indentation, closed by the last line', () => {
    assert.match(code, /\nnode \{ timestamps \{\n/);
    assert.ok(code.trimEnd().endsWith('\n} }'), 'closed with both braces on the last line');
    assert.equal(code.split('timestamps').length - 1, 1);
    const above = raw.slice(0, raw.indexOf('\nnode { timestamps {')).split('\n').at(-1);
    assert.ok(above.startsWith('//') && above.includes('timestamps'), 'a comment says why, just above');
  });
});

describe('a build with no platform work has no trace of the Windows app (a plain branch build runs the controller\'s stages alone)', () => {
  it('the lane is a third lane of the one parallel that exists only when platformsNow, and nothing else names the function', () => {
    assert.equal(code.split('desktopStages').length - 1, 2, 'its definition and the lanes map');
    assert.match(code, /if \(platformsNow\) \{[\s\S]*def lanes = \[[^\]]*'desktop': \{ desktopStages\(\) \}\]/);
    assert.match(code, /\} else \{\s+controllerStages\(\)\s+\}/);
  });

  it('nothing of it is in the controller\'s stages, the Version stage\'s stashes or the Cleanup stage', () => {
    assert.ok(!/desktop/i.test(controllerText), 'the controller\'s function knows nothing of the Windows app');
    assert.ok(!/aim-desktop/.test(stageText('Version')) && !/aim-desktop/.test(stageText('Cleanup')));
    assert.equal(code.split("stash name: 'aim-desktop'").length - 1, 1, 'one stash, made by the lane');
    assert.equal(code.split("unstash 'aim-desktop'").length - 1, 1, 'one unstash, on the controller');
  });

  it('its stages after the join and the gate\'s switch are all on platformsNow: they do nothing for a build without it', () => {
    assert.match(stageText('Windows app ready'), /if \(platformsNow && desktopStashed && /);
    assert.match(stageText('Archive desktop apps'), /if \(released && platformsNow\) \{/);
    assert.match(stageText('Release'), /"DESKTOP_APP=\$\{platformsNow \? 'on' : 'off'\}"/);
    assert.match(stageText('AppImages ready'), /if \(platformsNow && /);
    assert.match(stageText('Release'), /"APPIMAGES=\$\{platformsNow \? 'on' : 'off'\}"/);
  });
});

describe('the Windows app is handed over, checked before the tag, archived after it with its sums', () => {
  it('the stages run in this order: Platform agents ready, Windows app ready, AppImages ready, Release, Archive desktop apps, Push platform images, Cleanup', () => {
    const order = [at("stage('Platform agents ready') {"), at("stage('Windows app ready') {"), at("stage('AppImages ready') {"), at("stage('Release') {"), at("stage('Archive desktop apps') {"), at("stage('Push platform images') {"), at("stage('Cleanup') {")];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  it('before the tag the controller unstashes the lane\'s files and `verify` checks them against the lane\'s record: the version, the two names, neither empty, every size and hash', () => {
    const ready = stageText('Windows app ready');
    assert.match(ready, /unstash 'aim-desktop'\s+withEnv\(\["VERSION=\$\{version\}"\]\) \{\s+sh 'node scripts\/ci-desktop\.mjs verify'\s+\}\s+desktopDone = true/);
    assert.equal(code.split('desktopDone = true').length - 1, 1, 'set only by the stage that verified');
    assert.match(ready, /releasingBranch\(version\)/, 'a build that does not release does not unstash the files');
  });

  it('the Release stage\'s gate refuses a release whose lane did not deliver: DESKTOP_APP on for a build with platform work, DESKTOP_APP_DONE only from the verified record, both read by scripts/ci-images.mjs gate', () => {
    const release = stageText('Release');
    assert.match(release, /withEnv\(\["DESKTOP_APP=\$\{platformsNow \? 'on' : 'off'\}", "DESKTOP_APP_DONE=\$\{desktopDone \? 'yes' : ''\}", "APPIMAGES=\$\{platformsNow \? 'on' : 'off'\}", "APPIMAGES_DONE=\$\{appImagesDone\.join\(','\)\}"\]\) \{\s+def gateMode = platformsNow \? 'on' : 'off'/);
    assert.ok(release.indexOf('DESKTOP_APP_DONE') < release.indexOf("sh 'node scripts/ci-images.mjs gate'"));
    assert.ok(release.indexOf("sh 'node scripts/ci-images.mjs gate'") < release.indexOf("sh 'node scripts/ci-release.mjs'\n"), 'and the gate runs before the tag');
    const images = readFileSync(path.join(ROOT, 'scripts', 'ci-images.mjs'), 'utf8');
    assert.ok(/process\.env\.DESKTOP_APP\b/.test(images) && /process\.env\.DESKTOP_APP_DONE\b/.test(images), 'the names the Jenkinsfile sets are the names the gate reads');
    assert.ok(/process\.env\.APPIMAGES\b/.test(images) && /process\.env\.APPIMAGES_DONE\b/.test(images), 'and the AppImages\' two');
  });

  it('archives the seven files and SHA256SUMS on the build page after the tag: `sums` first, then archiveArtifacts of the release folder, and an empty archive is a failure', () => {
    const archive = stageText('Archive desktop apps');
    assert.match(archive, /sh 'node scripts\/ci-desktop\.mjs sums'\s+\}\s+archiveArtifacts artifacts: 'aim-desktop\/\*', allowEmptyArchive: false/);
    assert.ok(at("stage('Archive desktop apps') {") > at("sh 'node scripts/ci-release.mjs'"), 'after the tag is up');
    assert.match(archive, /withEnv\(\["VERSION=\$\{version\}"\]\)/);
  });

  it('the archive and the arm64 push are independent: a failed archive is kept and the push still runs, a failed push is kept and the verdict still says the archive too', () => {
    const archive = stageText('Archive desktop apps');
    assert.match(archive, /\} catch \(e\) \{\s+archiveFailure = e\s+echo "the Windows installer, the zip, the two Linux AppImages, the three update files and SHA256SUMS were NOT archived \(\$\{e\}\)/);
    assert.ok(!/throw|error /.test(archive), 'the archive stage ends normally: the push is attempted whatever happened');
    assert.ok(at("stage('Archive desktop apps') {") < at("stage('Push platform images') {") && at("stage('Push platform images') {") < at("stage('Release verdict') {") && at("stage('Release verdict') {") < at("stage('Cleanup') {"));
  });

  it('says ONE RELEASE vN IS INCOMPLETE text in the console and the build description, listing everything missing with the repair, and throws at the end: the archive alone, the push alone, both', () => {
    const verdict = stageText('Release verdict');
    assert.equal(code.split('IS INCOMPLETE').length - 1, 1, 'one text, in one place');
    assert.match(verdict, /if \(archiveFailure != null\) \{\s+lacking << [^\n]+\n\s+missing << "the Windows installer, the zip, the two Linux AppImages, the three update files and SHA256SUMS were NOT archived \(\$\{archiveFailure\}\)"\s+repairs << 'makes the desktop apps again and archives them'/);
    assert.match(verdict, /lacking << 'the desktop apps \(installer, zip, both AppImages, the update files, SHA256SUMS\) NOT archived'/);
    assert.match(verdict, /if \(pushFailure != null && !pushNotPushed\.isEmpty\(\)\) \{\s+lacking << [^\n]+\n\s+missing << "the \$\{pushNotPushed\.join\(' and '\)\} image was NOT pushed \(\$\{pushFailure\}\)"\s+repairs << 'builds the platform image again and pushes it'/);
    assert.match(verdict, /echo "RELEASE v\$\{version\} IS INCOMPLETE: the git tag and the linux\/amd64 image exist; \$\{missing\.join\('; and '\)\}\. To repair: \$\{repair\}\."\s+currentBuild\.description = "v\$\{version\} tagged, \$\{lacking\.join\(' and '\)\}: \$\{repair\}"/);
    assert.match(verdict, /def repair = "run this build again on the SAME commit \(\$\{again\}\): it finds v\$\{version\} on HEAD, treats it as a rebuild, \$\{repairs\.join\(' and '\)\}"/);
    assert.match(verdict, /def again = env\.BRANCH_NAME == 'main' \? 'Replay it, or Build Now before the branch moves' : 'Replay it, or Build with Parameters with BUILD_PLATFORMS ticked before the branch moves \(a plain Build Now would make no platform work\)'/);
    // a push that finished and failed after it misses no image: the text must not say one is missing
    assert.match(verdict, /\} else if \(pushFailure != null\) \{[\s\S]*the platform image was pushed; the build failed after it/);
    // the build fails at the end, with the first failure, whichever of the two it was
    assert.match(verdict, /if \(archiveFailure != null\) \{\s+throw archiveFailure\s+\}\s+if \(pushFailure != null\) \{\s+throw pushFailure\s+\}\s+\}$/);
    assert.ok(verdict.indexOf('IS INCOMPLETE') < verdict.indexOf('throw archiveFailure'), 'said before it throws');
  });

  it('marks the build that archived the Windows app to be kept, after the archive succeeded and only there: a plain build is never marked', () => {
    const archive = stageText('Archive desktop apps');
    assert.equal(code.split('keepLog').length - 1, 1, 'one place');
    assert.ok(archive.indexOf("archiveArtifacts artifacts: 'aim-desktop/*'") < archive.indexOf('currentBuild.keepLog = true'), 'after the archive');
    assert.ok(archive.indexOf('if (released && platformsNow) {') < archive.indexOf('currentBuild.keepLog = true'), 'only for a build that released with the platform work');
    assert.match(archive, /try \{\s+currentBuild\.keepLog = true\s+\} catch \(keepError\) \{\s+echo "the archive is there, but this build could not be marked to be kept/, 'a refusal to mark does not turn a good archive into a failed one');
  });

  it('stashes and unstashes the folder and the record by the names scripts/ci-desktop.mjs makes them under', () => {
    const recordFile = RECORD_FILE.replaceAll('.', String.raw`\.`);
    assert.match(code, new RegExp(`stash name: 'aim-desktop', includes: '${DESKTOP_FOLDER}/\\*,${recordFile}'`));
    assert.match(stageText('Archive desktop apps'), new RegExp(`artifacts: '${DESKTOP_FOLDER}/\\*'`));
    assert.ok(!/AIM-|win-x64|latest\.yml|latest-linux/.test(code), 'the artifact names, the update files\' among them, live in scripts/ci-desktop.mjs alone');
  });

  it('the job keeps the artifacts of its five newest builds and says in the open that every build record is kept (no count, no age): the property replaces the job\'s whole discarder', () => {
    assert.match(code, /properties\(\[[\s\S]*buildDiscarder\(logRotator\(numToKeepStr: '-1', daysToKeepStr: '-1', artifactNumToKeepStr: '5', artifactDaysToKeepStr: '-1'\)\)[\s\S]*\]\)/);
    assert.match(raw, /sets the job's WHOLE build discarder/, 'the comment says what the step does');
    assert.ok(!/the build records stay as the job has them/.test(raw));
  });

  it('says in the Version stage that a build with platform work makes the Windows app too, and that the kill switch takes it away with the arm64 image', () => {
    const version = stageText('Version');
    assert.match(version, /echo "the Windows app: \$\{why\}; [^"]*"/);
    assert.match(version, /echo 'AIM_PLATFORM_IMAGES=off: THIS BUILD HAS NO ARM64 IMAGE AND NO WINDOWS APP\./);
  });
});

describe('the two AppImages are recorded by their lanes, checked on the controller before the tag, archived with the Windows app and attached to the GitHub release', () => {
  const ready = stageText('AppImages ready');

  it('has each lane record its own AppImage with VERSION and its ARCH, right before its stash, and note the lane as stashed only after the last thing it does (x64 after the desktop check, arm64 after the stash)', () => {
    assert.equal(code.split("appImagesStashed << 'x64'").length - 1, 1);
    assert.equal(code.split("appImagesStashed << 'arm64'").length - 1, 1);
    assert.ok(appImageText.indexOf("onAgentSoon('linux-desktop'") < appImageText.indexOf("appImagesStashed << 'x64'"), 'x64 is noted after the check on the desktop agent');
    assert.ok(appImageText.indexOf("appImagesStashed << 'x64'") < appImageText.lastIndexOf('} catch (e) {'), 'inside the lane\'s try, so its failure is the lane\'s');
    assert.match(appImageText, /\n {8}\}\n {8}appImagesStashed << 'x64'\n {4}\} catch \(e\) \{/, 'the last line of the lane\'s try, outside the agent block');
    assert.ok(armText.indexOf("stash name: 'aim-appimage-arm64'") < armText.indexOf("appImagesStashed << 'arm64'"), 'arm64 is noted after its stash');
    assert.ok(armText.indexOf("ARCH=arm64") < armText.indexOf("stash name: 'aim-appimage-arm64'"), 'the record is made before the stash');
  });

  it('keeps the two flags where the other lanes\' flags are, outside the try: the lanes\' list and the controller\'s list of what it checked', () => {
    assert.match(raw, /\n@Field def appImagesStashed = \[\]\s+\/\/[^\n]*\n@Field def appImagesDone = \[\]\s+\/\/[^\n]*\n/);
    assert.ok(code.indexOf('@Field def appImagesStashed = []') < at('\nnode {'), 'a script field, made before the main block, with the lane\'s other flags');
    assert.equal(code.split('appImagesDone = ').length - 1, 2, 'declared, then set by the one stage that checked');
    assert.ok(!/appImagesStashed|appImagesDone/.test(controllerText) && !/appImagesStashed|appImagesDone/.test(desktopText), 'the controller\'s tests and the Windows lane know nothing of them');
  });

  it('is a controller stage right after Windows app ready and before the tag: no agent, no parallel, one bound', () => {
    const order = [at("stage('Windows app ready') {"), at("stage('AppImages ready') {"), at("stage('Release') {")];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(at('throw appImageFailure') < at("stage('AppImages ready') {"), 'a failed lane ends the build before that stage');
    assert.ok(!/node\(|onAgent|parallel|label/.test(ready), 'the controller\'s own stage');
    assert.match(ready, /stageTimeout\('AppImages ready', 20\) \{/);
  });

  it('runs only for a build that makes platform work, whose two lanes both noted their AppImage, that is green so far and on a releasing branch: any other build moves no file', () => {
    assert.match(ready, /^stage\('AppImages ready'\) \{\s+(?:\/\/[^\n]*\n\s+)*if \(platformsNow && appImagesStashed\.contains\('x64'\) && appImagesStashed\.contains\('arm64'\) && \(currentBuild\.result == null \|\| currentBuild\.result == 'SUCCESS'\) && releasingBranch\(version\)\) \{/);
    assert.match(ready, /\} else \{\s+echo '[^']*'\s+\}\s*\}$/);
  });

  it('unstashes both AppImage stashes, has the script check each against its lane\'s record and gather both into the release folder, and only then says both are done', () => {
    inOrder(ready, ["unstash 'aim-appimage-x64'", "unstash 'aim-appimage-arm64'", 'withEnv(["VERSION=${version}"]) {', "sh 'node scripts/ci-desktop.mjs collect-appimages'", "appImagesDone = ['x64', 'arm64']"]);
    assert.equal(code.split("unstash 'aim-appimage-arm64'").length - 1, 1, 'the arm64 stash is unstashed here and nowhere else');
    assert.equal(code.split('collect-appimages').length - 1, 1);
    assert.equal(code.split("appImagesDone = ['x64', 'arm64']").length - 1, 1);
    assert.match(ready, /sh 'node scripts\/ci-desktop\.mjs collect-appimages'\s+\}\s+appImagesDone = \['x64', 'arm64'\]/);
  });

  it('gives the Release gate APPIMAGES and APPIMAGES_DONE from those two: the gate asks for both architectures, and the stage says nothing of any agent', () => {
    const release = stageText('Release');
    assert.ok(release.indexOf('APPIMAGES_DONE') < release.indexOf("sh 'node scripts/ci-images.mjs gate'"));
    assert.ok(at("stage('AppImages ready') {") < at('APPIMAGES_DONE'));
    assert.ok(!/arm64|-win|windows/.test(release), 'the Release stage still knows nothing of the agents');
  });

  it('names the same commands the script knows: every ci-desktop command of the Jenkinsfile is one it answers', async () => {
    const used = [...new Set([...code.matchAll(/ci-desktop\.mjs ([a-z-]+)/g)].map((m) => m[1]))];
    assert.ok(used.includes('record-appimage') && used.includes('collect-appimages'));
    for (const command of used.filter((name) => ['collect', 'verify', 'sums', 'stamp', 'record-appimage', 'collect-appimages'].includes(name))) {
      const said = [];
      assert.equal(await runDesktopCommand([command], {}, { log: (line) => said.push(line) }), 2, command);
      assert.match(said.join('\n'), /needs VERSION/, command);
    }
  });

  it('archives the folder with all seven files and the sums as before, and says in the verdict and the stage list that the archive holds the seven', () => {
    assert.match(stageText('Archive desktop apps'), new RegExp(`artifacts: '${DESKTOP_FOLDER}/\\*'`));
    assert.ok(!raw.includes('Archive Windows app'), 'the stage has its new name everywhere, comments too');
    assert.match(raw, /→ Archive desktop apps \(the seven files and SHA256SUMS, on the build page\)/);
    assert.match(raw, /THE RELEASE OF THE SEVEN FILES/);
    assert.ok(!/THE RELEASE OF THE FOUR FILES|the four files/.test(raw), 'no text of the Jenkinsfile counts four files of the release');
    assert.match(raw, /→ AppImages ready \(both AppImages checked against their lanes' records\)/);
  });

  it('keeps the AppImage stashes out of the Windows stash and the Windows record out of theirs: three stashes, three folders and records, none in another\'s', () => {
    assert.match(code, /stash name: 'aim-desktop', includes: 'aim-desktop\/\*,aim-desktop-record\.json'/);
    assert.equal([...code.matchAll(/stash name: 'aim-appimage-(?:x64|arm64)', includes: 'aim-appimage\/\*'/g)].length, 2);
  });
});

describe('the real-tool stage runs the Docker lane\'s two passes', () => {
  it('runs preflight:lane inside the 60 minutes that include a first image build, and publishes the report of each pass', () => {
    const run = stageText('Run Real-Tool Tests');
    assert.match(run, /timeout\(time: 60, unit: 'MINUTES'\) \{\s+runGated\('node scripts\/preflight-lane\.mjs'\)/);
    const report = stageText('Report Real-Tool Tests');
    assert.match(report, /junit testResults: 'results\/vitest-lane\/test-results\.xml,results\/vitest-lane-bundled\/test-results\.xml'/);
    assert.match(report, /stopIfFailed\('Real-tool tests'\)/);
  });
});

describe('the GitHub release of a main build: a stage after the archive and the push, main only, that skips instead of failing', () => {
  const github = stageText('GitHub release');

  it('runs after the archive and the platform push and before the verdict: the release names only what is there', () => {
    const order = [at("stage('Archive desktop apps') {"), at("stage('Push platform images') {"), at("stage('GitHub release') {"), at("stage('Release verdict') {"), at("stage('Cleanup') {")];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  it('is for main only, and only for a build that released with the desktop apps: any other build says so and calls nothing', () => {
    assert.match(github, /if \(released && platformsNow && env\.BRANCH_NAME == 'main'\) \{/);
    assert.equal(code.split('github-release.mjs').length - 1, 1, 'one call of the script, in this stage');
    assert.ok(github.includes("'timeout 4200 node scripts/github-release.mjs'"), 'the upload of about 1.5 GB: the bound of 651 MB (1800 s) scaled by the bytes');
    assert.ok(!github.includes('timeout 1800'));
    assert.match(github, /\} else \{\s+echo 'no GitHub release \(only a build of main that released with the desktop apps makes one\)'/);
  });

  it('does not run when the archive or the push failed (the verdict says what is missing; a rebuild of the commit makes the release)', () => {
    assert.match(github, /if \(archiveFailure != null \|\| pushFailure != null\) \{\s+echo "GitHub release SKIPPED:/);
  });

  it('uses the credential AIM_GITHUB_CREDENTIALS_ID, no default, documented in the header with the other globals', () => {
    assert.ok(github.includes("env.AIM_GITHUB_CREDENTIALS_ID ?: ''"));
    assert.match(raw, /^\/\/ {3}AIM_GITHUB_CREDENTIALS_ID /m);
    assert.match(raw, /GitHub release \(main only:/, 'the stage list in the header names it');
  });

  it('looks for the credential first and says SKIPPED, in the console and the build description, when it is missing: the build result is not touched', () => {
    assert.match(github, /try \{\s+withCredentials\(\[usernamePassword\(credentialsId: githubCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN'\)\]\) \{\s+haveGithub = true\s+\}\s+\} catch \(credentialError\) \{\s+haveGithub = false/);
    assert.ok(github.includes(`if (!haveGithub) {
                    githubNote = "GitHub release SKIPPED: \${githubCred ? "no GitHub credential '" + githubCred + "'" : "AIM_GITHUB_CREDENTIALS_ID is not set"} (set`));
    assert.match(github, /if \(githubNote != null\) \{\s+echo githubNote\s+currentBuild\.description = /);
  });

  it('sends a build notification to AIM_NTFY_URL as a quoted shell variable, never interpolated into the command (both pipelines)', () => {
    const nightly = readFileSync(path.join(ROOT, 'Jenkinsfile.nightly'), 'utf8');
    for (const [name, text] of [['Jenkinsfile', raw], ['Jenkinsfile.nightly', nightly]]) {
      assert.ok(text.includes('-d "${env.BUILD_URL}console" "\\$AIM_NTFY_URL" >/dev/null || true'), `${name}: the URL is "$AIM_NTFY_URL"`);
      assert.ok(!text.includes('${env.AIM_NTFY_URL}'), `${name}: the URL is not put into the command by Groovy`);
    }
  });

  it('passes the token to the script only as the environment variable of withCredentials: a single-quoted command, never an echo or an interpolation of it', () => {
    assert.ok(!/\$\{?GITHUB_TOKEN/.test(github), 'the token is not interpolated into any string');
    assert.ok(!/echo[^\n]*GITHUB_TOKEN/.test(github));
    assert.match(github, /sh\(returnStatus: true, script: 'timeout 4200 node scripts\/github-release\.mjs'\)/);
    assert.ok(github.includes('withEnv(["VERSION=${version}", "GHCR_IMAGE=${ghcrImage}"])'), 'the release notes get the image only when the stage before published it');
  });

  it('maps the script\'s exit code: 0 published, 3 skipped (the build stays as it is), anything else UNSTABLE; it never fails the build', () => {
    assert.match(github, /if \(githubStatus == 0\) \{\s+githubNote = [^\n]*published"\s+\} else if \(githubStatus == 3\) \{\s+githubNote = "GitHub release SKIPPED:[^\n]*\n\s+\} else \{\s+currentBuild\.result = 'UNSTABLE'/);
    const skipped = github.slice(github.indexOf('githubStatus == 3'), github.indexOf('} else {', github.indexOf('githubStatus == 3')));
    assert.ok(!skipped.includes('currentBuild.result'), 'a skip leaves the build green');
    assert.ok(!/\berror\b ['"(]|\bunstable\(/.test(github), 'no error step');
    assert.equal(github.split('throw ').length - 1, 1, 'the one throw is the person\'s abort');
    assert.ok(!github.includes('getClass'), 'the failure line prints ${e} like the other catches: no reflection call a sandbox might refuse');
    assert.match(github, /githubNote = "GitHub release of v\$\{version\} FAILED \(\$\{e\}\):/);
    assert.match(github, /if \(e instanceof org\.jenkinsci\.plugins\.workflow\.steps\.FlowInterruptedException\) \{\s+throw e\s+\}\s+currentBuild\.result = 'UNSTABLE'/);
  });

  it('the script\'s exit codes are the ones the stage reads: 3 is its skipped code', async () => {
    const { EXIT_PUBLISHED, EXIT_SKIPPED } = await import('./github-release.mjs');
    assert.equal(EXIT_PUBLISHED, 0);
    assert.equal(EXIT_SKIPPED, 3);
  });
});

describe('the GitHub images: a main release publishes its two images to ghcr.io after the push and before the release notice, and never throws', () => {
  const images = stageText('GitHub images');

  it('runs after the platform push and before the GitHub release: the notes can name the image', () => {
    const order = [at("stage('Push platform images') {"), at("stage('GitHub images') {"), at("stage('GitHub release') {"), at("stage('Wiki') {"), at("stage('Release verdict') {")];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  it('is for main only, and only for a build that released with the platform work; any other build says so, publishes nothing and adds nothing to the description', () => {
    assert.match(images, /if \(released && platformsNow && env\.BRANCH_NAME == 'main'\) \{/);
    assert.equal(code.split('ci-ghcr.mjs').length - 1, 1, 'one call of the script, in this stage');
    assert.ok(images.includes("'timeout 3600 node scripts/ci-ghcr.mjs publish'"));
    assert.match(images, /\} else \{\s+echo 'no GitHub images \(only a build of main that released with the platform work publishes them; a sprint branch never does\)'\s+\}/);
    const other = images.slice(images.indexOf("echo 'no GitHub images"));
    assert.ok(!other.includes('ghcrNote ='), 'the description is not touched by a build that publishes nothing');
  });

  it('does not publish when the arm64 push failed: it says so (the verdict fails the build)', () => {
    assert.match(images, /if \(pushFailure != null\) \{\s+ghcrNote = "GitHub images SKIPPED: the arm64 image was not pushed/);
  });

  it('uses the GitHub credential of the release stage, from the Jenkins environment, probed first; a missing one SKIPS (UNSTABLE) and names write:packages', () => {
    assert.ok(images.includes("env.AIM_GITHUB_CREDENTIALS_ID ?: ''"));
    assert.match(images, /try \{\s+withCredentials\(\[usernamePassword\(credentialsId: ghcrCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN'\)\]\) \{\s+haveGhcr = true\s+\}\s+\} catch \(credentialError\) \{\s+haveGhcr = false/);
    assert.match(images, /if \(!haveGhcr\) \{\s+currentBuild\.result = 'UNSTABLE'\s+ghcrNote = "GitHub images SKIPPED: [^\n]*write:packages\)"/);
  });

  it('passes the token only as the environment variable of withCredentials: a single-quoted command, no string with it', () => {
    assert.ok(!/\$\{?GITHUB_TOKEN/.test(images));
    assert.ok(!/echo[^\n]*GITHUB_TOKEN/.test(images));
    assert.match(images, /withEnv\(\["VERSION=\$\{version\}", "TARGET=\$\{target\}", "AIM_GHCR_CONFIG=\$\{ghcrConfig\}"\]\) \{\s+def ghcrStatus = sh\(returnStatus: true, script: 'timeout 3600 node scripts\/ci-ghcr\.mjs publish'\)/);
  });

  it("maps the script's exit code: 0 published (and the image is handed to the release notes), 3 and any other UNSTABLE with their own words", () => {
    assert.match(
      images,
      /if \(ghcrStatus == 0\) \{\s+ghcrImage = "ghcr\.io\/hotdog-studio\/aim:\$\{version\}"\s+ghcrNote = "GitHub images ghcr\.io\/hotdog-studio\/aim:\$\{version\} published \(linux\/amd64, linux\/arm64\)"\s+\} else if \(ghcrStatus == 3\) \{\s+currentBuild\.result = 'UNSTABLE'\s+ghcrNote = "GitHub images SKIPPED: [^\n]*write:packages\)"\s+\} else \{\s+currentBuild\.result = 'UNSTABLE'\s+ghcrNote = "GitHub images of v\$\{version\} FAILED \(exit \$\{ghcrStatus\}[^\n]*run this build again on the same commit/,
    );
    assert.equal(images.split('ghcrImage =').length - 1, 1, 'set once: by the exit 0');
  });

  it("never throws but for a person's abort, and an exception is UNSTABLE with the run-again line", () => {
    assert.equal(images.split('throw ').length - 1, 1, 'the one throw is the abort');
    assert.match(images, /if \(e instanceof org\.jenkinsci\.plugins\.workflow\.steps\.FlowInterruptedException\) \{\s+throw e\s+\}\s+currentBuild\.result = 'UNSTABLE'\s+ghcrNote = "GitHub images of v\$\{version\} FAILED \(\$\{e\}\)[^\n]*run this build again on the same commit/);
    assert.ok(!/\berror\b ['"(]|\bunstable\(/.test(images), 'no error step');
  });

  it("names the run's Docker config folder under the workspace's tmp, with the build number, and removes it in its own finally: an abort or a rethrow leaves no token behind", () => {
    assert.match(images, /def ghcrTmp = pwd\(tmp: true\)\s+def ghcrConfig = "\$\{ghcrTmp\}\/aim-ghcr-\$\{env\.BUILD_NUMBER\}"/);
    assert.match(images, /\} finally \{\s+withEnv\(\["AIM_GHCR_CONFIG=\$\{ghcrConfig\}"\]\) \{\s+def ghcrRemoved = sh\(returnStatus: true, script: 'rm -rf "\$AIM_GHCR_CONFIG"'\)\s+if \(ghcrRemoved != 0\) \{\s+echo "WARNING [^\n]*\$\{ghcrConfig\}[^\n]*\$\{ghcrRemoved\}[^\n]*"\s+\}\s+\}\s+\}/);
    assert.ok(!images.split('\n').some((line) => line.trim().startsWith("sh 'rm -rf")), 'a plain sh would throw on a failed rm and could replace an abort: returnStatus only');
    const tried = images.indexOf('try {', images.indexOf('def ghcrConfig'));
    assert.ok(tried > images.indexOf('def ghcrConfig') && tried < images.indexOf('withCredentials', images.indexOf('def ghcrConfig')), 'the folder is made ready before the credential is bound, and the finally closes the try that holds the script call');
    assert.ok(images.indexOf('def ghcrConfig') < images.indexOf('ci-ghcr.mjs publish') && images.indexOf('ci-ghcr.mjs publish') < images.lastIndexOf('rm -rf'), 'removed after the script');
    assert.ok(!/rm -rf "\$\{/.test(images), 'the path reaches the shell as an environment variable, never inside the command text');
  });

  it("sweeps the folders an earlier hard crash left in the tmp folder before this run's try: the fixed prefix, one level, only inside that folder, returnStatus, skipped when the folder's name is empty", () => {
    assert.match(images, /if \(ghcrTmp\) \{\s+withEnv\(\["AIM_GHCR_TMP=\$\{ghcrTmp\}"\]\) \{\s+sh\(returnStatus: true, script: 'find "\$AIM_GHCR_TMP" -maxdepth 1 -type d -name "aim-ghcr-\*" -exec rm -rf \{\} \+'\)\s+\}\s+\}/);
    const sweep = images.indexOf('find "$AIM_GHCR_TMP"');
    assert.ok(images.indexOf('def ghcrConfig') < sweep, 'the folder is known first');
    assert.ok(sweep < images.indexOf('try {', images.indexOf('def ghcrConfig')), 'before the try that holds the script');
    assert.ok(sweep < images.indexOf('ci-ghcr.mjs publish'));
  });

  it("the folder's name is one the script accepts: the script requires an absolute path whose last name starts with aim-ghcr-", () => {
    const script = readFileSync(path.join(ROOT, 'scripts', 'ci-ghcr.mjs'), 'utf8');
    assert.ok(script.includes("'aim-ghcr-'") && images.includes('/aim-ghcr-'), 'the same prefix');
    assert.ok(script.includes('env.AIM_GHCR_CONFIG'), 'the name the Jenkinsfile sets is the name the script reads');
  });

  it('echoes each outcome and adds it to the build description', () => {
    assert.match(images, /if \(ghcrNote != null\) \{\s+echo ghcrNote\s+currentBuild\.description = currentBuild\.description \? "\$\{currentBuild\.description\}; \$\{ghcrNote\}" : ghcrNote/);
  });

  it('the image the release notes read starts empty and is declared with the other script fields, before the main block', () => {
    assert.match(code, /def ghcrImage = ''/);
    assert.ok(code.indexOf("@Field def ghcrImage = ''") < at('\nnode {'));
  });

  it('the header documents that the credential also publishes the images and needs write:packages, and the stage list names the stage in its place', () => {
    const header = raw.slice(0, raw.indexOf('// Build parameter'));
    assert.match(header, /AIM_GITHUB_CREDENTIALS_ID[\s\S]*write:packages/);
    assert.match(raw, /GitHub images \(main only:/);
    assert.ok(raw.indexOf('GitHub images (main only:') < raw.indexOf('GitHub release (main only:'), 'in stage order');
  });

  it("the script's exit codes are the ones the stage reads", async () => {
    const { EXIT_PUBLISHED, EXIT_REFUSED } = await import('./ci-ghcr.mjs');
    assert.equal(EXIT_PUBLISHED, 0);
    assert.equal(EXIT_REFUSED, 3);
  });
});

describe('the wiki, generated from docs/: a stage after the GitHub release, main only, that skips instead of failing', () => {
  const wiki = stageText('Wiki');

  it('runs after the GitHub release and before the verdict', () => {
    const order = [at("stage('GitHub release') {"), at("stage('Wiki') {"), at("stage('Release verdict') {")];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  it('is for a release of main only, and calls the script once, in this stage', () => {
    assert.match(wiki, /if \(released && env\.BRANCH_NAME == 'main'\) \{/);
    assert.equal(code.split('wiki.mjs').length - 1, 1, 'one call of the script');
    assert.ok(wiki.includes("'timeout 600 node scripts/wiki.mjs publish'"));
  });

  it('uses the same credential as the GitHub release, from the Jenkins environment, with no literal id', () => {
    assert.ok(wiki.includes("env.AIM_GITHUB_CREDENTIALS_ID ?: ''"));
    assert.match(wiki, /withCredentials\(\[usernamePassword\(credentialsId: wikiCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN'\)\]\)/);
  });

  it('skips with a line when the credential is missing or refused, and only another failure makes the build UNSTABLE', () => {
    assert.match(wiki, /if \(!haveWiki\) \{\s+wikiNote = "Wiki SKIPPED: no GitHub credential/);
    assert.match(wiki, /wikiStatus == 3\) \{\s+wikiNote = "Wiki SKIPPED: GitHub refused/);
    assert.match(wiki, /\} else \{\s+currentBuild\.result = 'UNSTABLE'\s+wikiNote = "Wiki FAILED/);
  });

  it('never puts the token in a string', () => {
    assert.ok(!/\$\{?GITHUB_TOKEN/.test(wiki));
  });
});

describe('the shared host: the Linux desktop agent and the Windows desktop agent are two VMs on one small PC, so the desktop check and the Windows lane\'s app smoke, app build and install check take turns', () => {
  const turnStart = at('def onHostTurn(');
  const turnText = code.slice(turnStart, at('\n}\n', turnStart) + 2);
  const waitFrom = turnText.indexOf('waitUntil(quiet: true)');
  const waited = waitFrom >= 0 ? blockFrom(turnText, waitFrom) : '';
  const turnCalls = [...code.matchAll(/onHostTurn\((['"])(.*?)\1, (\d+)\)/g)].map((m) => [m[2], Number(m[3])]);

  it('has one script field for who holds the turn and one for who has waited longest, each declared once with null', () => {
    assert.equal(code.split(/^@Field def hostTurn = null\b/m).length - 1, 1, 'declared once, with the literal null');
    assert.equal(code.split(/^@Field def hostNext = null\b/m).length - 1, 1, 'declared once, with the literal null');
    assert.equal(FIELDS.filter((field) => field === 'hostTurn').length, 1);
    assert.equal(FIELDS.filter((field) => field === 'hostNext').length, 1);
    assert.equal(code.split('hostTurn = who').length - 1, 1, 'the one place that takes the turn');
    assert.equal(code.split('hostTurn = null').length - 2, 1, 'the one place that gives it back (the field\'s declaration is the other)');
    assert.equal(code.split('hostNext = who').length - 1, 1, 'the one place that puts a waiter in the slot');
    assert.equal(code.split('hostNext = null').length - 1, 3, 'the field\'s declaration and the two places that empty the slot (the take and the finally)');
    const readers = compiledPieces().filter((piece) => /\bhostNext\b/.test(code.slice(piece.from, piece.to))).map((piece) => piece.name);
    assert.deepEqual(readers, ['def onHostTurn'], 'read by onHostTurn alone');
  });

  it('is a top-level function of its own, measured by the budget test, with the header the four holders call', () => {
    const piece = compiledPieces().find((found) => found.name === 'def onHostTurn');
    assert.ok(piece, 'the budget test reads onHostTurn as a piece of its own');
    assert.deepEqual(piece.params, ['who', 'waitMinutes', 'body']);
    assert.match(turnText, /^def onHostTurn\(String who, int waitMinutes, Closure body\) \{/);
    assert.ok(codeBytes(turnText) < 2000, 'a small piece');
  });

  it('waits with waitUntil(quiet: true) against a deadline it computes itself, with no timeout step and no catch around the wait (an abort stays an abort)', () => {
    assert.match(turnText, /def deadline = started \+ waitMinutes \* 60 \* 1000L/);
    assert.match(turnText, /def started = System\.currentTimeMillis\(\)/);
    assert.ok(waited.includes('System.currentTimeMillis() > deadline'), 'the closure ends the wait when the deadline has passed');
    assert.ok(!/\btimeout\(/.test(turnText), 'no timeout step: its expiry and an abort end the wait with the same exception');
    assert.ok(!/catch/.test(turnText), 'nothing turns an abort into "did not get its turn"');
    assert.equal(turnText.split('waitUntil(').length - 1, 1);
  });

  it('takes the turn only inside that closure, only when nobody has it and nobody else has waited longer, and empties the slot in the same go, with no step in the closure (CPS runs the branches on one thread and switches only at a step)', () => {
    assert.match(waited, /if \(hostTurn == null && \(hostNext == null \|\| hostNext == who\)\) \{\s+hostTurn = who\s+hostNext = null\s+took = true\s+\} else \{\s+if \(hostTurn != null\) \{\s+holder = hostTurn\s+\}\s+if \(hostNext == null\) \{\s+hostNext = who\s+\}\s+\}\s+took \|\| System\.currentTimeMillis\(\) > deadline/);
    assert.ok(!/\b(?:echo|error|sleep|sh|bat|node|stage|stageTimeout|timeout|parallel|waitUntil|unstash|stash|retry)\b\s*[('"]/.test(waited.slice(1)), 'no step inside the closure: a step is where CPS may switch to the other branch between the check and the take');
    assert.ok(!turnText.replace(waited, '').includes('hostTurn = who'), 'the turn is taken nowhere else');
    assert.ok(!turnText.replace(waited, '').includes('hostNext = who'), 'the slot is filled nowhere else');
    assert.match(raw, /CPS runs every branch of a `parallel` on one thread and switches between them only at a step/, 'a comment says why the check and the take cannot be split');
  });

  it('fails when the deadline passes first, naming who waited, for how long, and who still had the turn', () => {
    assert.match(turnText, /if \(!took\) \{\s+error "\$\{who\} did not get its turn on the shared host within \$\{waitMinutes\} minutes: \$\{holder\} still had it"\s+\}/);
    assert.equal(turnText.split('error "').length - 1, 1, 'one failure, and only for a real expiry');
  });

  it('says one line, once it has the turn, when it had to wait: who waited, how long (in milliseconds, as the pipeline\'s other waits are), and who ran meanwhile', () => {
    assert.match(turnText, /if \(holder != null\) \{\s+echo "the shared host: \$\{who\} waited \$\{System\.currentTimeMillis\(\) - started\} ms while \$\{holder\} ran"\s+\}/);
    assert.equal(turnText.split('echo ').length - 1, 1);
  });

  it('uses no division, no remainder, no intValue and no intdiv: the pipeline runs in Jenkins\'s sandbox, and the file has no run-time precedent for those (only the long subtraction, multiplication and comparisons it already uses)', () => {
    assert.doesNotMatch(turnText, /\/|%|\.intValue\(|intdiv/);
    assert.ok(!turnText.includes('waitedSeconds'));
  });

  it('runs the wait, the failure, the line and the body inside ONE try, whose finally gives back the turn and the slot only when they are still this call\'s, so an abort anywhere leaves neither held and a turn is never taken from another holder', () => {
    assert.match(turnText, /\n\s{8}body\(\)\n\s{4}\} finally \{\n\s{8}if \(hostTurn == who\) \{\n\s{12}hostTurn = null\n\s{8}\}\n\s{8}if \(hostNext == who\) \{\n\s{12}hostNext = null\n\s{8}\}\n\s{4}\}\n\}$/, 'the body, then the finally, and nothing after it');
    assert.equal(turnText.split('try {').length - 1, 1, 'one try');
    assert.equal(turnText.split('finally {').length - 1, 1, 'one finally');
    const tried = turnText.indexOf('try {');
    for (const inside of ['waitUntil(', 'error "', 'echo "', 'body()']) assert.ok(turnText.indexOf(inside) > tried, `${inside} is inside the try`);
    assert.ok(turnText.indexOf('def took = false') < tried && turnText.indexOf('def holder = null') < tried, 'the locals come before it');
  });

  it('is called four times and nowhere else: the Linux desktop check (the longest turn of the Windows lane and a minute), and the Windows lane\'s preflight:app, build:desktop and install check (the Linux check\'s turn and a minute)', () => {
    assert.deepEqual(turnCalls, [
      ['the Linux desktop check', HOST_WAIT_LINUX_MINUTES],
      ["the Windows app lane's preflight:app", HOST_WAIT_WINDOWS_MINUTES],
      ["the Windows app lane's build:desktop", HOST_WAIT_WINDOWS_MINUTES],
      ["the Windows app lane's install check", HOST_WAIT_WINDOWS_MINUTES],
    ]);
    const turnBounds = [...desktopText.matchAll(/onHostTurn\([^\n]*\) \{\s+stageTimeout\('[^']+', (\d+)\)/g)].map((m) => Number(m[1]));
    assert.deepEqual(turnBounds, [45, 60, INSTALL_CHECK_MINUTES], 'the Windows turns\' own bounds');
    for (const bound of turnBounds) assert.ok(HOST_WAIT_LINUX_MINUTES > bound, `the Linux check's wait (${HOST_WAIT_LINUX_MINUTES}) covers a Windows turn of ${bound} and a minute`);
    assert.equal(HOST_WAIT_LINUX_MINUTES, INSTALL_CHECK_MINUTES + 1);
    assert.equal(HOST_WAIT_WINDOWS_MINUTES, CHECK_MINUTES + 1);
    assert.equal(HOST_WAIT_LINUX_MINUTES, 170);
    assert.equal(HOST_WAIT_WINDOWS_MINUTES, 20);
    assert.equal(code.split('onHostTurn(').length - 1, 5, 'the definition and the four calls');
  });

  it('takes the Linux check\'s turn around the check\'s own stageTimeout and nothing else of the stage: not the checkout, the install, the unstash or the clean-up', () => {
    const stage = stageText('AppImage desktop: x64');
    const turn = blockFrom(stage, stage.indexOf('onHostTurn('));
    assert.ok(turn.includes("stageTimeout('AppImage desktop: x64 check', "), 'the check\'s bound is inside the turn');
    assert.ok(turn.includes('desktop-check-linux.mjs --appimage'), 'and the check');
    for (const outside of ['checkout scm', 'corepack pnpm install', "unstash 'aim-appimage-x64'", '--clean-up', 'deleteDir()']) {
      assert.ok(!turn.includes(outside), `${outside} is outside the turn`);
    }
    assert.match(turn, /^\{\s+checkStarted = true\s+stageTimeout\(/, 'the check counts as started once it has the turn, so a wait that failed runs no clean-up');
    assert.ok(stage.indexOf("unstash 'aim-appimage-x64'") < stage.indexOf('onHostTurn('), 'the AppImage is unstashed before the wait');
    assert.ok(stage.indexOf('onHostTurn(') < stage.indexOf('} finally {'), 'the turn is given back before the clean-up runs');
  });

  it('takes the Windows lane\'s turns around the stageTimeouts of preflight:app, build:desktop and the install check (its withEnv inside), and no other stage', () => {
    const app = blockFrom(stageText('Windows app: preflight:app'), stageText('Windows app: preflight:app').indexOf('onHostTurn('));
    assert.match(app, /^\{\s+stageTimeout\('Windows app: preflight:app', 45\) \{\s+bat 'corepack pnpm preflight:app --fetch'\s+\}\s+\}$/);
    const build = stageText('Windows app: build:desktop');
    assert.match(blockFrom(build, build.indexOf('onHostTurn(')), /^\{\s+stageTimeout\('Windows app: build:desktop', 60\) \{\s+bat 'corepack pnpm build:desktop --fetch'\s+\}\s+\}$/);
    const install = stageText('Windows app: install check');
    assert.match(blockFrom(install, install.indexOf('onHostTurn(')), new RegExp(String.raw`^\{\s+stageTimeout\('Windows app: install check', ${INSTALL_CHECK_MINUTES}\) \{\s+withEnv\(\['AIM_INSTALL_CHECK=lane'\]\) \{\s+bat 'node scripts/install-check\.mjs'\s+\}\s+\}\s+\}$`));
    for (const [name] of LANE) {
      const expected = ['Windows app: preflight:app', 'Windows app: build:desktop', 'Windows app: install check'].includes(name);
      assert.equal(stageText(name).includes('onHostTurn('), expected, `${name}${expected ? ' takes' : ' does not take'} a turn`);
    }
    assert.equal(desktopText.split('onHostTurn(').length - 1, 3);
    assert.equal(appImageText.split('onHostTurn(').length - 1, 1);
  });

  it('the lanes\' comments say why the turns exist and what their bounds add', () => {
    const comment = (from, to) => raw.slice(raw.indexOf(from), raw.indexOf(to));
    const linux = comment('// \'AppImage desktop: x64\' starts the stashed AppImage', 'def appImageStages()');
    const windows = comment('// The Windows app lane, run BESIDE', 'def desktopStages()');
    for (const text of [linux, windows]) {
      assert.match(text, /two VMs on one small PC|share one small PC/, 'the shared host is named in plain words');
      assert.match(text, /take turns|turn on the shared host/, 'the turns are named');
      assert.match(text, /does not get ahead of one that has been waiting/, 'why the slot is there');
      assert.match(text, /meets one turn at most: the one that is running when it starts to wait/, 'a wait meets one turn at most');
      assert.ok(!/which takes no turn/.test(text), 'build:desktop takes a turn now');
    }
    assert.ok(linux.includes('10 + 5 + 15 + 170 + 19 + 5 = 224'), 'the Linux lane\'s arithmetic');
    assert.ok(windows.includes('564 + 3 x 20 + 10 + 5 = 639'), 'the Windows lane\'s arithmetic');
  });
});
