// Pins the shape of the Jenkinsfile's three-images release (the arm64 and Windows images, built on the build agents): the stage order, what
// runs only for a releasing build, the timeouts, the engine check, cleanup by name, and that nothing about the controller's own amd64 build and
// push changed. Jenkins is not run here, so this reads the file's text; it also checks that every bracket, brace and quote of the Groovy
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

/** The text of one stage: from `stage('name')` to the next top-level stage in the node block. */
function stageText(name) {
  const start = at(`stage('${name}') {`);
  const next = code.indexOf('\n    stage(', start + 10);
  const tail = code.indexOf('\n  } catch', start);
  return code.slice(start, next > 0 ? next : tail);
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

describe('the platform images', () => {
  const order = ['SonarQube Quality Gate', 'Build platform images', 'Platform agents ready', 'Release', 'Push platform images', 'Cleanup'];

  it('are built after the quality gate and before the Release stage, pushed after it, then Cleanup (build before tag, tag before push)', () => {
    const positions = order.map((name) => at(`stage('${name}') {`));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  });

  it('are built only for a build that will release: green so far, with the checkout credential, on a releasing branch', () => {
    const build = stageText('Build platform images');
    assert.match(code, /def releasesNow\(scmVars, gitCred, String version\) \{\s+return \(currentBuild\.result == null \|\| currentBuild\.result == 'SUCCESS'\) && scmVars\?\.GIT_COMMIT && gitCred && releasingBranch\(version\)\s+\}/);
    assert.match(build, /\} else if \(releasesNow\(scmVars, gitCred, version\)\) \{[\s\S]*parallel agentBuilds[\s\S]*\} else \{/);
    assert.ok(code.includes("def releasingBranch(String version)"));
  });

  it('are pushed only when the Release stage pushed the tag (a flag set after ci-release.mjs returned, never for a skipped release)', () => {
    assert.match(stageText('Release'), /sh 'node scripts\/ci-release\.mjs'\n\s+released = true/);
    assert.match(stageText('Push platform images'), /if \(released && platformImages == 'on'\) \{/);
    assert.equal(code.split('released = true').length - 1, 1);
  });

  it('use the two agents by label, each inside a timeout that covers the wait for the agent', () => {
    assert.match(code, /def onAgent\(String label, int minutes, Closure body\) \{[\s\S]*timeout\(time: minutes, unit: 'MINUTES'\) \{\s+node\(label\) \{/);
    const labels = [...code.matchAll(/onAgent\('([\w-]+)', (\d+)\)/g)].map((m) => [m[1], Number(m[2])]);
    assert.ok(labels.length >= 4, 'build and push on both');
    for (const [label, minutes] of labels) {
      assert.ok(['linux-arm64', 'windows-x64'].includes(label) || label === undefined, label);
      assert.ok(minutes >= 10 && minutes <= 150, `${label}: ${minutes} minutes is a bound, not "for ever"`);
    }
    assert.match(code, /echo "agent '\$\{label\}'/, 'the failure line names the agent');
    const build = stageText('Build platform images');
    assert.match(build, /onAgent\('linux-arm64', \d+\)/);
    assert.match(build, /onAgent\('windows-x64', \d+\)/);
    assert.match(build, /agentBuilds\.failFast = true/);
  });

  it('gives the Windows push 90 minutes (its first push uploads the base image\'s layers too) and the arm64 push 30', () => {
    const push = stageText('Push platform images');
    assert.match(push, /onAgent\('linux-arm64', 30\)/);
    assert.match(push, /onAgent\('windows-x64', 90\)/);
  });

  it('each agent checks out its own tree, at the controller\'s commit', () => {
    const build = stageText('Build platform images');
    assert.equal(build.split('def got = checkout scm').length - 1, 2);
    assert.equal(build.split('if (got.GIT_COMMIT != commit)').length - 1, 2);
  });

  it('start with the Docker engine check, then build, then the start check (arm64 and Windows in that order)', () => {
    const build = stageText('Build platform images');
    const arm = build.slice(build.indexOf("onAgent('linux-arm64'"), build.indexOf("onAgent('windows-x64'"));
    const win = build.slice(build.indexOf("onAgent('windows-x64'"));
    const inOrder = (text, steps) => {
      let from = -1;
      for (const step of steps) {
        const i = text.indexOf(step, from + 1);
        assert.ok(i > from, `${step} comes after the one before it`);
        from = i;
      }
    };
    inOrder(arm, ["'node scripts/ci-images.mjs engine arm64'", "'node scripts/ci-images.mjs sweep arm64'", "'node scripts/ci-images.mjs build arm64'", "'node scripts/ci-images.mjs check arm64'"]);
    inOrder(win, [
      "bat 'node scripts/ci-images.mjs engine win'",
      "bat 'node scripts/ci-images.mjs sweep win'",
      "bat 'corepack pnpm install --frozen-lockfile'",
      "bat 'corepack pnpm tools:fetch --skip=ascmhl'",
      "bat 'node scripts/ci-images.mjs base win'",
      "bat 'node scripts/ci-images.mjs stamp'",
      "bat 'corepack pnpm build:app'",
      "bat 'node scripts/ci-images.mjs build win'",
      "bat 'node scripts/ci-images.mjs check win'",
    ]);
  });

  it('push from the stashed script on each agent and remove what the build made, by name', () => {
    const push = stageText('Push platform images');
    assert.match(push, /sh 'node scripts\/ci-images\.mjs push arm64'/);
    assert.match(push, /bat 'node scripts\/ci-images\.mjs push win'/);
    assert.equal(push.split("unstash 'aim-ci-images'").length - 1, 2);
    assert.match(stageText('Build platform images'), /stash name: 'aim-ci-images', includes: 'scripts\/ci-images\.mjs,scripts\/ci-release\.mjs'/);
    assert.match(push, /ci-images\.mjs clean arm64/);
    assert.match(push, /ci-images\.mjs clean win/);
  });

  it('are cleaned in the pipeline\'s finally, whatever the result, and a clean never fails the build', () => {
    assert.match(code, /\} finally \{\s+cleanPlatformImages\(platformsBuilt, imageEnv\)\s+notifyNtfy\(\)/);
    const clean = code.slice(at('def cleanPlatformImages'), at('properties([disableConcurrentBuilds()])'));
    assert.match(clean, /try \{[\s\S]*onAgent\(labels\[key\], 10\)[\s\S]*\} catch \(e\) \{\s+echo/);
    assert.match(clean, /clean \$\{key\}/);
  });

  it('never switch an engine or context, never prune on an agent, never run a test lane or Sonar there', () => {
    const agentCode = ['Windows base', 'Build platform images', 'Push platform images'].map(stageText).join('\n') + code.slice(at('def cleanPlatformImages'), at('properties([disableConcurrentBuilds()])'));
    assert.ok(!/docker context|DockerCli|--context|prune/.test(agentCode));
    assert.ok(!/vitest|cypress|sonar|test:ci|test:scripts|preflight|lint|typecheck/i.test(agentCode), 'no test lane on an agent');
  });

  it('push names, per platform, exactly the tags scripts/ci-images.mjs makes (the same suffixes the docs promise)', () => {
    assert.deepEqual(Object.keys(PLATFORMS).sort(), ['arm64', 'win']);
    assert.deepEqual(imageTags({ branch: 'main', version: '1.18.1', platform: 'arm64' }), ['1.18.1-arm64', 'latest-arm64']);
    assert.deepEqual(imageTags({ branch: 'main', version: '1.18.1', platform: 'win' }), ['1.18.1-win', 'latest-win']);
    assert.ok(!code.includes(':latest'), 'the Jenkinsfile names no tag; scripts/ci-release.mjs and scripts/ci-images.mjs do');
  });

  it('the agent registry is its own global with the tailnet default, apart from the controller\'s loopback AIM_REGISTRY', () => {
    assert.match(code, /AIM_AGENT_REGISTRY \?: 'registry\.example\.com'/);
    assert.match(code, /def registry\s+= env\.AIM_REGISTRY \?: '127\.0\.0\.1:5000'/);
  });
});

describe('the Windows base stage (R1160: the base is prepared at the start of a releasing build)', () => {
  it('comes after Version and before Install, so before the lint, the tests, the images and the quality gate', () => {
    const positions = ['Version', 'Windows base', 'Install', 'Lint', 'SonarQube Quality Gate', 'Build platform images'].map((name) => at(`stage('${name}') {`));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  });

  it('is skipped exactly when the platform images are: images off, or a build that will not release (the same two tests, in the same order, then the agent)', () => {
    const base = stageText('Windows base');
    assert.match(base, /if \(platformImages == 'off'\) \{\s+echo 'AIM_PLATFORM_IMAGES=off: no Windows base is prepared \(linux\/amd64 only\)'\s+\} else if \(releasesNow\(scmVars, gitCred, version\)\) \{/);
    assert.ok(base.indexOf('releasesNow(') < base.indexOf("onAgentSoon('windows-x64'"), 'the agent is only asked for after both tests');
    assert.match(base, /\} else \{\s+echo 'no Windows base to prepare: this build does not release/);
  });

  it('runs on the Windows agent through onAgentSoon (10 minutes to get the node, 420 for the whole stage), checks out the built commit, and cleans its workspace in a finally', () => {
    const base = stageText('Windows base');
    assert.match(base, /onAgentSoon\('windows-x64', 10, 420\) \{/);
    assert.ok(!/onAgent\('windows-x64'/.test(base), 'not the plain onAgent, whose wait for the node counts against the long bound');
    assert.match(base, /deleteDir\(\)\s+def got = checkout scm\s+if \(got\.GIT_COMMIT != commit\)/);
    assert.match(base, /\} finally \{\s+deleteDir\(\)/);
    assert.ok(base.includes('imageEnv = platformImageEnv(scmVars, version)'));
    assert.ok(stageText('Build platform images').includes('imageEnv = platformImageEnv(scmVars, version)'), 'one definition of the agents\' environment');
  });

  it('does the least that is safe: the engine check, the sweep, the install (tools:fetch\'s timeout path loads a module that needs node_modules), tools:fetch, base win, and reads the choice; no stamp, no build', () => {
    const base = stageText('Windows base');
    const steps = ["bat 'node scripts/ci-images.mjs engine win'", "bat 'node scripts/ci-images.mjs sweep win'", "bat 'corepack pnpm install --frozen-lockfile'", "bat 'corepack pnpm tools:fetch --skip=ascmhl'", "bat 'node scripts/ci-images.mjs base win'", "bat(returnStdout: true, script: '@node scripts/ci-images.mjs chosen').trim()"];
    let from = -1;
    for (const step of steps) {
      const i = base.indexOf(step, from + 1);
      assert.ok(i > from, `${step} comes after the one before it`);
      from = i;
    }
    assert.ok(!/ci-images\.mjs (stamp|build|check|push|clean)|build:app/.test(base));
    assert.equal(base.split("bat '").length - 1, 5);
  });

  it('hands the base it prepared to the Windows image stage as WIN_BASE, so a candidate it rejected and removed is not pulled a second time', () => {
    assert.match(code, /def windowsBase = ''/);
    assert.match(stageText('Windows base'), /windowsBase = bat\(returnStdout: true, script: '@node scripts\/ci-images\.mjs chosen'\)\.trim\(\)/);
    assert.match(stageText('Build platform images'), /withEnv\(imageEnv \+ \["WIN_BASE=\$\{windowsBase\}"\]\) \{\s+bat 'node scripts\/ci-images\.mjs engine win'/);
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
    assert.match(ready, /if \(platformImages == 'on' && platformImagesDone\.size\(\) == 2\) \{/);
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
  it('has ONE copy of "will this build release" (releasesNow); the Build stage calls it, and a second copy of its conditions fails this test', () => {
    assert.equal(code.split('scmVars?.GIT_COMMIT && gitCred').length - 1, 1, 'the conditions are written once');
    assert.equal(code.split('def releasesNow(').length - 1, 1);
    assert.equal(code.split('releasesNow(scmVars, gitCred, version)').length - 1, 2, 'called twice: by the Windows base stage and by the Build platform images stage');
    assert.ok(stageText('Build platform images').includes('releasesNow(scmVars, gitCred, version)'));
    assert.ok(stageText('Windows base').includes('releasesNow(scmVars, gitCred, version)'));
    assert.ok(!/def willRelease/.test(code));
  });

  it('the Release stage runs the gate before the tag: it reads the switch and the platforms whose check passed, which each agent block records', () => {
    const release = stageText('Release');
    const gate = release.indexOf("sh 'node scripts/ci-images.mjs gate'");
    assert.ok(gate > 0, 'the gate is in the Release stage');
    assert.ok(gate < release.indexOf("sh 'node scripts/ci-release.mjs'\n"), 'and runs before the tag is made');
    assert.match(release, /withEnv\(\["PLATFORM_IMAGES=\$\{platformImages\}", "PLATFORM_IMAGES_DONE=\$\{platformImagesDone\.join\(','\)\}"\]\) \{\s+sh 'node scripts\/ci-images\.mjs gate'/);
    const build = stageText('Build platform images');
    assert.match(build, /sh 'node scripts\/ci-images\.mjs check arm64'\n\s+platformImagesDone << 'arm64'/, 'recorded only after the check passed');
    assert.match(build, /bat 'node scripts\/ci-images\.mjs check win'\n\s+platformImagesDone << 'win'/);
    assert.equal(code.split('platformImagesDone <<').length - 1, 2);
    assert.ok(!code.includes('platformImagesBuilt'), 'one record of what was built: the per-platform list');
  });

  it('AIM_PLATFORM_IMAGES: read first (the Version stage, by scripts/ci-images.mjs mode), off says so in the log and the build description, and skips every platform stage', () => {
    const version = stageText('Version');
    assert.ok(version.indexOf("platformImages = sh(returnStdout: true, script: 'node scripts/ci-images.mjs mode').trim()") >= 0);
    assert.ok(version.indexOf('ci-images.mjs mode') < version.indexOf('gitCred'), 'before anything else of the stage');
    assert.match(version, /if \(platformImages == 'off'\) \{\s+currentBuild\.description = 'linux\/amd64 only \(AIM_PLATFORM_IMAGES=off\)'\s+echo 'AIM_PLATFORM_IMAGES=off: THIS BUILD HAS NO ARM64 AND NO WINDOWS IMAGE/);
    const build = stageText('Build platform images');
    assert.ok(build.indexOf("if (platformImages == 'off') {") < build.indexOf('releasesNow('), 'off is decided before the release guard');
    assert.match(build, /if \(platformImages == 'off'\) \{\s+echo 'AIM_PLATFORM_IMAGES=off: the platform images are skipped \(linux\/amd64 only\)'/);
    assert.match(code, /def platformImages = 'on'/, 'the default is on: both images are required');
    assert.match(raw, /AIM_PLATFORM_IMAGES {4}unset or 'on'/);
  });

  it('a failed or aborted platform stage is cleaned at once from the controller (container by name first), not only at the pipeline end', () => {
    const build = stageText('Build platform images');
    assert.match(build, /\} catch \(e\) \{[\s\S]*?cleanPlatformImages\(platformsBuilt, imageEnv\)\s+throw e/);
    const clean = code.slice(code.indexOf('def cleanPlatformImages'), code.indexOf('def releasesNow'));
    assert.match(clean, /built\.remove\(key\)/, 'a cleaned platform leaves the list, so the pipeline finally does not clean it twice');
  });

  it('sweeps leftovers of an earlier aborted run at the START of each agent stage, right after the engine check', () => {
    const build = stageText('Build platform images');
    assert.equal(build.split('ci-images.mjs sweep').length - 1, 2);
    for (const [engine, sweep] of [["engine arm64'", "sweep arm64'"], ["engine win'", "sweep win'"]]) {
      assert.ok(build.indexOf(engine) < build.indexOf(sweep) && build.indexOf(sweep) < build.indexOf(engine.replace('engine', 'build')));
    }
  });
});
