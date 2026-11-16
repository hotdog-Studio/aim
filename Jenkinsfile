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
//   AIM_PLATFORM_IMAGES    unset or 'on': a release also needs the arm64 and Windows images (the default); 'off': this build is linux/amd64
//                          only, the platform stages are skipped with one loud line and the build description says so; any other value fails the
//                          build at the start. A kill switch for an agent that is down for days, not a setting to leave on.
//   AIM_AGENT_REGISTRY     where the build agents push the arm64 and Windows images (default registry.example.com,
//                          the tailnet name; they cannot reach the controller's loopback registry)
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
// THREE IMAGES PER RELEASE. Besides that linux/amd64 image (built here, nothing about it changes), the two build agents make the same
// commit's linux/arm64 image (agent `linux-arm64`, the repo's Dockerfile) and its windows/amd64 image (agent `windows-x64`,
// Dockerfile.windows over the output of `pnpm build:app`). They are built and started once BEFORE the Release stage, so a platform that
// cannot build fails the build and consumes no version, and PUSHED after it, as :<version>-arm64 and :<version>-win (main also
// :latest-arm64 and :latest-win; no :<sha8> tag of theirs is pushed). An agent never pushes a bare tag. The platform stages run only for a build that
// will release (main and the current sprint's branch), run no test lane, and each lives inside one timeout. scripts/ci-images.mjs holds
// their logic (tests: scripts/ci-images.test.mjs; scripts/jenkinsfile.test.mjs pins this file's shape).
//
// STAGES, in order: Checkout → Version → Windows base (a releasing build with the platform images on: the windows-x64 agent pulls and judges the
// Windows image's base first, so a base that cannot be had fails the build there, not after the quality gate) → Install → Lint → Typecheck → Unit & Integration (+ report)
// → Real-Tool (+ report; rclone, restic, ascmhl, the transforms' tools, ffmpeg and the Immich CLI
// in a cached lane image, D25) → Loop (only with AIM_ALLOW_LOOP=1) → Build image → Component (+ report) → E2E, the smoke and
// then Cypress against the image (+ report) → SonarQube analysis → quality gate → Build platform images
// (releasing builds only: arm64 and Windows, in parallel on the agents) → Platform agents ready (a last look at both agents right before the tag) → Release (main and the current
// sprint's branch only) → Push platform images (a failed push says in the console and the build description that the release is incomplete, and how to repair it) → Cleanup. Every stage's inputs are in the repo, so none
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

// A stage on a build agent: the node is waited for AND used inside one timeout of `minutes`, so a stage that fails or hangs on an agent cannot hold a
// release for ever. It does NOT fail an offline agent quickly: Jenkins queues the `node(label)` request ("Still waiting to schedule task ... is offline") until the agent
// is back, and that wait counts against the same `minutes`; an offline agent holds the build for up to `minutes`. What it caught is thrown again (an abort stays an abort).
// The line it echoes says which of the two it was: a stage that ran and failed (or ran out of the bound), or a request for the node that was stopped before the node came
// (onAgentSoon's watcher gave up, the bound ran out while it queued, or the build was aborted): there the stage never started, and the line must not claim it ran.
def onAgent(String label, int minutes, Closure body) {
    def acquired = false
    try {
        timeout(time: minutes, unit: 'MINUTES') {
            node(label) {
                acquired = true
                body()
            }
        }
    } catch (e) {
        if (acquired) {
            echo "agent '${label}': the stage failed or did not finish within ${minutes} minutes: ${e}"
        } else {
            echo "agent '${label}': the stage was stopped before it got a node (the wait for it counts against the ${minutes} minutes): ${e}"
        }
        throw e
    }
}

// onAgent plus a SHORT bound on getting the node, separate from the bound on the work: the build fails with a line that says the agent did not answer when the stage has not started
// on it within `answerMinutes` (the agent is offline, or busy with another build, whose stage may itself run for hours: Jenkins shows which under Manage nodes). Core steps only
// (parallel, waitUntil): a plugin step such as nodesByLabel could not be shown to be installed (the agents' README lists no plugins), and it could only say "offline", not
// "busy". The watcher branch ends as soon as the work branch has the node; failFast aborts the queued request when the watcher gives up. The watcher polls against a DEADLINE
// it computes itself (no `timeout` around the wait, whose expiry and whose abort end the wait with the same exception): only a real expiry says "did not answer", and a build the
// user aborts while the stage is queued stays an abort. `quiet` keeps waitUntil from printing a line at every poll (a Jenkins without that parameter prints a warning and polls as before).
def onAgentSoon(String label, int answerMinutes, int minutes, Closure body) {
    def started = false
    def branches = [
        work: {
            onAgent(label, minutes) {
                started = true
                body()
            }
        },
        answer: {
            def deadline = System.currentTimeMillis() + answerMinutes * 60 * 1000L
            waitUntil(quiet: true) { started || System.currentTimeMillis() > deadline }
            if (!started) {
                error "agent '${label}' did not answer: the stage was not started on it within ${answerMinutes} minutes (it is offline, or busy with another build)"
            }
        },
    ]
    branches.failFast = true
    parallel branches
}

// What scripts/ci-images.mjs reads, and the settings of a non-interactive pnpm on an agent: no download prompt, no Cypress binary.
def agentEnv(String version, String sha, String commit, String target) {
    return ["BRANCH_NAME=${env.BRANCH_NAME}", "VERSION=${version}", "SHA=${sha}", "COMMIT=${commit}", "TARGET=${target}",
            'COREPACK_ENABLE_DOWNLOAD_PROMPT=0', 'CI=true', 'CYPRESS_INSTALL_BINARY=0']
}

// What scripts/ci-images.mjs reads for a release's platform images, from the checkout's commit and the version. One definition: the `Windows base` stage and
// the `Build platform images` stage both use it.
def platformImageEnv(scmVars, String version) {
    def commit = scmVars.GIT_COMMIT
    def agentTarget = "${env.AIM_AGENT_REGISTRY ?: 'registry.example.com'}/hotdogstudio/aim"
    return agentEnv(version, commit.substring(0, 8), commit, agentTarget)
}

// Removes what a build made on the agents (scripts/ci-images.mjs clean: first its check container by name with its volumes, then its images, each
// by exact name, never a prune), for the platforms still listed as built, and takes each off the list once done. Runs when the platform build stage
// fails or is aborted and again in the pipeline's finally, so what a killed agent step left behind goes at once; it never fails the build.
def cleanPlatformImages(List built, List imageEnv) {
    def labels = [arm64: 'linux-arm64', win: 'windows-x64']
    for (def key : built.toList()) {
        try {
            onAgent(labels[key], 10) {
                deleteDir()
                unstash 'aim-ci-images'
                withEnv(imageEnv) {
                    if (isUnix()) {
                        sh "node scripts/ci-images.mjs clean ${key}"
                    } else {
                        bat "node scripts/ci-images.mjs clean ${key}"
                    }
                }
            }
            built.remove(key)
        } catch (e) {
            echo "could not remove the ${key} containers and images on ${labels[key]}: ${e}"
        }
    }
}

// Will this build release? Green so far, a checkout commit, a checkout credential and a releasing branch (scripts/ci-release.mjs --check). The ONE
// definition: the platform images are built only when it holds, and the Release stage refuses to tag a release whose platform images were not built.
def releasesNow(scmVars, gitCred, String version) {
    return (currentBuild.result == null || currentBuild.result == 'SUCCESS') && scmVars?.GIT_COMMIT && gitCred && releasingBranch(version)
}

// one build at a time per branch: the Version/Release stages assume nobody else is minting the
// same number (plan-versioning.md)
properties([disableConcurrentBuilds()])

node {
  // Outside the try so the finally can see them: the platforms (arm64, win) whose images were started on an agent and not yet removed, the
  // environment the agents' scripts read, and whether the Release stage pushed the tag and the amd64 images.
  def platformsBuilt = []
  def imageEnv = []
  def released = false
  def platformsPushed = []           // the platforms (arm64, win) whose image the Push stage pushed: what the failure line of an incomplete release names
  def platformImages = 'on'          // AIM_PLATFORM_IMAGES: on (required) or off (linux/amd64 only)
  def platformImagesDone = []        // the platforms (arm64, win) whose image was built and passed its start check: the Release stage's gate reads it
  def windowsBase = ''               // the base image the `Windows base` stage prepared on the windows-x64 agent; the Windows image stage checks only that one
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
        // The kill switch first, so a wrong value fails the build before anything is built (scripts/ci-images.mjs mode exits 1 for it).
        platformImages = sh(returnStdout: true, script: 'node scripts/ci-images.mjs mode').trim()
        if (platformImages == 'off') {
            currentBuild.description = 'linux/amd64 only (AIM_PLATFORM_IMAGES=off)'
            echo 'AIM_PLATFORM_IMAGES=off: THIS BUILD HAS NO ARM64 AND NO WINDOWS IMAGE. The release, if any, is linux/amd64 only.'
        }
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

    stage('Windows base') {
        // R1160. The Windows image's base is prepared FIRST, before anything else is built or tested: a release needs the windows/amd64 image, and its base
        // (6.7 GB compressed) is pulled and judged by `node scripts/ci-images.mjs base win` (scripts/ci-images-base.mjs). Build 6 learnt that last, 95 minutes into a
        // 130-minute build, after the whole quality gate; here a base that cannot be had fails the build before the quality gate runs. An agent that does not start the
        // stage within 10 minutes (offline, or busy with another build) fails the build there with "agent 'windows-x64' did not answer" (onAgentSoon: a short bound on getting
        // the node, apart from the bound on the work). The stage runs the checkout, the engine check, the sweep, `pnpm install` (tools:fetch's timeout path loads
        // apps/worker/src/sys.ts, which needs node_modules), `tools:fetch` (the base is chosen by what the fetched programs import) and `base win`. It is skipped exactly
        // when the platform images are (images off, or a build that will not release: the same two tests as the `Build platform images` stage below). Sequential, not
        // parallel with the gate: no second load on the shared hardware while the e2e suites run. What it costs a build: with no pull needed (the base is on the agent) still
        // the install, the fetch, the listing and the rest of the stage's steps, a few tens of minutes, and the Windows image stage below repeats the checkout, the install and
        // the fetch after this stage's clean-up (a fresh tree, the tools pinned and hash-checked again: keeping vendor/ across stages would let a tool that is already there
        // skip that check); a pull adds up to 150 minutes, on the first build after a base change. Its own bound is 420 minutes: one candidate pulled, every step at its
        // bound, is 233 minutes and both candidates (the second pulled after the first was listed and rejected) 397 minutes, so 420 minutes hold both with 23 to spare and the stage's timeout is
        // never what ends a pull (the pull's own 150-minute bound is, and its failure text says so). The sums are computed in scripts/ci-images-base.mjs (worstCaseMinutes) and a
        // test holds this file to them. The base stays on the agent when the stage ends; the Windows image stage below runs `base win` again for the candidate this stage chose
        // (WIN_BASE), which is on the agent by then, so that is its listing and the disk check. Never switches an engine or context, never prunes.
        if (platformImages == 'off') {
            echo 'AIM_PLATFORM_IMAGES=off: no Windows base is prepared (linux/amd64 only)'
        } else if (releasesNow(scmVars, gitCred, version)) {
            def commit = scmVars.GIT_COMMIT
            imageEnv = platformImageEnv(scmVars, version)
            onAgentSoon('windows-x64', 10, 420) {
                stage('Windows base: windows-x64') {
                    try {
                        deleteDir()
                        def got = checkout scm
                        if (got.GIT_COMMIT != commit) {
                            error "windows-x64 checked out ${got.GIT_COMMIT}, not the built commit ${commit}"
                        }
                        withEnv(imageEnv) {
                            bat 'node scripts/ci-images.mjs engine win'
                            bat 'node scripts/ci-images.mjs sweep win'
                            bat 'corepack pnpm install --frozen-lockfile'
                            bat 'corepack pnpm tools:fetch --skip=ascmhl'
                            bat 'node scripts/ci-images.mjs base win'
                            windowsBase = bat(returnStdout: true, script: '@node scripts/ci-images.mjs chosen').trim()
                            echo "the Windows base for this build: ${windowsBase}"
                        }
                    } finally {
                        deleteDir()   // vendor/ and dist/ are hundreds of MB; the base is in the engine, not here
                    }
                }
            }
        } else {
            echo 'no Windows base to prepare: this build does not release (the Release stage says why)'
        }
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

    stage('Build platform images') {
        // The arm64 and Windows images of a release, built and started once on their agents BEFORE the Release stage, so a platform that cannot
        // build fails the build here and no version is consumed. Only a build that will release gets here (releasesNow: green so far, a checkout
        // commit and credential, a releasing branch), unless AIM_PLATFORM_IMAGES=off. No test lane runs on an agent. In parallel, one executor
        // each; if one fails the other is stopped, and what a killed agent step left (a check container, the images) is removed at once, by name.
        // A check container left by an earlier aborted build is swept at the start of each agent stage. The images stay on their agents until the Push stage.
        if (platformImages == 'off') {
            echo 'AIM_PLATFORM_IMAGES=off: the platform images are skipped (linux/amd64 only)'
        } else if (releasesNow(scmVars, gitCred, version)) {
            def commit = scmVars.GIT_COMMIT
            imageEnv = platformImageEnv(scmVars, version)
            // the push and clean steps run in a fresh workspace with just the script (and the decision it imports)
            stash name: 'aim-ci-images', includes: 'scripts/ci-images.mjs,scripts/ci-release.mjs'
            def agentBuilds = [
                'linux-arm64': {
                    onAgent('linux-arm64', 120) {
                        stage('Image: linux-arm64') {
                            platformsBuilt << 'arm64'
                            deleteDir()
                            def got = checkout scm
                            if (got.GIT_COMMIT != commit) {
                                error "linux-arm64 checked out ${got.GIT_COMMIT}, not the built commit ${commit}"
                            }
                            withEnv(imageEnv) {
                                // the Dockerfile builds everything inside the image, with the amd64 build's arguments and no memory cap (do not start a release during a print)
                                sh 'node scripts/ci-images.mjs engine arm64'
                                sh 'node scripts/ci-images.mjs sweep arm64'
                                sh 'node scripts/ci-images.mjs build arm64'
                                sh 'node scripts/ci-images.mjs check arm64'
                                platformImagesDone << 'arm64'
                            }
                        }
                    }
                },
                'windows-x64': {
                    onAgent('windows-x64', 150) {
                        stage('Image: windows-x64') {
                            platformsBuilt << 'win'
                            try {
                                deleteDir()
                                def got = checkout scm
                                if (got.GIT_COMMIT != commit) {
                                    error "windows-x64 checked out ${got.GIT_COMMIT}, not the built commit ${commit}"
                                }
                                // WIN_BASE: the base the `Windows base` stage prepared at the start of the build (on the agent by now), so a candidate it rejected and removed is not pulled again
                                withEnv(imageEnv + ["WIN_BASE=${windowsBase}"]) {
                                    // plain docker is the Windows engine here; the first step fails the stage if it is not (never switched in a build)
                                    bat 'node scripts/ci-images.mjs engine win'
                                    bat 'node scripts/ci-images.mjs sweep win'
                                    bat 'corepack pnpm install --frozen-lockfile'
                                    // every program the build folder ships (ascmhl is the tests' only); Hugin's MSI is unpacked by msiexec /a
                                    bat 'corepack pnpm tools:fetch --skip=ascmhl'
                                    // the base image: the one the `Windows base` stage prepared (WIN_BASE) is on the agent, so this is its listing (one short container) and the disk check only; it still decides the base the build below uses
                                    bat 'node scripts/ci-images.mjs base win'
                                    // the exact build version into the root package.json (this checkout is thrown away): the web bundle and VERSION carry it
                                    bat 'node scripts/ci-images.mjs stamp'
                                    bat 'corepack pnpm build:app'
                                    bat 'node scripts/ci-images.mjs build win'
                                    bat 'node scripts/ci-images.mjs check win'
                                    platformImagesDone << 'win'
                                }
                            } finally {
                                deleteDir()   // vendor/ and dist/ are hundreds of MB, and the image is in the engine, not here
                            }
                        }
                    }
                },
            ]
            agentBuilds.failFast = true
            try {
                parallel agentBuilds
            } catch (e) {
                // an aborted or failed agent step never ran its own cleanup: remove its check container and images now, from here
                echo "platform images failed: ${e}"
                cleanPlatformImages(platformsBuilt, imageEnv)
                throw e
            }
        } else {
            echo 'no platform images: this build does not release (the Release stage says why)'
        }
    }

    stage('Platform agents ready') {
        // The last look before a version is consumed (I2 of the final review). The images were built up to two hours ago and are PUSHED only after the git tag
        // exists; an agent that went away in between (the-windows-agent is a desktop VM, the-arm64-agent a printer host) would leave a tagged release without its image. So each agent is
        // asked once more, right before the tag: does Docker answer as the right engine, is the image this build made still there, and does the registry answer
        // (`scripts/ci-images.mjs ready`; the registry line is information, never a refusal: only an HTTP answer is expected, and the push is what proves it). It
        // runs only when the Release stage will tag with the platform images on (both start checks passed: what the gate below asks again). A failure here consumes no version.
        // Through onAgentSoon, so D95's bound holds here too: an agent that has not started its stage within 10 minutes (offline, or busy) fails the build before the tag, with 30 for the stage itself.
        if (platformImages == 'on' && platformImagesDone.size() == 2) {
            def agentReady = [
                'linux-arm64': {
                    onAgentSoon('linux-arm64', 10, 30) {
                        stage('Ready: linux-arm64') {
                            deleteDir()
                            unstash 'aim-ci-images'
                            withEnv(imageEnv) {
                                sh 'node scripts/ci-images.mjs ready arm64'
                            }
                        }
                    }
                },
                'windows-x64': {
                    onAgentSoon('windows-x64', 10, 30) {
                        stage('Ready: windows-x64') {
                            deleteDir()
                            unstash 'aim-ci-images'
                            withEnv(imageEnv) {
                                bat 'node scripts/ci-images.mjs ready win'
                            }
                        }
                    }
                },
            ]
            agentReady.failFast = true
            parallel agentReady
        } else {
            echo 'no platform agents to check before the tag (none were built, or this build did not release)'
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
            // The rule that cannot drift from the Build stage's guard: with AIM_PLATFORM_IMAGES on, no tag and no version for a release whose arm64 or
            // Windows image was not built and started (scripts/ci-images.mjs gate fails naming the missing image; off never refuses).
            withEnv(["PLATFORM_IMAGES=${platformImages}", "PLATFORM_IMAGES_DONE=${platformImagesDone.join(',')}"]) {
                sh 'node scripts/ci-images.mjs gate'
            }
            withCredentials([sshUserPrivateKey(credentialsId: gitCred, keyFileVariable: 'TAG_KEY')]) {
                withEnv(['GIT_SSH_COMMAND=ssh -i "$TAG_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new',
                         "TARGET=${target}", "SHA=${scmVars.GIT_COMMIT.substring(0, 8)}", "VERSION=${version}"]) {
                    // the git tag FIRST, then the images: :<sha8> and :<version> for every release, :latest
                    // only for main; a tag already on HEAD is a rebuild, one on another commit exits 4
                    sh 'node scripts/ci-release.mjs'
                    released = true
                }
            }
        }
    }

    stage('Push platform images') {
        // After the git tag and the amd64 images: the arm64 and Windows images built above, pushed by the agents that hold them as
        // :<version>-<suffix> (main also :latest-<suffix>), the tags scripts/ci-images.mjs names (no sha tag). Each checks the
        // image's own platform first and removes what this build made afterwards. A rebuild of a tagged commit re-pushes all three. The Windows push
        // uploads the base image's layers too (about 6.7 GB compressed the first time), hence its longer bound.
        // The tag and the amd64 images exist by now, so a push that fails here (the agent went away, the registry refused or stalled, a bound ran out, the user aborted)
        // leaves a release with fewer than three images: `platformsPushed` says which, and the catch below says so in the console and the build description, with the repair.
        if (released && platformImages == 'on') {
            def agentPushes = [
                'linux-arm64': {
                    onAgent('linux-arm64', 30) {
                        stage('Push: linux-arm64') {
                            deleteDir()
                            unstash 'aim-ci-images'
                            try {
                                withEnv(imageEnv) {
                                    sh 'node scripts/ci-images.mjs push arm64'
                                }
                                platformsPushed << 'arm64'
                            } finally {
                                withEnv(imageEnv) {
                                    sh 'node scripts/ci-images.mjs clean arm64'
                                }
                                // what this engine holds after the clean, for the owner's decision on a bounded builder prune (the build cache is not an image and stays)
                                sh 'docker system df || true'
                                platformsBuilt.remove('arm64')
                            }
                        }
                    }
                },
                'windows-x64': {
                    onAgent('windows-x64', 90) {
                        stage('Push: windows-x64') {
                            deleteDir()
                            unstash 'aim-ci-images'
                            try {
                                withEnv(imageEnv) {
                                    bat 'node scripts/ci-images.mjs push win'
                                }
                                platformsPushed << 'win'
                            } finally {
                                withEnv(imageEnv) {
                                    bat 'node scripts/ci-images.mjs clean win'
                                }
                                platformsBuilt.remove('win')
                            }
                        }
                    }
                },
            ]
            try {
                parallel agentPushes
            } catch (e) {
                def notPushed = []
                for (def key : ['arm64', 'win']) {
                    if (!platformsPushed.contains(key)) { notPushed << key }
                }
                def missing = notPushed.join(' and ')
                def repair = "run this build again on the SAME commit (Replay it, or Build Now before the branch moves): it finds v${version} on HEAD, treats it as a rebuild, builds all three images again and pushes all three"
                if (notPushed.isEmpty()) {
                    // Both pushes finished and something after them failed (an agent lost in its finally): no image is missing, and the text must not say one is.
                    echo "RELEASE v${version}: the git tag and the linux/amd64 image exist, and both platform images were pushed; the build failed after them (${e}). Check the registry for :${version}-arm64 and :${version}-win: if both are there, nothing needs repair."
                    currentBuild.description = "v${version} tagged, both platform images pushed, the build failed after them"
                } else {
                    echo "RELEASE v${version} IS INCOMPLETE: the git tag and the linux/amd64 image exist; the ${missing} image was NOT pushed (${e}). To repair: ${repair}."
                    currentBuild.description = "v${version} tagged, ${missing} image NOT pushed: ${repair}"
                }
                throw e
            }
        } else {
            echo 'no platform images to push (none were built, or this build did not release)'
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
    cleanPlatformImages(platformsBuilt, imageEnv)
    notifyNtfy()
  }
}
