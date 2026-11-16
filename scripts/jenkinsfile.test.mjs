// Pins the shape of the Jenkinsfile's three-images release (the arm64 and Windows images, built on the build agents; D100: only on main or on request,
// beside the controller's tests, pushed after the quality gate and the tag): the stage order, what runs only for a build that makes them, the timeouts,
// the engine check, cleanup by name, and that nothing about the controller's own amd64 build and push changed. Jenkins is not run here, so this reads the file's text; it also checks that every bracket, brace and quote of the Groovy
// closes (no Groovy is installed on the developer machines or the Jenkins controller's test lanes). A comment or a string cannot satisfy a
// check: the matched text is looked up in the code with comments blanked. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { PLATFORMS, imageTags } from './ci-images.mjs';
import { groovyProblems, withoutComments } from './groovy-check.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const raw = readFileSync(path.join(ROOT, 'Jenkinsfile'), 'utf8');

const code = withoutComments(raw);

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

describe('the controller\'s own amd64 release is untouched', () => {
  it('builds the image with the same docker.build line, no platform flag and no new build argument', () => {
    const line = code.split('\n').find((l) => l.includes('docker.build(env.APP_IMAGE'));
    assert.equal(
      line?.trim(),
      'app = docker.build(env.APP_IMAGE, "--build-arg APP_VERSION=${version} --build-arg NEXT_PUBLIC_APP_VERSION=${version} --label org.opencontainers.image.revision=${scmVars?.GIT_COMMIT ?: \'unknown\'} --label org.opencontainers.image.version=${version} --label org.opencontainers.image.source=https://github.com/hotdog-Studio/aim .")',
    );
    assert.equal(code.split('docker.build(').length - 1, 1, 'one docker.build, the controller\'s');
  });

  it('pushes the amd64 tags through scripts/ci-release.mjs only, once, in the Release stage', () => {
    assert.equal(code.split("sh 'node scripts/ci-release.mjs'").length - 1, 1);
    const release = stageText('Release');
    assert.ok(release.includes("sh 'node scripts/ci-release.mjs'"));
    assert.ok(!/arm64|-win|windows/.test(release.replace(/windows-x64|released/g, '')), 'the Release stage knows nothing of the agents');
  });

  it('keeps the one blanket prune where it was: the controller\'s Cleanup stage', () => {
    assert.equal(code.split('docker system prune').length - 1, 1);
    assert.ok(stageText('Cleanup').includes('docker system prune -f'));
  });
});

/** The text of the platforms' build: the closure the top-level parallel runs beside the controller's stages (up to the parallel that runs it). */
const platformText = code.slice(at('def platformStages = {'), at('def lanes = '));
/** The controller's own stages: the closure run alone for a build with no platform images, and beside the platforms' build for the others. */
const controllerText = code.slice(at('def controllerStages = {'), at('def platformStages = {'));
/** The arm64 and the Windows agent's work inside the platforms' build. */
const armText = platformText.slice(platformText.indexOf("'linux-arm64': {"), platformText.indexOf("'windows-x64': {"));
const winText = platformText.slice(platformText.indexOf("'windows-x64': {"), platformText.indexOf('agentBuilds.failFast'));

/** `steps` appear in `text` in this order (each after the one before it). */
function inOrder(text, steps) {
  let from = -1;
  for (const step of steps) {
    const i = text.indexOf(step, from + 1);
    assert.ok(i > from, `${step} comes after the one before it`);
    from = i;
  }
}

describe('the platform images (D100: on main or on request, beside the tests, pushed after the gate and the tag)', () => {
  it('the stage order: Version, then the controller\'s stages and the platforms\' build in parallel, then the join, Platform agents ready, Release, Push, Cleanup (build before tag, tag before push)', () => {
    const order = [
      at("stage('Version') {"),
      at('def controllerStages = {'),
      at("stage('SonarQube Quality Gate') {"),
      at('def platformStages = {'),
      at('parallel lanes'),
      at("stage('Platform agents ready') {"),
      at("stage('Release') {"),
      at("stage('Push platform images') {"),
      at("stage('Cleanup') {"),
    ];
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(at("stage('Install') {") > at('def controllerStages = {'), 'the controller\'s stages start with Install');
  });

  it('are made by main, or by a branch build that asked (BUILD_PLATFORM_IMAGES), never with the kill switch off: ONE definition, decided once in the Version stage', () => {
    assert.match(code, /def platformsWanted\(scmVars, String mode\) \{\s+if \(mode == 'off' \|\| !scmVars\?\.GIT_COMMIT\) \{ return false \}\s+return env\.BRANCH_NAME == 'main' \|\| params\.BUILD_PLATFORM_IMAGES\?\.toString\(\) == 'true'\s+\}/);
    assert.equal(code.split('platformsWanted(').length - 1, 2, 'its definition and the one call');
    assert.match(stageText('Version'), /platformsNow = platformsWanted\(scmVars, platformImages\)/);
    assert.match(code, /def platformsNow = false/, 'the default is no platform images');
  });

  it('the build parameter is a boolean that defaults to false and is read null-safely (a pipeline has no parameter until a build has declared it)', () => {
    assert.match(code, /properties\(\[\s+disableConcurrentBuilds\(\),\s+parameters\(\[booleanParam\(name: 'BUILD_PLATFORM_IMAGES', defaultValue: false,/);
    assert.ok(!/params\.BUILD_PLATFORM_IMAGES(?!\?\.toString)/.test(code), 'only ever read through ?.toString(): an absent parameter is null');
    assert.equal(code.split('params.').length - 1, 1, 'read in one place');
  });

  it('a build with no platform images runs the controller\'s stages alone: no agent is asked for, nothing is stashed, nothing is cleaned', () => {
    assert.match(code, /\} else \{\s+controllerStages\(\)\s+\}/);
    assert.ok(!/node\(|onAgent|ci-images|linux-arm64|windows-x64|stash|unstash/.test(controllerText), 'the controller\'s closure knows nothing of the agents');
    const version = stageText('Version');
    assert.ok(version.indexOf('if (platformsNow) {') < version.indexOf("stash name: 'aim-ci-images'"), 'the stash is made only for a build with platform images');
    assert.match(version, /\} else if \(platformImages != 'off'\) \{\s+if \(releasingBranch\(version\)\) \{\s+currentBuild\.description = 'no platform images \(built on main, or on request: BUILD_PLATFORM_IMAGES\); a release of this branch is the linux\/amd64 image only'/);
    // a branch that never releases does not claim a release (M7)
    assert.match(version, /\} else \{\s+currentBuild\.description = 'no platform images, and this branch does not release \(platform images are built on main, or on request: BUILD_PLATFORM_IMAGES\)'/);
  });

  it('are built IN PARALLEL with the controller\'s stages, from right after Version, one top-level parallel with failFast', () => {
    assert.match(code, /if \(platformsNow\) \{[\s\S]*def lanes = \['controller': controllerStages, 'platforms': platformStages\]\s+lanes\.failFast = true\s+try \{\s+parallel lanes\s+\} catch \(e\) \{/);
    assert.ok(at("stage('Version') {") < at('def controllerStages = {'));
    assert.ok(!/stage\('(Windows base|Build platform images)'\)/.test(code), 'no platform stage waits for the quality gate any more');
  });

  it('a failed controller stage stops the platform builds and removes what they made; a failed platform build does not stop the tests, and fails the build after the join, before the tag', () => {
    // the controller's failure: parallel throws it, the catch cleans by name and throws it again
    assert.match(code, /\} catch \(e\) \{\s+echo "[^"]*"\s+cleanPlatformImages\(platformsBuilt, imageEnv\)\s+throw e\s+\}\s+if \(platformFailure != null\) \{/);
    // the platforms' failure: caught inside their own branch (so failFast is not triggered by it), kept, cleaned
    assert.match(platformText, /\} catch \(e\) \{\s+echo "platform images: the build ended early: \$\{e\}"\s+platformFailure = e\s+cleanPlatformImages\(platformsBuilt, imageEnv\)\s+stage\('Platform images failed'\) \{\s+catchError\(buildResult: 'SUCCESS', stageResult: 'FAILURE'\) \{\s+error "[^"]*"\s+\}\s+\}\s+\}\s+\}/);
    // the stage view shows the failure, and the marker never touches the build result (a result is only ever made worse): the failure is still thrown after the join
    assert.ok(!/buildResult: '(FAILURE|UNSTABLE)'/.test(platformText));
    assert.ok(!/throw/.test(platformText), 'the platforms\' branch never throws: only the join does');
    // the join throws it before anything is released
    assert.match(code, /if \(platformFailure != null\) \{\s+echo '[^']*'\s+throw platformFailure\s+\}/);
    assert.ok(at('throw platformFailure') < at("stage('Platform agents ready') {"));
  });

  it('push nothing before the quality gate and the tag: no push or tag step in the platforms\' build, and the push only in the Push stage, after the Release stage', () => {
    assert.ok(!/ci-images\.mjs (push|ready)|ci-release/.test(platformText), 'the platforms\' build only builds and checks');
    assert.equal(code.split('ci-images.mjs push').length - 1, 2, 'one push per platform');
    assert.ok(stageText('Push platform images').includes('ci-images.mjs push arm64') && stageText('Push platform images').includes('ci-images.mjs push win'));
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

  it('use the two agents by label, each inside a timeout that covers the wait for the agent; the build\'s work through onAgentSoon (D95: ten minutes to START there)', () => {
    assert.match(code, /def onAgent\(String label, int minutes, Closure body\) \{[\s\S]*timeout\(time: minutes, unit: 'MINUTES'\) \{\s+node\(label\) \{/);
    const plain = [...code.matchAll(/onAgent\('([\w-]+)', (\d+)\)/g)].map((m) => [m[1], Number(m[2])]);
    assert.deepEqual(plain, [['linux-arm64', 30], ['windows-x64', 90]], 'only the pushes use the plain onAgent (the clean helper passes a variable label)');
    const soon = [...code.matchAll(/onAgentSoon\('([\w-]+)', (\d+), (\d+)\)/g)].map((m) => [m[1], Number(m[2]), Number(m[3])]);
    assert.deepEqual(soon, [['linux-arm64', 10, 120], ['windows-x64', 10, 600], ['linux-arm64', 10, 30], ['windows-x64', 10, 30]], 'the builds, then the ready look: every agent stage has D95\'s ten minutes to start');
    assert.match(code, /echo "agent '\$\{label\}'/, 'the failure line names the agent');
    assert.match(platformText, /agentBuilds\.failFast = true\s+parallel agentBuilds/);
    assert.ok(!/onAgent\(/.test(platformText), 'no plain onAgent in the build: its wait for the node counts against the long bound');
  });

  it('gives the Windows push 90 minutes (its first push uploads the base image\'s layers too) and the arm64 push 30', () => {
    const push = stageText('Push platform images');
    assert.match(push, /onAgent\('linux-arm64', 30\)/);
    assert.match(push, /onAgent\('windows-x64', 90\)/);
  });

  it('each agent checks out its own tree, at the controller\'s commit', () => {
    assert.equal(platformText.split('def got = checkout scm').length - 1, 2);
    assert.equal(platformText.split('if (got.GIT_COMMIT != commit)').length - 1, 2);
  });

  it('each agent\'s work lists its platform as built before anything else, so the clean-up finds what a failed or aborted step left (arm64 and win)', () => {
    assert.match(armText, /stage\('Image: linux-arm64'\) \{\s+platformsBuilt << 'arm64'\s+deleteDir\(\)/);
    assert.match(winText, /platformsBuilt << 'win'\s+try \{\s+deleteDir\(\)/);
    assert.equal(code.split('platformsBuilt << ').length - 1, 2);
  });

  it('arm64 starts with the Docker engine check, then the sweep, the build and the start check', () => {
    inOrder(armText, ["'node scripts/ci-images.mjs engine arm64'", "'node scripts/ci-images.mjs sweep arm64'", "'node scripts/ci-images.mjs build arm64'", "'node scripts/ci-images.mjs check arm64'"]);
  });

  it('push from the stashed script on each agent and remove what the build made, by name', () => {
    const push = stageText('Push platform images');
    assert.match(push, /sh 'node scripts\/ci-images\.mjs push arm64'/);
    assert.match(push, /bat 'node scripts\/ci-images\.mjs push win'/);
    assert.equal(push.split("unstash 'aim-ci-images'").length - 1, 2);
    assert.match(stageText('Version'), /stash name: 'aim-ci-images', includes: 'scripts\/ci-images\.mjs,scripts\/ci-release\.mjs'/);
    assert.match(push, /ci-images\.mjs clean arm64/);
    assert.match(push, /ci-images\.mjs clean win/);
  });

  it('are cleaned in the pipeline\'s finally, whatever the result, and a clean never fails the build', () => {
    assert.match(code, /\} finally \{\s+cleanPlatformImages\(platformsBuilt, imageEnv\)\s+notifyNtfy\(\)/);
    const clean = code.slice(at('def cleanPlatformImages'), at('def platformsWanted'));
    assert.match(clean, /try \{[\s\S]*onAgentSoon\(labels\[key\], 2, 10\)[\s\S]*\} catch \(e\) \{\s+built\.remove\(key\)\s+echo/, 'one short attempt per platform: 2 minutes to start, 10 to clean, and a failed one leaves the list (M3)');
    assert.ok(!/onAgent\(/.test(clean), 'the clean-up has no plain onAgent: its wait for the node was 10 minutes, up to three times');
    assert.match(clean, /clean \$\{key\}/);
  });

  it('never switch an engine or context, never prune on an agent, never run a test lane or Sonar there', () => {
    const agentCode = platformText + stageText('Push platform images') + code.slice(at('def cleanPlatformImages'), at('def platformsWanted'));
    assert.ok(!/docker context|DockerCli|--context|prune/.test(agentCode));
    assert.ok(!/vitest|cypress|sonar|test:ci|test:scripts|preflight|lint|typecheck/i.test(agentCode), 'no test lane on an agent');
  });

  it('push names, per platform, exactly the tags scripts/ci-images.mjs makes (the same suffixes the docs promise)', () => {
    assert.deepEqual(Object.keys(PLATFORMS).sort(), ['arm64', 'win']);
    assert.deepEqual(imageTags({ branch: 'main', version: '1.18.1', platform: 'arm64' }), ['1.18.1-arm64', 'latest-arm64']);
    assert.deepEqual(imageTags({ branch: 'main', version: '1.18.1', platform: 'win' }), ['1.18.1-win', 'latest-win']);
    assert.deepEqual(imageTags({ branch: 'sprint-18/windows', version: '1.18.1', platform: 'win' }), ['1.18.1-win'], 'a branch build that asked never gets a latest tag');
    assert.ok(!code.includes(':latest'), 'the Jenkinsfile names no tag; scripts/ci-release.mjs and scripts/ci-images.mjs do');
  });

  it('the agent registry is its own global with the tailnet default, apart from the controller\'s loopback AIM_REGISTRY', () => {
    assert.match(code, /AIM_AGENT_REGISTRY \?: 'registry\.example\.com'/);
    assert.match(code, /def registry\s+= env\.AIM_REGISTRY \?: '127\.0\.0\.1:5000'/);
  });
});

describe('the Windows agent\'s work (R1160: the base first; D100: one node block, one install)', () => {
  const base = stageText('Windows base: windows-x64');
  const image = stageText('Image: windows-x64');

  it('comes after Version and before the join, beside the controller\'s stages', () => {
    const positions = ['Version', 'Windows base: windows-x64', 'Image: windows-x64', 'Platform agents ready'].map((name) => at(`stage('${name}') {`));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);
    assert.ok(!controllerText.includes('Windows base'));
  });

  it('runs on the Windows agent through onAgentSoon (10 minutes to get the node, 600 for the node block: 10 + 5 + the base\'s 420 + the image\'s 150 + 15 of slack), in ONE block with one checkout, cleaned in a finally', () => {
    assert.match(winText, /onAgentSoon\('windows-x64', 10, 600\) \{/);
    assert.equal(winText.split('onAgentSoon(').length - 1, 1, 'one node block for both stages: the executor is never released between them');
    assert.equal(winText.split('def got = checkout scm').length - 1, 1);
    assert.match(winText, /platformsBuilt << 'win'\s+try \{\s+deleteDir\(\)\s+def got = checkout scm\s+if \(got\.GIT_COMMIT != commit\)/);
    assert.equal(winText.split('deleteDir()').length - 1, 2, 'one at the start, one in the finally');
    assert.match(winText, /\} finally \{\s+deleteDir\(\)/);
    assert.ok(stageText('Version').includes('imageEnv = platformImageEnv(scmVars, version)'), 'one definition of the agents\' environment');
  });

  it('each stage has its own bound inside the node block: 420 minutes for the base, 150 for the image', () => {
    assert.match(base, /timeout\(time: 420, unit: 'MINUTES'\) \{/);
    assert.match(image, /timeout\(time: 150, unit: 'MINUTES'\) \{/);
  });

  it('the base stage does the least that is safe: the engine check, the sweep, the install (tools:fetch\'s timeout path loads a module that needs node_modules), tools:fetch, base win, and reads the choice; no stamp, no build', () => {
    inOrder(base, ["bat 'node scripts/ci-images.mjs engine win'", "bat 'node scripts/ci-images.mjs sweep win'", "bat 'corepack pnpm install --frozen-lockfile'", "bat 'corepack pnpm tools:fetch --skip=ascmhl'", "bat 'node scripts/ci-images.mjs base win'", "bat(returnStdout: true, script: '@node scripts/ci-images.mjs chosen').trim()"]);
    assert.ok(!/ci-images\.mjs (stamp|build|check|push|clean)|build:app/.test(base));
    assert.equal(base.split("bat '").length - 1, 5);
  });

  it('pnpm install runs ONCE on the Windows agent per build: the image stage reuses the base stage\'s install, in the same workspace at the same commit', () => {
    // any spelling of an install on the agent (install, i, add, ci), not one literal: the platform lane has exactly one, in the base stage
    const installs = (text) => [...text.matchAll(/\bpnpm\s+(?:install|i|add|ci)\b/g)].length;
    assert.equal(installs(platformText), 1, 'one install in the whole platform lane');
    assert.equal(installs(base), 1, 'and it is the base stage\'s');
    assert.equal(installs(armText), 0, 'the arm64 build installs nothing on the host (the Dockerfile builds in the image)');
    assert.ok(!/install/.test(image), 'the image stage installs nothing');
    assert.ok(!/deleteDir|checkout/.test(image), 'and does not clear or re-check-out the workspace its install is in');
    assert.ok(winText.indexOf("stage('Windows base: windows-x64')") < winText.indexOf("stage('Image: windows-x64')"));
  });

  it('the image stage: the engine check again, tools:fetch (finds them in place), the base listing, the stamp, the build, the image build and the start check, in that order', () => {
    inOrder(image, [
      "bat 'node scripts/ci-images.mjs engine win'",
      "bat 'corepack pnpm tools:fetch --skip=ascmhl'",
      "bat 'node scripts/ci-images.mjs base win'",
      "bat 'node scripts/ci-images.mjs stamp'",
      "bat 'corepack pnpm build:app'",
      "bat 'node scripts/ci-images.mjs build win'",
      "bat 'node scripts/ci-images.mjs check win'",
    ]);
    assert.ok(!/ci-images\.mjs sweep/.test(image), 'the sweep is the base stage\'s, at the start of the node block');
  });

  it('hands the base it prepared to the image stage as WIN_BASE, so a candidate it rejected and removed is not pulled a second time', () => {
    assert.match(code, /def windowsBase = ''/);
    assert.match(base, /windowsBase = bat\(returnStdout: true, script: '@node scripts\/ci-images\.mjs chosen'\)\.trim\(\)/);
    assert.match(image, /withEnv\(imageEnv \+ \["WIN_BASE=\$\{windowsBase\}"\]\) \{\s+bat 'node scripts\/ci-images\.mjs engine win'/);
    assert.equal(code.split("bat 'node scripts/ci-images.mjs base win'").length - 1, 2, 'base win runs in both stages: the first pulls, the second lists');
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

  it('the watcher polls against a deadline it computes, quietly: no timeout whose abort and expiry look alike, no catch that turns a user\'s abort into "did not answer", no poll line (M1)', () => {
    assert.match(soon, /def deadline = System\.currentTimeMillis\(\) \+ answerMinutes \* 60 \* 1000L/);
    assert.match(soon, /waitUntil\(quiet: true\) \{ started \|\| System\.currentTimeMillis\(\) > deadline \}/);
    assert.ok(!/timeout\(/.test(soon), 'the watcher has no timeout step');
    assert.ok(!/catch/.test(soon), 'the watcher catches nothing: an abort stays an abort');
    assert.equal(soon.split('error "agent').length - 1, 1, 'one "did not answer", and only for a real expiry');
  });

  it('the work branch\'s line does not claim a stage that never got a node ran or ran out of its long bound (M1)', () => {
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

describe('a tag never goes up with a platform image that cannot be pushed, and an incomplete release says so (I2)', () => {
  it('the agents are asked once more right before the tag, in a stage between the build of the images and the Release stage, that runs only for a release with both start checks passed', () => {
    const ready = stageText('Platform agents ready');
    // a build with platform images whose agents both passed their start check AND that will release (a branch build that asked, or an UNSTABLE build, has nothing to tag)
    assert.match(ready, /if \(platformsNow && platformImagesDone\.size\(\) == 2 && releasesNow\(scmVars, gitCred, version\)\) \{/);
    // through onAgentSoon: D95's ten minutes to start the stage on the agent hold here too, with 30 for the stage itself (m3)
    assert.match(ready, /onAgentSoon\('linux-arm64', 10, 30\)[\s\S]*unstash 'aim-ci-images'[\s\S]*sh 'node scripts\/ci-images\.mjs ready arm64'/);
    assert.match(ready, /onAgentSoon\('windows-x64', 10, 30\)[\s\S]*unstash 'aim-ci-images'[\s\S]*bat 'node scripts\/ci-images\.mjs ready win'/);
    assert.ok(!/onAgent\(/.test(ready), 'no plain onAgent: its wait for the node counts against the long bound');
    assert.match(ready, /agentReady\.failFast = true\s+parallel agentReady/);
    assert.ok(!/ci-images\.mjs (push|clean|build|check)/.test(ready), 'it only looks');
  });

  it('the push stage names what was pushed, and a failed push says in the console and the build description that the release is incomplete, which image is missing, and the repair', () => {
    const push = stageText('Push platform images');
    assert.equal(code.split("platformsPushed << ").length - 1, 2, 'recorded after each push returned');
    assert.match(push, /sh 'node scripts\/ci-images\.mjs push arm64'\s+\}\s+platformsPushed << 'arm64'/);
    assert.match(push, /bat 'node scripts\/ci-images\.mjs push win'\s+\}\s+platformsPushed << 'win'/);
    assert.match(push, /\} catch \(e\) \{[\s\S]*RELEASE v\$\{version\} IS INCOMPLETE: the git tag and the linux\/amd64 image exist; the \$\{missing\} image was NOT pushed[\s\S]*To repair: \$\{repair\}[\s\S]*currentBuild\.description = [\s\S]*throw e/);
    assert.match(push, /run this build again on the SAME commit/);
    // M1: main rebuilds with Build Now; a branch build that asked must ask again, a plain Build Now would make no platform images
    assert.match(push, /def again = env\.BRANCH_NAME == 'main' \? 'Replay it, or Build Now before the branch moves' : 'Replay it, or Build with Parameters with BUILD_PLATFORM_IMAGES ticked before the branch moves \(a plain Build Now would make no platform images\)'/);
    assert.match(push, /def repair = "run this build again on the SAME commit \(\$\{again\}\)/);
    // m2: when both pushes finished and something after them failed, no image is missing, and the text says so instead of naming an empty one
    assert.match(push, /if \(notPushed\.isEmpty\(\)\) \{[\s\S]*both platform images were pushed; the build failed after them[\s\S]*\} else \{\s+echo "RELEASE v\$\{version\} IS INCOMPLETE/);
    assert.ok(push.indexOf('notPushed.isEmpty()') < push.indexOf('the ${missing} image was NOT pushed'), 'the missing-image text lives only in the branch that has a missing image');
    assert.ok(push.indexOf('parallel agentPushes') < push.indexOf('RELEASE v'), 'said after the push branches ended');
  });

  it('prints what the arm64 engine holds after the clean, for the owner\'s decision on its build cache (M12), without pruning anything', () => {
    assert.match(stageText('Push platform images'), /ci-images\.mjs clean arm64'\s+\}[\s\S]*sh 'docker system df \|\| true'/);
  });
});

describe('the stash the agents unstash', () => {
  it('holds every file the push and clean steps load: ci-images.mjs imports only node: modules and ci-release.mjs (tools-manifest.mjs is loaded for a Windows build, which has the whole checkout)', () => {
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
    assert.match(platformText, /bat 'node scripts\/ci-images\.mjs check win'\n\s+platformImagesDone << 'win'/);
    assert.equal(code.split('platformImagesDone <<').length - 1, 2);
    assert.ok(!code.includes('platformImagesBuilt'), 'one record of what was built: the per-platform list');
  });

  it('AIM_PLATFORM_IMAGES: read first (the Version stage, by scripts/ci-images.mjs mode), off says so in the log and the build description, and no platform stage runs (platformsWanted answers false before anything else)', () => {
    const version = stageText('Version');
    assert.ok(version.indexOf("platformImages = sh(returnStdout: true, script: 'node scripts/ci-images.mjs mode').trim()") >= 0);
    assert.ok(version.indexOf('ci-images.mjs mode') < version.indexOf('gitCred'), 'before anything else of the stage');
    assert.match(version, /if \(platformImages == 'off'\) \{\s+currentBuild\.description = 'linux\/amd64 only \(AIM_PLATFORM_IMAGES=off\)'\s+echo 'AIM_PLATFORM_IMAGES=off: THIS BUILD HAS NO ARM64 AND NO WINDOWS IMAGE/);
    assert.ok(version.indexOf("platformImages == 'off'") < version.indexOf('platformsWanted('), 'the switch is read before the decision');
    assert.match(code, /def platformImages = 'on'/, 'the default is on: both images are required of a build that makes them');
    assert.match(raw, /AIM_PLATFORM_IMAGES {4}unset or 'on'/);
  });

  it('a failed or aborted platform build is cleaned at once from the controller (container by name first), not only at the pipeline end', () => {
    const clean = code.slice(code.indexOf('def cleanPlatformImages'), code.indexOf('def platformsWanted'));
    assert.match(clean, /built\.remove\(key\)/, 'a cleaned platform leaves the list, so the pipeline finally does not clean it twice');
    assert.equal(code.split('cleanPlatformImages(platformsBuilt, imageEnv)').length - 1, 4, 'the platforms\' catch, the join\'s catch, the Push stage\'s else and the pipeline\'s finally');
  });

  it('sweeps leftovers of an earlier aborted run at the START of each agent\'s work, right after the engine check, before anything is built', () => {
    assert.equal(platformText.split('ci-images.mjs sweep').length - 1, 2);
    for (const [text, engine, sweep, build] of [[armText, "engine arm64'", "sweep arm64'", "build arm64'"], [winText, "engine win'", "sweep win'", "base win'"]]) {
      assert.ok(text.indexOf(engine) < text.indexOf(sweep) && text.indexOf(sweep) < text.indexOf(build));
    }
  });
});
