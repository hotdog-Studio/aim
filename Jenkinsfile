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
//   AIM_PLATFORM_IMAGES    unset or 'on': a build that makes platform images (main, or a branch build that asked for them: BUILD_PLATFORM_IMAGES below) needs both the arm64
//                          and the Windows image (the default); 'off': this build is linux/amd64 only, the platform stages are skipped with one loud line and the build
//                          description says so; any other value fails the build at the start. A kill switch for an agent that is down for days, not a setting to leave on.
//   AIM_AGENT_REGISTRY     where the build agents push the arm64 and Windows images (default registry.example.com,
//                          the tailnet name; they cannot reach the controller's loopback registry)
//   AIM_ALLOW_LOOP         '1' runs 'Run Loop Tests' (needs a Docker host that allows --privileged
//                          and a kernel with the exfat and ntfs3 drivers); anything else skips it, and a
//                          skip on a releasing branch (or a loop case that skipped itself, HFS+ without
//                          a driver) makes the build UNSTABLE, which also holds back the release (D26)
// Build parameter (D100): BUILD_PLATFORM_IMAGES, a boolean, default false. Ticked, a build of ANY branch makes the arm64 and Windows images beside its tests, as main does
// (so one branch build can prove a platform change before it merges), but never pushes a :latest* tag; a branch that does not release pushes nothing of them at all. A pipeline
// learns its parameters only once a build has run: the first build of a branch after this was added has none and takes the default (false); `buildWithParameters` works from the second.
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
// THREE IMAGES PER RELEASE OF MAIN (D100). Besides that linux/amd64 image (built here, nothing about it changes), the two build agents make the same
// commit's linux/arm64 image (agent `linux-arm64`, the repo's Dockerfile) and its windows/amd64 image (agent `windows-x64`, Dockerfile.windows over the output of
// `pnpm build:app`). Only a build of `main`, or a branch build that ticked BUILD_PLATFORM_IMAGES, makes them: a build of any other branch (a sprint branch) runs no platform stage
// at all, and its release is the linux/amd64 image only. They are built and started IN PARALLEL with the controller's tests, from right after the Version stage (the agents
// have nothing else to do while the controller tests), so a platform that cannot build fails the build and consumes no version, and PUSHED only after the quality gate and
// after the git tag, as :<version>-arm64 and :<version>-win (main also :latest-arm64 and :latest-win; no :<sha8> tag of theirs is pushed). An agent never pushes a bare tag. They
// run no test lane, and each agent's work lives inside one timeout. scripts/ci-images.mjs holds their logic (tests: scripts/ci-images.test.mjs; scripts/jenkinsfile.test.mjs pins
// this file's shape).
//
// STAGES, in order: Checkout → Version (also decides whether this build makes platform images, and stashes the script the agents' push and clean steps use) → in PARALLEL when it
// does: the controller's stages (Install → Lint → Typecheck → Unit & Integration (+ report) → Real-Tool (+ report; rclone, restic, ascmhl, the transforms' tools, ffmpeg and
// the Immich CLI in a cached lane image, D25) → Loop (only with AIM_ALLOW_LOOP=1) → Build image → Component (+ report) → E2E, the smoke and then Cypress against the
// image (+ report) → SonarQube analysis → quality gate) and, beside them, the platforms' build (the arm64 image on `linux-arm64`; on `windows-x64` ONE node block with one checkout and
// one `pnpm install`: the Windows base, then the Windows image; each image and its start check) → Platform agents ready (a last look at both agents right before the tag) → Release
// (main and the current sprint's branch only) → Push platform images (a failed push says in the console and the build description that the release is incomplete, and how
// to repair it) → Cleanup. A build with no platform images runs the controller's stages alone, in the order above, and the stages after the join do nothing for the platforms.
// Every stage's inputs are in the repo, so none is skipped for a missing file: the only conditions left are Checkout's recovery from an aborted
// E2E stage, the AIM_ALLOW_LOOP switch (UNSTABLE when it skips a releasing build), the platform stages' (above) and Release's. Local mirrors and the nightly job (Jenkinsfile.nightly): docs/testing.md.
//
// WHEN SOMETHING FAILS beside the platform builds (the top-level `parallel` has failFast): a failed or aborted controller stage (a red test, a red quality gate) stops the platform
// builds at once (an agent does not build for an hour for a build that cannot release) and what they made is removed by name. A failed platform build does NOT stop the
// controller's tests (their reports are worth having): it ends its own branch (the other platform's build is stopped, what it made is removed), the controller finishes, and the build then fails
// before the Release stage: no tag, no version consumed. Nothing of the platforms is pushed before the quality gate has passed and the tag exists.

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
// fails or is aborted and again in the pipeline's finally, so what a killed agent step left behind goes at once; it never fails the build. ONE short attempt per
// platform: the agent has 2 minutes to start the clean (onAgentSoon) and 10 for the clean itself, and a platform whose attempt failed also leaves the list, so an offline agent
// costs a failed build at most that once per agent, not once per call site.
def cleanPlatformImages(List built, List imageEnv) {
    def labels = [arm64: 'linux-arm64', win: 'windows-x64']
    for (def key : built.toList()) {
        try {
            onAgentSoon(labels[key], 2, 10) {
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
            built.remove(key)
            echo "could not remove the ${key} containers and images on ${labels[key]} (not tried again: remove aim-ci-${key}-<sha8> and the aim-ci-${key}:<sha8> image there by hand): ${e}"
        }
    }
}

// Does this build make the platform images (D100)? Only for a checkout commit the agents can build, with the kill switch on (`mode`: AIM_PLATFORM_IMAGES), and then on
// `main` always, on any other branch only when the build asked (BUILD_PLATFORM_IMAGES, default false; `params` has no such name until a build has run once with it declared,
// and an absent one reads as false). The ONE definition: the Version stage decides once, and every platform stage afterwards reads that answer.
def platformsWanted(scmVars, String mode) {
    if (mode == 'off' || !scmVars?.GIT_COMMIT) { return false }
    return env.BRANCH_NAME == 'main' || params.BUILD_PLATFORM_IMAGES?.toString() == 'true'
}

// Will this build release? Green so far, a checkout commit, a checkout credential and a releasing branch (scripts/ci-release.mjs --check). The ONE
// definition: the Platform agents ready stage looks at the agents only when it holds (a build that asked for the platform images on a branch that does not release has nothing to tag).
def releasesNow(scmVars, gitCred, String version) {
    return (currentBuild.result == null || currentBuild.result == 'SUCCESS') && scmVars?.GIT_COMMIT && gitCred && releasingBranch(version)
}

// one build at a time per branch: the Version/Release stages assume nobody else is minting the
// same number (plan-versioning.md)
properties([
    disableConcurrentBuilds(),
    parameters([booleanParam(name: 'BUILD_PLATFORM_IMAGES', defaultValue: false,
        description: 'Build the linux/arm64 and Windows images beside the tests, as main does (main always does). On a branch that does not release nothing of them is pushed; a branch never moves a latest tag.')]),
])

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
  def platformsNow = false           // D100: does this build make the platform images (main, or a branch build that asked)? Decided once, in the Version stage
  def platformFailure = null         // the error that ended the platforms' build, thrown after the join so the controller's tests still finish and report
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
        // D100: do the platform images belong to this build? main always, a branch build only when asked, never with the kill switch off. Decided HERE, once.
        platformsNow = platformsWanted(scmVars, platformImages)
        if (platformsNow) {
            imageEnv = platformImageEnv(scmVars, version)
            // the push and clean steps run in a fresh workspace with just the script (and the decision it imports)
            stash name: 'aim-ci-images', includes: 'scripts/ci-images.mjs,scripts/ci-release.mjs'
            def why = env.BRANCH_NAME == 'main' ? 'main always makes them' : 'BUILD_PLATFORM_IMAGES was ticked for this build'
            echo "platform images: ${why}; they are built on the agents beside the tests and pushed only after the quality gate and the tag"
        } else if (platformImages != 'off') {
            if (releasingBranch(version)) {
                currentBuild.description = 'no platform images (built on main, or on request: BUILD_PLATFORM_IMAGES); a release of this branch is the linux/amd64 image only'
                echo "no platform images for branch '${env.BRANCH_NAME}': they are built on main, or on request (BUILD_PLATFORM_IMAGES). This branch's release is the linux/amd64 image only."
            } else {
                currentBuild.description = 'no platform images, and this branch does not release (platform images are built on main, or on request: BUILD_PLATFORM_IMAGES)'
                echo "no platform images for branch '${env.BRANCH_NAME}', which does not release: they are built on main, or on request (BUILD_PLATFORM_IMAGES)."
            }
        }
    }

    // The controller's own stages, from Install to the quality gate: run alone for a build with no platform images, and beside the platforms' build for one that has them (below).
    def controllerStages = {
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
    }

    // The platform images' build (D100), run BESIDE the controller's stages above when this build makes them (platformsNow) and by no other. The arm64 image is built and
    // started on `linux-arm64`, the Windows base and the Windows image on `windows-x64`, in parallel with each other (failFast: if one fails the other is stopped); nothing
    // is pushed here, and the images stay on their agents until the Push stage, after the quality gate and the tag. No test lane runs on an agent. A check container left by an earlier
    // aborted build is swept at the start of each agent's work. Each agent is asked for through onAgentSoon: D95's ten minutes to START the work there (offline, or busy with
    // another build: a `main` build and a branch build that asked for the platform images queue for the same two executors, and the second fails here after ten minutes, saying
    // which agent did not answer), then the bound on the work itself (the wait for the node counts against it).
    //
    // It CATCHES its own failure and ends normally, with the error kept in `platformFailure`: the top-level parallel's failFast then stops the platform builds when a CONTROLLER stage
    // fails, but a failed platform build does not stop the controller's tests (the build is thrown red after the join, before the Release stage). Either way what an agent made is
    // removed right here by name (scripts/ci-images.mjs clean: the check container first, then the images, never a prune), for the platforms still listed as built.
    def platformStages = {
        try {
            def commit = scmVars.GIT_COMMIT
            def agentBuilds = [
                'linux-arm64': {
                    onAgentSoon('linux-arm64', 10, 120) {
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
                    // ONE node block for the Windows base and the Windows image (600 minutes): one checkout and ONE `pnpm install` on the agent. The arithmetic: the outer bound also covers the wait for the node (10), the checkout (5) and the work between the stages, so it is 10 + 5 + the base's 420 + the image's 150 = 585, plus 15 of slack = 600; an inner timeout, never the outer one, is what ends a slow stage (a test ties 600 to the computed figures). Reusing
                    // the install is safe because nothing separates the two stages: the same node block, so the same executor and workspace, never released to another build in between (a
                    // second block would have to queue again, and the 10-minute bound would fail the build if another build held the agent), at the commit checked once and compared to the built one,
                    // with `--frozen-lockfile` the only install. The workspace is removed once, in the finally.
                    onAgentSoon('windows-x64', 10, 600) {
                        platformsBuilt << 'win'
                        try {
                            deleteDir()
                            def got = checkout scm
                            if (got.GIT_COMMIT != commit) {
                                error "windows-x64 checked out ${got.GIT_COMMIT}, not the built commit ${commit}"
                            }
                            // R1160. The Windows image's base is prepared FIRST, before the image is built: its base (6.7 GB compressed) is pulled and judged by `node scripts/ci-images.mjs base win`
                            // (scripts/ci-images-base.mjs), so a base that cannot be had fails the platform build early, now beside the tests (build 6 learnt that last, 95 minutes into a 130-minute
                            // build). The stage runs the engine check, the sweep, `pnpm install` (tools:fetch's timeout path loads apps/worker/src/sys.ts, which needs node_modules), `tools:fetch` (the
                            // base is chosen by what the fetched programs import) and `base win`. What it costs a build: with no pull needed (the base is on the agent) still the install, the fetch, the
                            // listing and the rest of the stage's steps, a few tens of minutes; a pull adds up to 150 minutes, on the first build after a base change. Its own bound is 420 minutes: one candidate
                            // pulled, every step at its bound, is 233 minutes and both candidates (the second pulled after the first was listed and rejected) 397 minutes, so 420 minutes hold both with 23 to
                            // spare and the stage's timeout is never what ends a pull (the pull's own 150-minute bound is, and its failure text says so). The sums are computed in scripts/ci-images-base.mjs
                            // (worstCaseMinutes) and a test holds this file to them. The base stays on the agent when the stage ends; the Windows image stage below runs `base win` again for the candidate
                            // this stage chose (WIN_BASE), which is on the agent by then, so that is its listing and the disk check. Never switches an engine or context, never prunes.
                            stage('Windows base: windows-x64') {
                                timeout(time: 420, unit: 'MINUTES') {
                                    withEnv(imageEnv) {
                                        bat 'node scripts/ci-images.mjs engine win'
                                        bat 'node scripts/ci-images.mjs sweep win'
                                        bat 'corepack pnpm install --frozen-lockfile'
                                        bat 'corepack pnpm tools:fetch --skip=ascmhl'
                                        bat 'node scripts/ci-images.mjs base win'
                                        windowsBase = bat(returnStdout: true, script: '@node scripts/ci-images.mjs chosen').trim()
                                        echo "the Windows base for this build: ${windowsBase}"
                                    }
                                }
                            }
                            stage('Image: windows-x64') {
                                timeout(time: 150, unit: 'MINUTES') {
                                    // WIN_BASE: the base the stage above prepared (on the agent by now), so a candidate it rejected and removed is not pulled again
                                    withEnv(imageEnv + ["WIN_BASE=${windowsBase}"]) {
                                        // plain docker is the Windows engine here; the first step fails the stage if it is not (never switched in a build)
                                        bat 'node scripts/ci-images.mjs engine win'
                                        // every program the build folder ships (ascmhl is the tests' only); Hugin's MSI is unpacked by msiexec /a. The fetch above hashed and unpacked each of them in THIS workspace minutes ago and left its marker (version and hash), so this finds them in place and downloads nothing; a tool whose marker or programs are not right is refused, and the stage fails
                                        bat 'corepack pnpm tools:fetch --skip=ascmhl'
                                        // the base image: the one prepared above is on the agent, so this is its listing (one short container) and the disk check only; it still decides the base the build below uses
                                        bat 'node scripts/ci-images.mjs base win'
                                        // the exact build version into the root package.json (this checkout is thrown away): the web bundle and VERSION carry it
                                        bat 'node scripts/ci-images.mjs stamp'
                                        bat 'corepack pnpm build:app'
                                        bat 'node scripts/ci-images.mjs build win'
                                        bat 'node scripts/ci-images.mjs check win'
                                        platformImagesDone << 'win'
                                    }
                                }
                            }
                        } finally {
                            deleteDir()   // vendor/ and dist/ are hundreds of MB, and the image is in the engine, not here
                        }
                    }
                },
            ]
            agentBuilds.failFast = true
            parallel agentBuilds
        } catch (e) {
            echo "platform images: the build ended early: ${e}"
            platformFailure = e
            // an aborted or failed agent step never ran its own cleanup: remove its check container and images now, from here
            cleanPlatformImages(platformsBuilt, imageEnv)
            // show it in the stage view: this lane ends normally (the failure is thrown after the join), so a red marker stage says it. buildResult 'SUCCESS' never changes the build
            // result (a result is only ever made worse); the marker's own `error` is caught here, never thrown, so the failure semantics stay as they are.
            stage('Platform images failed') {
                catchError(buildResult: 'SUCCESS', stageResult: 'FAILURE') {
                    error "the platform images did not get built: ${e}"
                }
            }
        }
    }

    if (platformsNow) {
        // The platform images are made beside the tests, from right after the Version stage: the build of `main`, or one that asked. failFast: a failed controller stage stops them (and
        // `parallel` throws that failure); their own failure is carried in `platformFailure` and thrown after the join, so the tests' reports still publish.
        def lanes = ['controller': controllerStages, 'platforms': platformStages]
        lanes.failFast = true
        try {
            parallel lanes
        } catch (e) {
            echo "the controller's stages failed or the build was stopped; the platform builds were stopped with it: ${e}"
            cleanPlatformImages(platformsBuilt, imageEnv)
            throw e
        }
        if (platformFailure != null) {
            echo 'the platform images could not be built (the failure is above): no tag, no version is consumed'
            throw platformFailure
        }
    } else {
        controllerStages()
    }

    stage('Platform agents ready') {
        // The last look before a version is consumed (I2 of the final review). The images were built up to two hours ago and are PUSHED only after the git tag
        // exists; an agent that went away in between (the-windows-agent is a desktop VM, the-arm64-agent a printer host) would leave a tagged release without its image. So each agent is
        // asked once more, right before the tag: does Docker answer as the right engine, is the image this build made still there, and does the registry answer
        // (`scripts/ci-images.mjs ready`; the registry line is information, never a refusal: only an HTTP answer is expected, and the push is what proves it). It
        // runs only when the Release stage will tag with the platform images on (both start checks passed: what the gate below asks again, and the build releases: a build that asked for the
        // platform images on a branch that does not release, or one that went UNSTABLE, has nothing to tag, and its images are removed in the Push stage). A failure here consumes no version.
        // Through onAgentSoon, so D95's bound holds here too: an agent that has not started its stage within 10 minutes (offline, or busy) fails the build before the tag, with 30 for the stage itself.
        if (platformsNow && platformImagesDone.size() == 2 && releasesNow(scmVars, gitCred, version)) {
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
            echo 'no platform agents to check before the tag (this build made no platform images, or it does not release)'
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
            // The rule that cannot drift from the platforms' build: a build that makes the platform images (platformsNow: main, or a branch build that asked, never with the kill
            // switch off) gets no tag and no version unless its arm64 and Windows image were both built and started (scripts/ci-images.mjs gate fails naming the missing image;
            // 'off', which is every build with no platform images, never refuses).
            def gateMode = platformsNow ? 'on' : 'off'
            withEnv(["PLATFORM_IMAGES=${gateMode}", "PLATFORM_IMAGES_DONE=${platformImagesDone.join(',')}"]) {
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
        if (released && platformsNow) {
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
                // main builds all three images by itself; a branch build got them only because BUILD_PLATFORM_IMAGES was ticked, and a plain Build Now would run with the default (false) and push the amd64 image only
                def again = env.BRANCH_NAME == 'main' ? 'Replay it, or Build Now before the branch moves' : 'Replay it, or Build with Parameters with BUILD_PLATFORM_IMAGES ticked before the branch moves (a plain Build Now would make no platform images)'
                def repair = "run this build again on the SAME commit (${again}): it finds v${version} on HEAD, treats it as a rebuild, builds all three images again and pushes all three"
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
            echo 'no platform images to push (this build made none, or it did not release: no tag, so nothing of them is pushed)'
            // built for a build that then did not release (a branch build that asked, an UNSTABLE build): nothing is pushed, so remove them now (a no-op when none were built)
            cleanPlatformImages(platformsBuilt, imageEnv)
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
