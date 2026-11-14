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
  const order = ['SonarQube Quality Gate', 'Build platform images', 'Release', 'Push platform images', 'Cleanup'];

  it('are built after the quality gate and before the Release stage, pushed after it, then Cleanup (build before tag, tag before push)', () => {
    const positions = order.map((name) => at(`stage('${name}') {`));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  });

  it('are built only for a build that will release: green so far, with the checkout credential, on a releasing branch', () => {
    const build = stageText('Build platform images');
    assert.match(build, /def willRelease = \(currentBuild\.result == null \|\| currentBuild\.result == 'SUCCESS'\) && scmVars\?\.GIT_COMMIT && gitCred && releasingBranch\(version\)/);
    assert.match(build, /if \(willRelease\) \{[\s\S]*parallel agentBuilds[\s\S]*\} else \{/);
    assert.ok(code.includes("def releasingBranch(String version)"));
  });

  it('are pushed only when the Release stage pushed the tag (a flag set after ci-release.mjs returned, never for a skipped release)', () => {
    assert.match(stageText('Release'), /sh 'node scripts\/ci-release\.mjs'\n\s+released = true/);
    assert.match(stageText('Push platform images'), /if \(released\) \{/);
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
    inOrder(arm, ["'node scripts/ci-images.mjs engine arm64'", "'node scripts/ci-images.mjs build arm64'", "'node scripts/ci-images.mjs check arm64'"]);
    inOrder(win, [
      "bat 'node scripts/ci-images.mjs engine win'",
      "bat 'corepack pnpm install --frozen-lockfile'",
      "bat 'corepack pnpm tools:fetch --skip=ascmhl'",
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
    const agentCode = ['Build platform images', 'Push platform images'].map(stageText).join('\n') + code.slice(at('def cleanPlatformImages'), at('properties([disableConcurrentBuilds()])'));
    assert.ok(!/docker context|DockerCli|--context|prune/.test(agentCode));
    assert.ok(!/vitest|cypress|sonar|test:ci|test:scripts|preflight|lint|typecheck/i.test(agentCode), 'no test lane on an agent');
  });

  it('push names, per platform, exactly the tags scripts/ci-images.mjs makes (the same suffixes the docs promise)', () => {
    assert.deepEqual(Object.keys(PLATFORMS).sort(), ['arm64', 'win']);
    assert.deepEqual(imageTags({ branch: 'main', version: '1.18.1', sha: 'abcdef12', platform: 'arm64' }), ['abcdef12-arm64', '1.18.1-arm64', 'latest-arm64']);
    assert.deepEqual(imageTags({ branch: 'main', version: '1.18.1', sha: 'abcdef12', platform: 'win' }), ['abcdef12-win', '1.18.1-win', 'latest-win']);
    assert.ok(!code.includes(':latest'), 'the Jenkinsfile names no tag; scripts/ci-release.mjs and scripts/ci-images.mjs do');
  });

  it('the agent registry is its own global with the tailnet default, apart from the controller\'s loopback AIM_REGISTRY', () => {
    assert.match(code, /AIM_AGENT_REGISTRY \?: 'registry\.example\.com'/);
    assert.match(code, /def registry\s+= env\.AIM_REGISTRY \?: '127\.0\.0\.1:5000'/);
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
