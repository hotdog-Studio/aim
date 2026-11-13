// AIM — Jenkins pipeline. Same shape as another-project's Jenkinsfile: a scripted
// `node { try { stages } catch { } finally { notifyNtfy() } }`, catchError +
// `error` per test stage so every report publishes before the build stops,
// SonarQube analysis + quality gate, cleanup at the end.
//
// Shared controller: this job's globals are AIM_-prefixed (another-project uses RR_)
// so nothing leaks between apps. Recognised globals, all optional:
//   AIM_APP_IMAGE          docker image name for the build (default: aim)
//   AIM_SONAR_PROJECT_KEY  overrides sonar.projectKey from sonar-project.properties
//   AIM_REGISTRY           where green release builds are published (default 127.0.0.1:5000 —
//                          the tailnet registry runs on this controller; a host cannot hairpin
//                          into its own tailnet service VIP, so the push goes over loopback)
//   AIM_GIT_CREDENTIALS_ID fallback for the checkout credential when scm.userRemoteConfigs
//                          is not script-approved (the Version/Release stages push tags with it)
//   AIM_ALLOW_LOOP         '1' runs 'Run Loop Tests' (needs a Docker host that allows --privileged
//                          and a kernel with the exfat and ntfs3 drivers); anything else skips it, and a
//                          skip on a releasing branch (or a loop case that skipped itself, HFS+ without
//                          a driver) makes the build UNSTABLE, which also holds back the release (D26)
// Credentials: Secret text `ntfy-ci-token` (shared with the other jobs).
//
// VERSIONING + RELEASE (docs/versioning.md). scripts/ci-version.sh derives 1.<sprint>.<patch>:
// MAJOR is pinned to 1, MINOR is the sprint number from the root package.json version, PATCH is
// the newest reachable v1.<sprint>.* tag + 1 (one step per green release build; commit prefixes
// do not move the number). Tags are the source of truth for the patch — nothing is written back by
// CI. A green build of `main`, or of `sprint-<N>/<name>` when <N> is the root package.json minor,
// is a release (scripts/ci-release.mjs decides; any other branch skips with the reason): the
// Release stage pushes the git tag FIRST (a number is consumed only once its tag exists), then the
// image as <registry>/hotdogstudio/aim:<sha8> and :<version>. ONLY `main` also pushes :latest; a
// sprint branch never moves it. The card-reader box pulls a :<version> from the registry; that is
// the deploy.
//
// STAGES, in order: Checkout → Version → Install → Lint → Typecheck → Unit & Integration (+ report)
// → Real-Tool (+ report; rclone, restic, ascmhl, the transforms' tools, ffmpeg and the Immich CLI
// in a cached lane image, D25) → Loop (only with AIM_ALLOW_LOOP=1) → Build image → Component (+ report) → E2E, the smoke and
// then Cypress against the image (+ report) → SonarQube analysis → quality gate → Release (main
// and the current sprint's branch only) → Cleanup. Every stage's inputs are in the repo, so none
// is skipped for a missing file: the only conditions left are Checkout's recovery from an aborted
// E2E stage, the AIM_ALLOW_LOOP switch (UNSTABLE when it skips a releasing build) and Release's. Local mirrors and the nightly job (Jenkinsfile.nightly): docs/testing.md.

// Push the build outcome to ntfy (topic `ci`). Missing credential → a log line,
// never a failed build. Only failures/aborts and the first green after a
// failure notify, so a healthy pipeline stays silent.
def notifyNtfy() {
    def result   = currentBuild.currentResult ?: 'SUCCESS'
    def previous = currentBuild.previousBuild?.result
    def fixed    = (result == 'SUCCESS' && previous != null && previous != 'SUCCESS')
    if (result == 'SUCCESS' && !fixed) { return }
    def priority = (result == 'SUCCESS') ? '1' : (result == 'UNSTABLE' ? '3' : '4')
    def ver      = env.APP_VERSION ? " v${env.APP_VERSION}" : ''
    def title    = fixed ? "${env.JOB_NAME} #${env.BUILD_NUMBER}${ver} fixed" : "${env.JOB_NAME} #${env.BUILD_NUMBER}${ver} ${result}"
    try {
        withCredentials([string(credentialsId: 'ntfy-ci-token', variable: 'NTFY_TOKEN')]) {
            sh """curl -fsS -m 15 -H "Authorization: Bearer \$NTFY_TOKEN" -H "Title: ${title}" -H "Priority: ${priority}" \\
                  -H "Click: ${env.BUILD_URL}" -H "Tags: ${fixed ? 'white_check_mark' : 'x'}" \\
                  -d "${env.BUILD_URL}console" https://ntfy.example.com/ci >/dev/null || true"""
        }
    } catch (ignored) {
        echo 'ntfy: credential ntfy-ci-token not configured — build notification skipped'
    }
}

// Run a test command under catchError so its reports still publish, then let
// the matching Report stage stop the pipeline via `error`.
def runGated(String cmd) {
    catchError(buildResult: 'FAILURE', stageResult: 'FAILURE') {
        sh cmd
    }
}

// Does this branch release? scripts/ci-release.mjs --check decides: exit 0 for main and the current sprint's branch, 3 for any
// other, the same call the Release stage makes.
// Any other exit (2: no VERSION, a crash) is neither answer: it fails the stage.
def releasingBranch(String version) {
    def status = sh(returnStatus: true, script: "VERSION='${version}' node scripts/ci-release.mjs --check")
    if (status == 0) { return true }
    if (status == 3) { return false }
    error "scripts/ci-release.mjs --check failed (exit ${status})"
}

def stopIfFailed(String what) {
    if (currentBuild.result == 'FAILURE') {
        error "${what} failed — stopping pipeline"
    }
}

// one build at a time per branch: the Version/Release stages assume nobody else is minting the
// same number (plan-versioning.md)
properties([disableConcurrentBuilds()])

node {
  try {
    def app
    def scmVars   // what `checkout scm` reports (GIT_COMMIT) — labels + tags below

    env.APP_IMAGE = env.AIM_APP_IMAGE ?: 'aim'
    def registry  = env.AIM_REGISTRY ?: '127.0.0.1:5000'
    def target    = "${registry}/hotdogstudio/aim"
    env.CI = 'true'                      // vitest/cypress switch to junit + lcov reporters on CI (see vitest.config.ts)
    // The e2e stack's compose project, also its name on nginx_net (docker-compose.e2e.ci.yml), one
    // per executor (R188): unique among the builds that can run at once on this Docker host, so two
    // branches' E2E stages never share a stack or answer for each other, and a stack an aborted
    // build left behind goes at the next E2E stage on its executor (`down` before `up`).
    env.AIM_E2E_ALIAS = "aim-e2e-${env.EXECUTOR_NUMBER}"
    def e2eCompose = "docker compose -f docker-compose.e2e.yml -f docker-compose.e2e.ci.yml -p ${env.AIM_E2E_ALIAS}"

    stage('Checkout') {
        // The report stage removes ./e2e, so it is here only when a build was aborted inside
        // 'Run E2E Tests': its root-owned files would fail deleteDir() on every later build, so hand
        // them back first. Its stack is left to the next E2E stage on its executor (`down` before
        // `up`). The app image is still local; --pull never keeps Docker Hub out of it, and without
        // the image this carries on as before.
        if (fileExists('e2e')) {
            // This agent is a container: the bind source must be the HOST's path of the workspace
            // (scripts/ci-host-path.sh, from the previous checkout; $PWD if it is not there).
            sh 'E2E_HOST="$( [ -f scripts/ci-host-path.sh ] && bash scripts/ci-host-path.sh || echo "$PWD" )"; docker run --rm --pull never --entrypoint chown -v "$E2E_HOST/e2e:/e2e" "$APP_IMAGE" -R "$(id -u):$(id -g)" /e2e || true'
        }
        deleteDir()                      // clean workspace, as in another-project
        scmVars = checkout scm
    }

    def version = null
    def sonarVersion = null
    def gitCred = null   // the checkout credential, reused to fetch and push tags
    stage('Version') {
        // The checkout does not promise tags, so fetch v* with the job's own credential first.
        try { gitCred = scm.userRemoteConfigs[0].credentialsId } catch (ignored) { gitCred = env.AIM_GIT_CREDENTIALS_ID }
        if (gitCred) {
            withCredentials([sshUserPrivateKey(credentialsId: gitCred, keyFileVariable: 'TAG_KEY')]) {
                withEnv(['GIT_SSH_COMMAND=ssh -i "$TAG_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new']) {
                    sh 'git fetch --no-tags origin "+refs/tags/v*:refs/tags/v*"'
                }
            }
        } else {
            echo 'no checkout credential visible to the pipeline — relying on the tags the checkout brought; no tag will be pushed'
        }
        version = sh(returnStdout: true, script: 'bash scripts/ci-version.sh').trim()
        if (!(version ==~ /\d+\.\d+\.\d+/)) { error "scripts/ci-version.sh did not produce a version: '${version}'" }
        sonarVersion = version.tokenize('.')[0..1].join('.')
        env.APP_VERSION = version
        currentBuild.displayName = "#${env.BUILD_NUMBER} v${version}"
        sh 'echo "version: $(bash scripts/ci-version.sh) (counting from $(bash scripts/ci-version.sh --base))"'
    }

    stage('Install') {
        // pnpm via corepack, pinned by the `packageManager` field in package.json.
        // --frozen-lockfile: reproducible, matches the Dockerfile's deps stage.
        sh 'corepack enable && corepack prepare --activate'
        sh 'pnpm install --frozen-lockfile'
        sh 'pnpm --filter @aim/web exec cypress install'   // idempotent; fails loudly if the download is blocked
    }

    stage('Lint') {
        // `pnpm lint:report` = ESLint (started through node with a 4096 MB heap bound) -f json -o results/eslint/eslint-report.json
        // (ingested by SonarQube via sonar.eslint.reportPaths). Warnings pass
        // through to Sonar; errors stop the build before the slower stages.
        runGated('pnpm lint:report')
        archiveArtifacts artifacts: 'results/eslint/eslint-report.json', allowEmptyArchive: true
        stopIfFailed('Lint')
    }

    stage('Typecheck') {
        sh 'pnpm typecheck'
    }

    stage('Run Unit & Integration Tests') {
        // The scripts' node:test specs (start.mjs, the container's supervisor), as in preflight.
        runGated('pnpm test:scripts')
        // One Vitest workspace (core, worker, web). `pnpm test:ci` writes
        // results/vitest/test-results.xml (junit) and coverage/lcov.info (v8).
        runGated('pnpm test:ci')
    }

    stage('Report Unit & Integration Tests') {
        junit testResults: 'results/vitest/test-results.xml', skipPublishingChecks: true
        archiveArtifacts artifacts: 'coverage/lcov.info', allowEmptyArchive: true
        stopIfFailed('Unit/integration tests')
    }

    stage('Run Real-Tool Tests') {
        // The suites that run against real binaries (scripts/lane-suites.mjs: rclone, restic, ascmhl-debug, dnglab, ffmpeg, libheif,
        // Hugin, enfuse, enblend and the real immich CLI against a fake Immich server) skip themselves where a binary is missing, so the
        // unit stage above runs them skipped. This stage runs them in a cached lane image built from the repo's Dockerfile pins
        // (aim-lane-test:<hash of the lane Dockerfile + lockfile>; the first build downloads the tools, later builds find it) as the
        // unprivileged node user, and FAILS, never skips: scripts/assert-lane-tools.mjs asks every tool for its pinned version before a
        // suite starts, and scripts/junit-skips.mjs --lane fails the run when a suite skipped a case it should have run (R534, D25). The
        // tree goes in over stdin and the report comes back on its stdout (the container runs with --rm), so no bind mount needs a host path on this DooD agent and no stopped container waits for another build's prune.
        // The stage binds no loop device, so it takes no loop lock.
        timeout(time: 60, unit: 'MINUTES') {
            runGated('node scripts/preflight-lane.mjs')
        }
    }

    stage('Report Real-Tool Tests') {
        junit testResults: 'results/vitest-lane/test-results.xml', skipPublishingChecks: true, allowEmptyResults: true
        stopIfFailed('Real-tool tests')
    }

    stage('Run Loop Tests') {
        // The Linux loop-image suite (apps/worker/src/sources/block.loop.test.ts, R191): exFAT, FAT32
        // and NTFS images through the worker's real lsblk → blkid → mount -o ro path, as root in a
        // privileged throwaway container (scripts/preflight-loop.mjs, as `corepack pnpm
        // preflight:loop` locally). This agent is a DooD container, so sudo here would give neither
        // CAP_SYS_ADMIN nor /dev/loop-control. The owner turns it on with the global (R176).
        //
        // D26: a skipped loop stage on a releasing branch makes the build UNSTABLE (and the Release stage then pushes nothing): a host
        // that dropped the global, or a kernel that lost a driver, must not read as a green build. The same for a case the suite
        // skipped itself (HFS+ without mkfs.hfsplus or a driver, R771), read from its JUnit report.
        def loopSkipped = null    // why the loop suite did not cover everything, or null
        if (env.AIM_ALLOW_LOOP == '1') {
            // AIM_LOOP_SKIP is a developer machine's opt-out for a kernel without a driver, never CI's:
            // cleared here, and the script refuses it on CI anyway. The suite attaches loop devices, so it holds the loop host
            // lock (scripts/with-loop-lock.sh, R839: a flock on a file under JENKINS_HOME, shared with Jenkinsfile.nightly's loop lane).
            withEnv(['AIM_LOOP_SKIP=']) {
                runGated('sh scripts/with-loop-lock.sh node scripts/preflight-loop.mjs')
            }
            junit testResults: 'results/vitest-loop/test-results.xml', skipPublishingChecks: true, allowEmptyResults: true
            stopIfFailed('Loop tests')
            // The suite passed, so its report must be there: a missing one fails this step (exit 2) and so the stage.
            def skippedCases = sh(returnStdout: true, script: 'node scripts/junit-skips.mjs results/vitest-loop/test-results.xml').trim()
            if (skippedCases) {
                def lines = skippedCases.readLines()
                loopSkipped = "${lines.size()} case(s) skipped by the suite itself, such as ${lines[0]}"
            }
        } else {
            loopSkipped = 'AIM_ALLOW_LOOP is not 1 (the host needs to allow privileged containers)'
        }
        if (loopSkipped != null) {
            if (releasingBranch(version)) {
                unstable("loop tests skipped: ${loopSkipped}")
            } else {
                echo "loop tests skipped: ${loopSkipped} (this branch does not release, so the build stays as it is)"
            }
        }
    }

    stage('Build image') {
        // APP_VERSION reaches the worker (plain env), NEXT_PUBLIC_APP_VERSION the web bundle
        // (footer, /api/health) — both build args, see docs/versioning.md
        app = docker.build(env.APP_IMAGE, "--build-arg APP_VERSION=${version} --build-arg NEXT_PUBLIC_APP_VERSION=${version} --label org.opencontainers.image.revision=${scmVars?.GIT_COMMIT ?: 'unknown'} --label org.opencontainers.image.version=${version} --label org.opencontainers.image.source=https://github.com/hotdog-Studio/aim .")
    }

    stage('Run Component Tests') {
        // Cypress component tests mount the client components against the Next
        // dev server; no worker, no image. Single lane: this node is the shared
        // i5-6500 that cannot run concurrent instrumented Next dev servers.
        runGated('pnpm --filter @aim/web cypress:component')
    }

    stage('Report Component Tests') {
        junit testResults: 'results/cypress-component/*.xml', skipPublishingChecks: true, allowEmptyResults: true
        archiveArtifacts artifacts: 'apps/web/cypress/screenshots/**/*.png', allowEmptyArchive: true
        stopIfFailed('Component tests')
    }

    stage('Run E2E Tests') {
        // The built image, started with fake devices and the fixture cards
        // (docker-compose.e2e.yml): scripts/smoke.mjs imports a card over HTTP,
        // then, on a fresh stack, Cypress drives it through the browser.
        // Sequential, one stack at a time, same reasoning as another-project's E2E lanes.
        //
        // The agent is a container with the host's Docker socket (DooD): compose bind sources
        // must be HOST paths (AIM_E2E_ROOT from scripts/ci-host-path.sh), and a port published
        // on the host's loopback is out of the agent's reach, so docker-compose.e2e.ci.yml joins
        // the stack to the agent's `nginx_net` and the smoke and Cypress dial it by this executor's
        // alias there. Build #14 (2026-10-30) failed on exactly this: healthy stack, ECONNREFUSED.
        env.AIM_E2E_ROOT = sh(returnStdout: true, script: 'bash scripts/ci-host-path.sh').trim()
        echo "e2e bind sources under ${env.AIM_E2E_ROOT}, stack ${env.AIM_E2E_ALIAS}"
        def stackUrl = "http://${env.AIM_E2E_ALIAS}:8000"
        // The stack mounts test/fixtures/cards: made here rather than left to the Vitest
        // worker project's globalSetup (a no-op when they exist).
        sh 'node scripts/make-fixture-cards.mjs'
        sh "${e2eCompose} down -v --remove-orphans || true"
        // The stack's /drop (flow 9; read-write here for the After import lane case, read-only by default in
        // production), which the Cypress tasks write as this user: made
        // here, before `up`, since Docker would make a missing bind source owned by root (R290).
        sh 'mkdir -p e2e/drop'
        runGated("${e2eCompose} up -d --wait")
        withEnv(["SMOKE_URL=${stackUrl}", "SMOKE_IMAGE=${env.APP_IMAGE}"]) {
            runGated('node scripts/smoke.mjs')
        }
        // Before the reset below takes it away (archived by the Report stage).
        sh "${e2eCompose} logs --no-color > results/e2e-smoke-stack.log 2>&1 || true"
        // The smoke left its user in ./e2e/config (/setup then answers 409, so no spec could
        // log in to reset) and its card in ./e2e/fake: Cypress gets a fresh stack. Emptied
        // through the image after `down`, as the Report stage does: the files are root-owned.
        sh "${e2eCompose} down -v --remove-orphans || true"
        runGated('docker run --rm --pull never --entrypoint rm -v "$AIM_E2E_ROOT/e2e:/e2e" "$APP_IMAGE" -rf /e2e/config /e2e/fake')
        sh 'mkdir -p e2e/drop'
        runGated("${e2eCompose} up -d --wait")
        withEnv(["CYPRESS_BASE_URL=${stackUrl}"]) {
            runGated('pnpm --filter @aim/web cypress:e2e')
        }
    }

    stage('Report E2E Tests') {
        junit testResults: 'results/cypress-e2e/*.xml', skipPublishingChecks: true, allowEmptyResults: true
        archiveArtifacts artifacts: 'apps/web/cypress/screenshots/**/*.png', allowEmptyArchive: true
        sh "${e2eCompose} logs --no-color > results/e2e-stack.log 2>&1 || true"
        archiveArtifacts artifacts: 'results/e2e-*.log', allowEmptyArchive: true
        sh "${e2eCompose} down -v --remove-orphans || true"
        // The container ran as root, so what it wrote to ./e2e is root-owned and the next
        // checkout's deleteDir() could not remove it: hand it back to this user, after `down`
        // so nothing writes there any more, then remove it (the stack logs are archived above,
        // the exported tree's listing below), so an ./e2e at the next checkout means an aborted
        // build. The image is already here; nothing to pull. The bind source is the HOST path
        // (AIM_E2E_ROOT, set in 'Run E2E Tests').
        sh 'docker run --rm --pull never --entrypoint chown -v "${AIM_E2E_ROOT:-$PWD}/e2e:/e2e" "$APP_IMAGE" -R "$(id -u):$(id -g)" /e2e || true'
        sh 'ls -lR e2e/import > results/e2e-import.txt 2>&1 || true'
        archiveArtifacts artifacts: 'results/e2e-import.txt', allowEmptyArchive: true
        sh 'rm -rf e2e'
        stopIfFailed('E2E tests')
    }

    stage('SonarQube Analysis') {
        def scannerHome = tool 'SonarScanner'
        def keyArg = env.AIM_SONAR_PROJECT_KEY ? "-Dsonar.projectKey=${env.AIM_SONAR_PROJECT_KEY}" : ''
        withSonarQubeEnv() {
            // MAJOR.MINOR: overrides sonar.projectVersion in sonar-project.properties (that line is the fallback for a hand-run scan)
            sh "${scannerHome}/bin/sonar-scanner ${keyArg} -Dsonar.projectVersion=${sonarVersion}"
        }
    }

    stage('SonarQube Quality Gate') {
        // Needs the SonarQube webhook pointing at http://<jenkins-host>/sonarqube-webhook/
        // or this waits until the timeout and the build ends ABORTED.
        timeout(time: 2, unit: 'MINUTES') {
            def qg = waitForQualityGate()
            if (qg.status != 'OK') {
                error "Quality gate failed: ${qg.status}"
            }
        }
    }

    // No deploy stage: AIM needs real USB devices (/dev, privileged), so it is not
    // deployed from this controller. A green build of `main` or of the current sprint's
    // `sprint-<N>/<name>` branch IS the release: the git tag first, then the image into the
    // tailnet registry; the box with the card reader pulls
    // registry.example.com/hotdogstudio/aim:<version> (docs/deploy.md).
    stage('Release') {
        // Which branches release, and what they push, is scripts/ci-release.mjs's decision (tested under
        // test:scripts): --check exits 0 for main and the current sprint's sprint-<N>/<name>, 3 for any
        // other branch (its output says why). `version` was validated as digits in the Version stage.
        def verdict = 0
        if (currentBuild.result == null || currentBuild.result == 'SUCCESS') {
            verdict = sh(returnStatus: true, script: "VERSION='${version}' node scripts/ci-release.mjs --check")
        }
        if (currentBuild.result != null && currentBuild.result != 'SUCCESS') {
            echo "Skipping release — build result is ${currentBuild.result}"
        } else if (verdict == 3) {
            echo "no release for branch '${env.BRANCH_NAME}' (reason above)"
        } else if (verdict != 0) {
            error "scripts/ci-release.mjs --check failed (exit ${verdict})"
        } else if (!scmVars?.GIT_COMMIT) {
            error 'checkout scm reported no GIT_COMMIT — cannot release'
        } else if (!gitCred) {
            currentBuild.result = 'UNSTABLE'
            echo 'no checkout credential visible to the pipeline — no tag, no push (approve scm.userRemoteConfigs in Manage Jenkins > In-process Script Approval, or set AIM_GIT_CREDENTIALS_ID)'
        } else {
            withCredentials([sshUserPrivateKey(credentialsId: gitCred, keyFileVariable: 'TAG_KEY')]) {
                withEnv(['GIT_SSH_COMMAND=ssh -i "$TAG_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new',
                         "TARGET=${target}", "SHA=${scmVars.GIT_COMMIT.substring(0, 8)}", "VERSION=${version}"]) {
                    // the git tag FIRST, then the images: :<sha8> and :<version> for every release, :latest
                    // only for main; a tag already on HEAD is a rebuild, one on another commit exits 4
                    sh 'node scripts/ci-release.mjs'
                }
            }
        }
    }

    stage('Cleanup') {
        // the registry copies were pushed; drop the local names so they do not pile up
        sh 'docker image ls --format "{{.Repository}}:{{.Tag}}" | grep -E "/hotdogstudio/aim:" | xargs -r docker image rm >/dev/null 2>&1 || true'
        sh 'docker system prune -f || true'
        cleanWs(cleanWhenNotBuilt: false,
            deleteDirs: true,
            disableDeferredWipeout: true,
            notFailBuild: true,
            patterns: [[pattern: '.gitignore', type: 'INCLUDE'],
                       [pattern: '.propsfile', type: 'EXCLUDE']])
    }
  } catch (e) {
    currentBuild.result = currentBuild.result ?: 'FAILURE'
    throw e
  } finally {
    notifyNtfy()
  }
}
