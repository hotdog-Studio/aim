// AIM — Jenkins pipeline. A scripted
// `node { try { stages } catch { } finally { notifyNtfy() } }`, catchError +
// `error` per test stage so every report publishes before the build stops,
// SonarQube analysis + quality gate, cleanup at the end.
//
// Shared controller: this job's globals are AIM_-prefixed (other jobs on it use their own prefixes)
// so nothing leaks between apps. Recognised globals, all optional:
//   AIM_APP_IMAGE          docker image name for the build (default: aim)
//   AIM_SONAR_PROJECT_KEY  overrides sonar.projectKey from sonar-project.properties
//   AIM_REGISTRY           where green release builds are published (default 127.0.0.1:5000 —
//                          the registry runs on this controller; a host cannot hairpin
//                          into its own service address, so the push goes over loopback)
//   AIM_GIT_CREDENTIALS_ID fallback for the checkout credential when scm.userRemoteConfigs
//                          is not script-approved (the Version/Release stages push tags with it)
//   AIM_PLATFORM_IMAGES    unset or 'on': a build that makes the platform image (main, or a branch build that asked for it: BUILD_PLATFORMS below) needs the arm64
//                          image and the Windows app (the default); 'off': this build is linux/amd64 only, with NO ARM64 IMAGE AND NO WINDOWS APP: the platform stages and the Windows
//                          app lane are skipped with one loud line and the build description says so; any other value fails the build at the start. A kill switch for an agent that is
//                          down for days, not a setting to leave on.
//   AIM_GITHUB_CREDENTIALS_ID the Jenkins credential (Username with password: a GitHub user and a token that may write releases of hotdog-Studio/aim) the stages 'GitHub images', 'GitHub release' and 'Wiki' use to
//                          publish the images of a main build to ghcr.io/hotdog-studio/aim (the token also needs the write:packages scope), publish the GitHub release and push the wiki (no default). Unset, missing in Jenkins, or refused by GitHub: that release and that wiki push are SKIPPED, loudly, and the build stays green; the images are SKIPPED the same way but the build is UNSTABLE
//   AIM_AGENT_REGISTRY     where the build agent pushes the arm64 image (no default: a build that makes the platform image fails without it; it is the registry's
//                          name as the agent reaches it, because the agent cannot reach the controller's loopback registry)
//   AIM_NTFY_URL           the ntfy topic address a failed or fixed build is announced to (no default: unset, the notification is skipped)
//   AIM_ALLOW_LOOP         '1' runs 'Run Loop Tests' (needs a Docker host that allows --privileged
//                          and a kernel with the exfat and ntfs3 drivers); anything else skips it, and a
//                          skip on a releasing branch (or a loop case that skipped itself, HFS+ without
//                          a driver) makes the build UNSTABLE, which also holds back the release
// Build parameter: BUILD_PLATFORMS, a boolean, default false. Ticked, a build of ANY branch makes the arm64 image and AppImage beside its tests, as main does
// (so one branch build can prove a platform change before it merges), but never pushes a :latest* tag; a branch that does not release pushes nothing of it at all. A pipeline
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
// TWO IMAGES PER RELEASE OF MAIN (the Windows container image is gone). Besides that linux/amd64 image (built here, nothing about it changes), the build agent
// makes the same commit's linux/arm64 image (agent `linux-arm64`, the repo's Dockerfile). Only a build of `main`, or a branch build that ticked BUILD_PLATFORMS, makes it: a build of
// any other branch (a sprint branch) runs no platform stage at all, and its release is the linux/amd64 image only. It is built and started IN PARALLEL with the controller's tests,
// from right after the Version stage (the agent has nothing else to do while the controller tests), so a platform that cannot build fails the build and consumes no version, and
// PUSHED only after the quality gate and after the git tag, as :<version>-arm64 (main also :latest-arm64; no :<sha8> tag of its own is pushed). The agent never pushes a bare tag.
// It runs no test lane, and its work lives inside one timeout. scripts/ci-images.mjs holds its logic (tests: scripts/ci-images.test.mjs; scripts/jenkinsfile.test.mjs pins
// this file's shape).
//
// THE WINDOWS APP, a third lane under the same rule as the arm64 image (main, or a branch build that ticked BUILD_PLATFORMS; a build of any other kind has no trace of it): on
// the agent `windows-desktop` (a real logged-in desktop, one executor), in ONE node block beside the controller's tests, the checkout is installed and its tools fetched, the release's version is stamped, the app's smoke runs on the desktop (preflight:app), the installer and the zip are built
// (build:desktop), the installer is run on that desktop and judged (scripts/install-check.mjs) and the installer, the zip and the installer's update file are collected with a record of what they are (scripts/ci-desktop.mjs), the version is put back (unstamp), the Windows tests run (test:scripts,
// test:ci:lane, preflight:native, preflight:lane:native) and the three files are stashed last: the newest stages go first, so a failure in them is known in minutes. Each step is its own stage, with its own bound, inside one bound for the lane (10 minutes to START).
// The last thing the lane does, whatever happened, is leave the desktop as the next build expects it (the agent's README, rule 3): a process still running from the workspace is a failure of the
// lane, reported by name and pid and ended. Before the tag the controller unstashes the files and checks them against the record; the Release gate refuses a release whose lane did not
// deliver; after the tag the controller archives the seven files of the release (the installer, the zip, the two AppImages below and the three update files the desktop apps read to update themselves) with a SHA256SUMS file on the build page, and a release whose archive failed says RELEASE vN IS INCOMPLETE. The job keeps the artifacts
// of its five newest builds. AIM_PLATFORM_IMAGES=off takes this lane away with the arm64 image (one switch for a build's platform work).
//
// THE LINUX APPIMAGE, a fourth lane under the same rule (main, or a branch build that ticked BUILD_PLATFORMS): the x64 AppImage is built on THIS node beside the controller's tests, in a container of the build
// image (scripts/appimage-build.mjs: its own two smokes, then the copy-out), its programs are checked on six Linux images (scripts/appimage-anywhere.mjs, which pulls them by digest), and the
// AppImage's folder is stashed. The build and the six-image check run on the node the build already holds and ask for no agent. NEVER BESIDE THE CODE ANALYSIS: this node also runs the analysis server, and a
// build container's memory next to the scanner's has no room, so the controller's SonarQube Analysis stage first waits until the build container and the check's containers have ended (a flag the lane sets while it works). The check needs the
// installed tree (it builds its own program with the worker's bundler), so it waits for the controller's Install stage; the build needs nothing installed and starts right after Version. The last stage of the lane starts the stashed
// AppImage on the Linux desktop agent (label linux-desktop: a real, signed-in desktop with a tray and a notification service) and checks what a person sees there (scripts/desktop-check-linux.mjs); it runs after the flag is cleared, so the analysis
// never waits for another machine. A failed AppImage lane is thrown after the join, as the other lanes' failures are: no tag, no version consumed. Right before it stashes the folder the lane records the AppImage (its size and SHA-256, scripts/ci-desktop.mjs
// record-appimage), and it counts as delivered (appImagesStashed) only after the desktop check.
//
// THE ARM64 APPIMAGE, in the arm64 image's own lane: after its image, on the same agent and in the same workspace, the arm64 AppImage is built by the same script (--arch arm64) in a container of the arm64 build image under a
// 2500 MB memory cap, and started headless: its smoke makes ONE run, the first start only (--headless-start: the window's page is served, the tray is made or reported absent, the app is stopped), because no machine here has an arm64
// desktop to test it on and the board has little memory. Its programs are then checked on the three arm64 Linux images (scripts/appimage-anywhere.mjs, which pulls them), and the AppImage's folder is stashed. The check needs the installed
// tree, and the board's lane installs nothing else: the check's stage runs ONE install there, with no scripts (nothing is compiled and no program is fetched; the check needs neither). The build and the check print their time and peak memory in the log.
// It records its AppImage the same way before its stash, and counts as delivered after it.
//
// THE RELEASE OF THE SEVEN FILES: a lane sees only its own files, so the release folder (aim-desktop/) is put together on the controller from three stashes. Before the tag the stage Windows app ready checks the Windows lane's three files against its record (and its update file against its installer), and the stage AppImages ready
// unstashes both AppImage stashes, checks each lane's AppImage and update file against its own lane's record (and each update file against its AppImage) and copies the four into the same folder; the Release gate (scripts/ci-images.mjs gate) refuses a tag unless the Windows app and both AppImages were delivered and checked (the stages' answers
// reach it as DESKTOP_APP_DONE and APPIMAGES_DONE). After the tag the folder gets SHA256SUMS and is archived, and the GitHub release of main attaches the seven files (scripts/github-release.mjs: it makes the release a draft and publishes it only once every file is on it).
//
// STAGES, in order: Checkout → Version (also decides whether this build makes platform images, and stashes the script the agents' push and clean steps use) → in PARALLEL when it
// does: the controller's stages (Install → Lint → Typecheck → Unit & Integration (+ report) → Real-Tool (+ report; rclone, restic, ascmhl, the transforms' tools, ffmpeg and
// the Immich CLI in a cached lane image) → Loop (only with AIM_ALLOW_LOOP=1) → Build image → Component (+ report) → E2E, the smoke and then Cypress against the
// image (+ report) → SonarQube analysis → quality gate) and, beside them, the platform build (the arm64 image and its AppImage on `linux-arm64`, and their start checks) and the Windows app lane (on
// `windows-desktop`) → Platform agents ready (a last look at the agent right before the tag) → Windows app ready (the lane's files checked against its record) → AppImages ready (both AppImages checked against their lanes' records) → Release (main and the current
// sprint's branch only) → Archive desktop apps (the seven files and SHA256SUMS, on the build page) → Push platform images (a failed push says in the console and the build
// description that the release is incomplete, and how to repair it) → GitHub images (main only: the multi-arch image on ghcr.io/hotdog-studio/aim by scripts/ci-ghcr.mjs; UNSTABLE, not failed, when it cannot publish) → GitHub release (main only: the release "AIM <version>" on GitHub with the notes, the downloads and the commits; skipped, not failed, without a credential: docs/versioning.md) → Wiki (main only: the GitHub wiki rebuilt from docs/ by scripts/wiki.mjs; skipped, not failed, without a credential) → Release verdict (what the archive and the push did not deliver, told once, with the repair; the build fails if either failed) → Cleanup. A build with no platform image runs the controller's stages alone, in the order above, and the stages
// after the join do nothing for the platform.
// Every stage's inputs are in the repo, so none is skipped for a missing file: the only conditions left are Checkout's recovery from an aborted
// E2E stage, the AIM_ALLOW_LOOP switch (UNSTABLE when it skips a releasing build), the platform stages' (above) and Release's. Local mirrors and the nightly job (Jenkinsfile.nightly): docs/testing.md.
//
// WHEN SOMETHING FAILS beside the platform build (the top-level `parallel` has failFast): a failed or aborted controller stage (a red test, a red quality gate) stops the platform
// build at once (the agent does not build for an hour for a build that cannot release) and what it made is removed by name. A failed platform build does NOT stop the
// controller's tests (their reports are worth having): it ends its own branch (what it made is removed), the controller finishes, and the build then fails
// before the Release stage: no tag, no version consumed. Nothing of the platform image is pushed before the quality gate has passed and the tag exists. The Windows app lane follows the same two
// rules (a red controller stage stops it, its own failure is thrown after the join) and, besides, never ends without cleaning its desktop; a release is tagged only when the controller has
// the lane's files and has checked them (Windows app ready, then the Release gate).

import groovy.transform.Field

// The run's shared values. A top-level function cannot see a local of the main block, and cannot assign one, so each value that more than one function reads or sets is a script field
// (@Field), under the name it always had. A field is made before the build's own variables (env, params) exist, so its first value is a plain literal and never reads them.
// The main block's finally reads platformsBuilt (the platforms (arm64) whose images were started on an agent and not yet removed) and imageEnv (the environment the agent's scripts read);
// released says whether the Release stage pushed the tag and the amd64 images.
@Field def platformsBuilt = []
@Field def imageEnv = []
@Field def released = false
@Field def platformsPushed = []           // the platforms (arm64) whose image the Push stage pushed: what the failure line of an incomplete release names
@Field def platformImages = 'on'          // AIM_PLATFORM_IMAGES: on (required) or off (linux/amd64 only)
@Field def platformImagesDone = []        // the platforms (arm64) whose image was built and passed its start check: the Release stage's gate reads it
@Field def platformsNow = false           // Does this build make the platform image (main, or a branch build that asked)? Decided once, in the Version stage
@Field def platformFailure = null         // the error that ended the platforms' build, thrown after the join so the controller's tests still finish and report
@Field def desktopStashed = false         // the Windows app lane made, collected and stashed the installer and the zip, ran the tests, and left its desktop clean
@Field def desktopDone = false            // the controller unstashed them and checked them against the lane's record, before the tag: what the Release gate reads
@Field def desktopFailure = null          // the error that ended the Windows app lane, thrown after the join, like platformFailure
@Field def appImageRunning = false        // the x64 AppImage lane is at work (its build container, then the check's containers): set before its build, cleared in a finally when the lane ends; read by the controller's SonarQube Analysis stage, which waits for it to clear
@Field def dependenciesInstalled = false  // the controller's Install stage is done: set as its last step, read by the AppImage check, which needs the installed tree
@Field def appImageFailure = null         // the error that ended the x64 AppImage lane, thrown after the join, like platformFailure
@Field def appImagesStashed = []          // the architectures (x64, arm64) whose AppImage lane recorded its AppImage, stashed it and finished its last check: x64 after the desktop check, arm64 after its stash
@Field def appImagesDone = []             // the architectures whose AppImage the controller unstashed and checked against its lane's record, before the tag: what the Release gate reads
@Field def hostTurn = null                // who has the turn on the shared host now, in words (null when nobody has it): set by onHostTurn when its stage takes the turn, and cleared by the same call when its stage ends; read by onHostTurn alone
@Field def hostNext = null                // who has waited longest for the turn on the shared host while it was taken, in words (null when nobody waits): set by onHostTurn when it starts to wait and nobody waits before it, cleared by the same call when it takes the turn or stops waiting; read by onHostTurn alone
@Field def archiveFailure = null          // the error of the desktop apps' archive after the tag: kept so the arm64 push still runs, thrown by the Release verdict stage
@Field def pushFailure = null             // the error of the arm64 image's push after the tag, kept the same way
@Field def ghcrImage = ''                // ghcr.io/hotdog-studio/aim:<version> once the stage GitHub images published it: the release notes name the image only then
@Field def pushNotPushed = []             // the platforms (arm64) the push did not push when it failed
@Field def scmVars = null          // what `checkout scm` reports (GIT_COMMIT) — labels + tags below
@Field def version = null          // the release's number, decided by the Version stage
@Field def sonarVersion = null     // MAJOR.MINOR of the version, for the code analysis
@Field def gitCred = null          // the checkout credential, reused to fetch and push tags
@Field def target = null           // <registry>/hotdogstudio/aim: where the controller's amd64 images go
@Field def e2eCompose = null       // the docker compose command of this executor's E2E stack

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
    if (!env.AIM_NTFY_URL) {
        echo 'ntfy: AIM_NTFY_URL not configured — build notification skipped'
        return
    }
    try {
        withCredentials([string(credentialsId: 'ntfy-ci-token', variable: 'NTFY_TOKEN')]) {
            sh """curl -fsS -m 15 -H "Authorization: Bearer \$NTFY_TOKEN" -H "Title: ${title}" -H "Priority: ${priority}" \\
                  -H "Click: ${env.BUILD_URL}" -H "Tags: ${fixed ? 'white_check_mark' : 'x'}" \\
                  -d "${env.BUILD_URL}console" "\$AIM_NTFY_URL" >/dev/null || true"""
        }
    } catch (ignored) {
        echo 'ntfy: credential ntfy-ci-token or AIM_NTFY_URL not configured — build notification skipped'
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

// The logs a red app smoke left, kept on the build page: the AppImage lanes' (scripts/appimage-build.mjs copies them out of the stopped container into aim-appimage/smoke-logs-*) and the Windows lane's (scripts/preflight-app.mjs keeps them
// in dist/desktop-smoke-logs on the agent, where the next build's first stage deletes them). `pattern` says which. The first step of each lane's finally. A green build has none, so an empty archive is allowed. A failure of the archive step itself is said and nothing else: it must not take the place of the stage's own error, nor stop the removals that follow it in the finally. A build that is aborted stays aborted.
def archiveSmokeLogs(String pattern) {
    try {
        archiveArtifacts artifacts: pattern, allowEmptyArchive: true
    } catch (e) {
        if (e instanceof org.jenkinsci.plugins.workflow.steps.FlowInterruptedException) {
            throw e
        }
        echo "the logs of the smoke could not be archived: ${e}"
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

// A stage's own bound inside the lane's: `timeout`, and when THIS bound is what ended the stage, the failure names the stage and its bound ("<stage> did not finish within <n> minutes"). A
// timeout aborts its body with no word about whose it was, so the lane's failure line (onAgent's) named only the lane's total, which is the wrong bound to look at: it did so for the hand-over, the
// stage that ran out of 15. Only an interruption that ran the whole bound (less 5 seconds: this is the wall clock, `timeout` runs on its own) is the stage's own: a step that failed, the lane's total running out while the stage was still inside
// its bound, and a user's abort all pass on as they were. The stage's expiry becomes a failure (`error`) where it was an abort.
def stageTimeout(String name, int minutes, Closure body) {
    def started = System.currentTimeMillis()
    try {
        timeout(time: minutes, unit: 'MINUTES') {
            body()
        }
    } catch (e) {
        if (e instanceof org.jenkinsci.plugins.workflow.steps.FlowInterruptedException && System.currentTimeMillis() - started >= minutes * 60 * 1000L - 5000L) {
            error "${name} did not finish within ${minutes} minutes"
        }
        throw e
    }
}

// A turn on the shared host: the Linux desktop agent and the Windows desktop agent are two VMs on one small PC, so what one of them does with the disk or the memory the other feels. The Linux desktop check and the Windows
// lane's app smoke, app build and install check ask for the host's turn and run one at a time. `who` says in words who asks, `waitMinutes` is the longest the stage waits for the turn (the longest turn of the other side and a minute), and
// `body` is the work, whose own bound (stageTimeout) sits INSIDE it, so that bound measures the work alone and the wait counts against the lane's. A wait polls against a DEADLINE it computes itself, with no `timeout` around
// the wait, as onAgentSoon's answer branch does: only a real expiry says "did not get its turn", and an abort stays an abort. The one that has waited longest goes next: the first to find the turn taken puts itself in the slot
// `hostNext`, and nobody else takes the turn while the slot holds another, so a stage that asks the moment the turn is free does not get ahead of one that has been waiting. That is why the Linux desktop check, which waits through the
// Windows lane's app smoke, runs before the app build while the Windows agent waits. The turn is taken (and the slot emptied) INSIDE the closure waitUntil polls, which calls no step:
// CPS runs every branch of a `parallel` on one thread and switches between them only at a step, so the look at `hostTurn` and `hostNext` and the take of the turn cannot be split, and two askers cannot both see it free. A stage that
// waited says so once it has the turn, with who ran meanwhile. One try covers the wait, the failure, that line and the body, and its finally gives back the turn, and the slot, only when this call still holds them, so an abort
// anywhere leaves neither held. A wait meets one turn at most: the one that is running when it starts to wait.
def onHostTurn(String who, int waitMinutes, Closure body) {
    def started = System.currentTimeMillis()
    def deadline = started + waitMinutes * 60 * 1000L
    def took = false
    def holder = null
    try {
        waitUntil(quiet: true) {
            if (hostTurn == null && (hostNext == null || hostNext == who)) {
                hostTurn = who
                hostNext = null
                took = true
            } else {
                if (hostTurn != null) {
                    holder = hostTurn
                }
                if (hostNext == null) {
                    hostNext = who
                }
            }
            took || System.currentTimeMillis() > deadline
        }
        if (!took) {
            error "${who} did not get its turn on the shared host within ${waitMinutes} minutes: ${holder} still had it"
        }
        if (holder != null) {
            echo "the shared host: ${who} waited ${System.currentTimeMillis() - started} ms while ${holder} ran"
        }
        body()
    } finally {
        if (hostTurn == who) {
            hostTurn = null
        }
        if (hostNext == who) {
            hostNext = null
        }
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

// What scripts/ci-images.mjs reads for a release's platform image, from the checkout's commit and the version. One definition: the Version stage computes it once.
def platformImageEnv(scmVars, String version) {
    def commit = scmVars.GIT_COMMIT
    def agentTarget = "${env.AIM_AGENT_REGISTRY ?: error('AIM_AGENT_REGISTRY is not set: the build agent needs the registry name it pushes the arm64 image to')}/hotdogstudio/aim"
    return agentEnv(version, commit.substring(0, 8), commit, agentTarget)
}

// Removes what a build made on the agent (scripts/ci-images.mjs clean: first its check container by name with its volumes, then its images, each
// by exact name, never a prune), for the platforms still listed as built, and takes each off the list once done. Runs when the platform build stage
// fails or is aborted and again in the pipeline's finally, so what a killed agent step left behind goes at once; it never fails the build. ONE short attempt per
// platform: the agent has 2 minutes to start the clean (onAgentSoon) and 10 for the clean itself, and a platform whose attempt failed also leaves the list, so an offline agent
// costs a failed build at most that once per agent, not once per call site.
def cleanPlatformImages(List built, List imageEnv) {
    def labels = [arm64: 'linux-arm64']
    for (def key : built.toList()) {
        try {
            onAgentSoon(labels[key], 2, 10) {
                deleteDir()
                unstash 'aim-ci-images'
                withEnv(imageEnv) {
                    sh "node scripts/ci-images.mjs clean ${key}"
                }
            }
            built.remove(key)
        } catch (e) {
            built.remove(key)
            echo "could not remove the ${key} containers and images on ${labels[key]} (not tried again: remove aim-ci-${key}-<sha8> and the aim-ci-${key}:<sha8> image there by hand): ${e}"
        }
    }
}

// Does this build make the platform image? Only for a checkout commit the agent can build, with the kill switch on (`mode`: AIM_PLATFORM_IMAGES), and then on
// `main` always, on any other branch only when the build asked (BUILD_PLATFORMS, default false; `params` has no such name until a build has run once with it declared,
// and an absent one reads as false). The ONE definition: the Version stage decides once, and every platform stage afterwards reads that answer.
def platformsWanted(scmVars, String mode) {
    if (mode == 'off' || !scmVars?.GIT_COMMIT) { return false }
    return env.BRANCH_NAME == 'main' || params.BUILD_PLATFORMS?.toString() == 'true'
}

// Will this build release? Green so far, a checkout commit, a checkout credential and a releasing branch (scripts/ci-release.mjs --check). The ONE
// definition: the Platform agents ready stage looks at the agent only when it holds (a build that asked for the platform image on a branch that does not release has nothing to tag).
def releasesNow(scmVars, gitCred, String version) {
    return (currentBuild.result == null || currentBuild.result == 'SUCCESS') && scmVars?.GIT_COMMIT && gitCred && releasingBranch(version)
}

// The settings every later stage reads from the environment, made before the checkout: the app image name, the registry and the controller's image name, the CI switch and the E2E stack's name.
def setUpRun() {
    env.APP_IMAGE = env.AIM_APP_IMAGE ?: 'aim'
    def registry  = env.AIM_REGISTRY ?: '127.0.0.1:5000'
    target = "${registry}/hotdogstudio/aim"
    env.CI = 'true'                      // vitest/cypress switch to junit + lcov reporters on CI (see vitest.config.ts)
    // The e2e stack's compose project, also its name on nginx_net (docker-compose.e2e.ci.yml), one
    // per executor: unique among the builds that can run at once on this Docker host, so two
    // branches' E2E stages never share a stack or answer for each other, and a stack an aborted
    // build left behind goes at the next E2E stage on its executor (`down` before `up`).
    env.AIM_E2E_ALIAS = "aim-e2e-${env.EXECUTOR_NUMBER}"
    e2eCompose = "docker compose -f docker-compose.e2e.yml -f docker-compose.e2e.ci.yml -p ${env.AIM_E2E_ALIAS}"
}

def checkoutStage() {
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
        deleteDir()                      // clean workspace, as usual
        scmVars = checkout scm
    }
}

def versionStage() {
    stage('Version') {
        // The kill switch first, so a wrong value fails the build before anything is built (scripts/ci-images.mjs mode exits 1 for it).
        platformImages = sh(returnStdout: true, script: 'node scripts/ci-images.mjs mode').trim()
        if (platformImages == 'off') {
            currentBuild.description = 'linux/amd64 only, no arm64 image and no Windows app (AIM_PLATFORM_IMAGES=off)'
            echo 'AIM_PLATFORM_IMAGES=off: THIS BUILD HAS NO ARM64 IMAGE AND NO WINDOWS APP. The release, if any, is linux/amd64 only.'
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
        // Do the platform images belong to this build? main always, a branch build only when asked, never with the kill switch off. Decided HERE, once.
        platformsNow = platformsWanted(scmVars, platformImages)
        if (platformsNow) {
            imageEnv = platformImageEnv(scmVars, version)
            // the push and clean steps run in a fresh workspace with just the script (and the decision it imports)
            stash name: 'aim-ci-images', includes: 'scripts/ci-images.mjs,scripts/ci-release.mjs'
            // the Windows lane's step before its checkout runs this one file (it uses nothing but node: modules): the workspace may hold an older copy of the repository, or none
            stash name: 'aim-ci-guard', includes: 'scripts/ci-holders.mjs'
            def why = env.BRANCH_NAME == 'main' ? 'main always makes them' : 'BUILD_PLATFORMS was ticked for this build'
            echo "platform images: ${why}; it is built on the agent beside the tests and pushed only after the quality gate and the tag"
            echo "the Windows app: ${why}; its installer and zip are made on the Windows build agent beside the tests, checked before the tag and archived on the build page after it"
            echo "the arm64 AppImage: ${why}; it is built on the arm64 agent after its image, started headless (the first start only), its programs are checked on three arm64 images, and its folder is stashed"
            echo "the x64 AppImage: ${why}; it is built on this node beside the tests (never beside the code analysis), its programs are checked on six Linux images, and its folder is stashed"
        } else if (platformImages != 'off') {
            if (releasingBranch(version)) {
                currentBuild.description = 'no platform images (built on main, or on request: BUILD_PLATFORMS); a release of this branch is the linux/amd64 image only'
                echo "no platform images for branch '${env.BRANCH_NAME}': they are built on main, or on request (BUILD_PLATFORMS). This branch's release is the linux/amd64 image only."
            } else {
                currentBuild.description = 'no platform images, and this branch does not release (platform images are built on main, or on request: BUILD_PLATFORMS)'
                echo "no platform images for branch '${env.BRANCH_NAME}', which does not release: they are built on main, or on request (BUILD_PLATFORMS)."
            }
        }
    }
}

// The x64 AppImage lane, run BESIDE the controller's stages when this build makes platform work (platformsNow) and by no other. It runs on the node this build already holds (no agent, no node block of its own, no install of its own:
// the controller's Install stage serves the one workspace), in two stages, and then one more stage on the Linux desktop agent (below).
//
// 'AppImage: x64' builds it: scripts/appimage-build.mjs makes the AppImage in a container of the build image under a 3 GB memory cap, runs the app's two smokes on it in containers of their own, and copies it out to aim-appimage.
// It needs nothing installed, so it starts right after Version. Its bound is 45 minutes: a warm build with both smokes took about 7 minutes where it was measured, this node shares its cores with the controller's tests, so that is
// tripled, and the first build on a node also makes the build image and fills the cache volumes, which takes about 20 minutes more (a branch build measured 12.9 minutes, both smokes included, on a node shared with the controller's tests). The stage's finally removes by name what the build left, each with `|| true` (the
// script removes its own containers first; this is for a build that was stopped in the middle of it); the cache volumes and the build image stay, they are what makes the next build short. The finally first archives
// the logs a red smoke run left (the script copies them out of the stopped container into aim-appimage/smoke-logs-*): the logs of a red smoke are archived on the build page, and a green build has none (an empty archive is allowed).
//
// 'AppImage anywhere: x64' checks the programs inside on six Linux images with scripts/appimage-anywhere.mjs and then stashes the AppImage's folder for the stage that tests it on a desktop; the stash is made only when the check
// passed. The check builds its own program with the worker's bundler, so it needs the installed tree: it waits (quietly, inside its own bound) for the flag the controller's Install stage sets as its last step. A failed install
// stops this lane through failFast. Its bound is 15 minutes, the wait for the install and the pulls of the six images (each pulled by its digest and only when it is not here) included: the check itself took 18 seconds on six images
// that were already here (a branch build measured 1.5 minutes in all, with no image pulled), the pulls of a first run and a slow install are what the rest is for. Its finally removes what an aborted or timed-out check may have left, which the script's own
// clean-up had no time to remove: its containers and its volume, found by the name the script gives them (aim-anywhere-x64-<id>), each command ending in `|| true`. This node has one executor, so no other build is running on it and
// only this build's names can exist there: the filter cannot remove another build's container or volume.
//
// 'AppImage desktop: x64' starts the stashed AppImage the way a person does, on the Linux desktop agent (label linux-desktop: a real signed-in desktop with a panel's tray, a notification service and no Docker), and checks
// what a person sees there (scripts/desktop-check-linux.mjs: sixteen steps, each with its own bound, printing one line each: the last five prove that the AppImage updates itself). It asks for the agent through onAgentSoon: ten minutes to start there, 262 in all: 10 + 5 + 15 + 208 + 19 + 5 = 262 (the wait for the agent counts against the bound, so a full ten-minute
// wait still leaves the three bounds below, the wait for the turn on the shared host and the clean-up: the outer timeout never cuts the check before the check's own bound speaks). It deletes the workspace, checks out the commit that was built (and fails when the checkout is another), runs the ONE install on that
// agent with no scripts (the check needs the installed tree for the app's own helpers; nothing is compiled or fetched), unstashes the AppImage and runs the check, which takes its turn on the shared host first (onHostTurn: this agent and the Windows desktop agent are two VMs on one small PC, so the check and the Windows lane's app smoke and install check take turns, because the Windows lane's copy of the app beside this check's quit loaded the shared disk and kept the web from ending in its kill delay). It waits at most 208 minutes for the turn: the Windows lane's longest turn, the install check's 207, and a minute; a wait meets one turn at most: the one that is running when it starts to wait, because the one that has waited longest goes next: this check, which waits through the Windows lane's app smoke, runs before its app build, and a stage that asks the moment the turn is free does not get ahead of one that has been waiting. The check's own bound sits inside the turn, so it measures the work alone, and the checkout, the install and the clean-up take no turn. The stage's own bounds are the checkout's 5 minutes, the
// install's 15 and the check's 19 (the minutes the script's own table of bounds needs, CHECK_MINUTES in scripts/desktop-check-linux.mjs, the worst case of its sixteen steps and a minute); the clean-up sits outside them. The stage's finally runs the script's --clean-up with its status read: the desktop is shared state, so a process or a mount left after a PASSING check fails the stage,
// and one left after a failed check is only said, never hiding the first failure. The check keeps its record of what it started in the SESSION's runtime folder, not in the workspace: when a build's agent dies mid-check, the next build's workspace delete
// does not hide it. That build's first step fails naming the leftovers (ending none), its clean-up ends them from the record, and the build after that starts clean. The stage runs after the flag below is cleared: the analysis never waits for another machine. A branch build measured the checkout at 0.24 minutes, the install at 1.2 (the agent's store was warm: a cold one downloads about 760 packages, so both bounds stay) and the check at 33 seconds for its first eleven steps, the whole stage at about 2 minutes. The five update steps have bounds that two platform builds measured (each plus a third, with a floor of thirty seconds and room for the waits inside the step; the table is in scripts/desktop-check-linux.mjs).
//
// The flag `appImageRunning` is true from before the build starts until the build and the check on this node have ended: after the check and its stash, and in a finally that also runs on a failure or an abort. The controller's SonarQube
// Analysis stage waits for it to clear, so neither the build container nor the check's containers ever run beside the scanner on this node. The two waits cannot hold each other (they cannot deadlock): the check waits
// for the install flag, which the controller's Install stage sets as its first stage's last step, long before its analysis stage starts waiting for this flag; the lane waits for nothing else of the controller.
//
// The lane CATCHES its own failure as the platforms' lane does: it is kept in `appImageFailure` and thrown after the join (a failed controller stage stops the lane through failFast, and its own failure does not stop the controller's
// tests); a red marker stage shows it in the stage view.
def appImageStages() {
    try {
        def name = "aim-appimage-x64-${env.BUILD_NUMBER}"
        try {
            appImageRunning = true
            stage('AppImage: x64') {
                // what an earlier build left when it died with the controller: its containers, then its smoke images (names carry the build number, the node has one executor, and no other job uses these names)
                sh 'docker ps -aq --filter name=aim-appimage-x64- | xargs -r docker rm -f || true'
                sh 'docker image ls -q --filter "reference=aim-appimage-smoke:aim-appimage-x64-*" | xargs -r docker image rm -f || true'
                try {
                    stageTimeout('AppImage: x64', 45) {
                        sh "node scripts/appimage-build.mjs --arch x64 --version ${version} --out aim-appimage --memory 3g --name ${name}"
                    }
                } finally {
                    archiveSmokeLogs('aim-appimage/smoke-logs-*/**')
                    sh "docker rm -f ${name}-smoke-on || true"
                    sh "docker rm -f ${name}-smoke-off || true"
                    sh "docker rm -f ${name}-copy || true"
                    sh "docker image rm -f aim-appimage-smoke:${name} || true"
                    sh "docker rm -f ${name} || true"
                }
            }
            stage('AppImage anywhere: x64') {
                try {
                    stageTimeout('AppImage anywhere: x64', 15) {
                        waitUntil(quiet: true) { dependenciesInstalled }
                        sh 'node scripts/appimage-anywhere.mjs --appimage aim-appimage/*.AppImage --arch x64 --pull'
                        withEnv(["VERSION=${version}", 'ARCH=x64']) {
                            sh 'node scripts/ci-desktop.mjs record-appimage'
                        }
                        stash name: 'aim-appimage-x64', includes: 'aim-appimage/*'
                    }
                } finally {
                    sh 'docker ps -aq --filter name=aim-anywhere-x64- | xargs -r docker rm -f || true'
                    sh 'docker volume ls -q --filter name=aim-anywhere-x64- | xargs -r docker volume rm -f || true'
                }
            }
        } finally {
            appImageRunning = false
        }
        // the stashed AppImage, started on a real signed-in Linux desktop: after the flag is cleared (the analysis never waits for another machine), inside the outer try (its failure is the lane's)
        def commit = scmVars.GIT_COMMIT
        onAgentSoon('linux-desktop', 10, 262) {
            stage('AppImage desktop: x64') {
                def checkStarted = false
                def checkPassed = false
                try {
                    stageTimeout('AppImage desktop: x64 checkout', 5) {
                        deleteDir()
                        def got = checkout scm
                        if (got.GIT_COMMIT != commit) {
                            error "linux-desktop checked out ${got.GIT_COMMIT}, not the built commit ${commit}"
                        }
                    }
                    stageTimeout('AppImage desktop: x64 install', 15) {
                        withEnv(['COREPACK_ENABLE_DOWNLOAD_PROMPT=0', 'CI=true', 'CYPRESS_INSTALL_BINARY=0']) {
                            sh 'corepack pnpm install --frozen-lockfile --ignore-scripts'
                        }
                    }
                    unstash 'aim-appimage-x64'
                    // the check takes its turn on the shared host (see onHostTurn); only the check does, not the checkout, the install, the unstash or the clean-up. It counts as started once it has the turn: a wait that failed has nothing to clean up
                    onHostTurn('the Linux desktop check', 208) {
                        checkStarted = true
                        stageTimeout('AppImage desktop: x64 check', 19) {
                            sh 'node scripts/desktop-check-linux.mjs --appimage aim-appimage/*.AppImage'
                        }
                    }
                    checkPassed = true
                } finally {
                    if (checkStarted) {
                        // the desktop is shared state: whatever the check started and did not end is ended by its record. A leftover after a passing check fails the stage; after a failed check it is only said, so the first failure stays the one that is shown
                        def left = sh(returnStatus: true, script: 'node scripts/desktop-check-linux.mjs --clean-up')
                        if (left != 0) {
                            if (checkPassed) {
                                error "the check passed but the clean-up exited ${left}: it ended something the check left on the desktop, or could not tell what is left (its lines above say which)"
                            }
                            echo "the clean-up after the failed check exited ${left}: it ended something the check left, or could not tell what is left (its lines above say which; the check's own failure is above too)"
                        }
                    }
                }
            }
        }
        appImagesStashed << 'x64'
    } catch (e) {
        echo "the x64 AppImage lane (built, checked on six images, started on the desktop): the lane ended early: ${e}"
        appImageFailure = e
        // show it in the stage view: this lane ends normally, so a red marker stage says it (buildResult 'SUCCESS' never changes the build result)
        stage('x64 AppImage lane failed') {
            catchError(buildResult: 'SUCCESS', stageResult: 'FAILURE') {
                error "the x64 AppImage lane (built, checked on six images, started on the desktop) did not finish: ${e}"
            }
        }
    }
}

// The Windows app lane, run BESIDE the controller's stages and the arm64 image when this build makes platform work (platformsNow) and by no other. ONE node block
// on `windows-desktop` (the smoke needs the real desktop; one executor, 2 cores, 6 GB, so nothing else runs beside it there): the workspace and what `tools:fetch` put in it serve every step. It is
// asked for through onAgentSoon, ten minutes to START there, then 677 for the work (the wait for the node, the waits for a turn on the shared host and the gaps between the stages count against it): the steps' own bounds add up to 602, and with three waits of 20 minutes for a turn (below), the ten minutes to wait for the node and five for the gaps, 602 + 3 x 20 + 10 + 5 = 677, the lane's total (an install, the tools' downloads, the Windows tests, the app's
// smoke and the packager's build are each given what 2 cores need and no more), so a hung step is the one that is reported. Every step is its own stage and a step that fails
// stops the lane: the stages after it never start, so the stage view does not show them at all. The app stages (the stamp, the smoke, the build, the collect of the installer, the zip and their update file) run first, right after tools:fetch, so the smoke is reached in minutes; the stamp is UNDONE (unstamp: the manifests go back to
// what the checkout holds, byte for byte) before the four test stages, because scripts/workspace-packages.test.mjs requires every manifest to carry the root's 1.N.0: no test runs on a stamped
// tree. The lane counts as done (desktopStashed) only after its LAST stage (the hand-over: the stash, made only when everything before it passed) and the clean-up, so a failure anywhere leaves the build exactly as any failed lane does:
// the stash is read by one stage only (Windows app ready), which asks for desktopStashed.
//
// The lane's app smoke (preflight:app), its app build (build:desktop) and its install check each take a turn on the shared host (onHostTurn): this agent and the Linux desktop agent are two VMs on one small PC, so the Windows lane's copy of
// the app beside the Linux desktop check's quit loaded the shared disk and kept the web from ending in its kill delay, and the two take turns now. Each waits at most 20 minutes for the Linux check's turn (its bound, 19, and a minute), and a wait of the lane's
// meets one turn at most: the one that is running when it starts to wait. The one that has waited longest goes next, so the Linux check, which waits through the app smoke, runs before the app build (whose first minute loads the disk as much as the copy did): a stage that asks the moment the turn is free does not get ahead of one that has been waiting. The stage's own bound sits inside its turn, so it measures the work alone. The three waits are in the lane's 677 above.
//
// The lane ends normally with its failure kept in `desktopFailure` (thrown after the join, as the arm64 lane's is: a controller stage that fails stops it through failFast, and its own
// failure does not stop the controller's tests). The LAST thing it does, whatever happened, is the clean-up of the shared desktop (scripts/ci-desktop.mjs clean): what is still running from this
// workspace is reported by name and pid and ended, so the next build does not inherit it, and that is a failure of the lane: the lane fails and the build description says so.
// "Whatever happened" does not cover the lane's own expiry: when onAgent's bound (the sum of the stage bounds is below it, so this is rare) is what ended the lane, Jenkins gives the body about a minute more and then
// fails the block (a reading of the timeout step, not seen in a build), so a slow clean-up can be cut and the next build inherit the desktop.
def desktopStages() {
    try {
        def commit = scmVars.GIT_COMMIT
        onAgentSoon('windows-desktop', 10, 677) {
            def leftover = null
            // what the agent's pnpm needs to run unattended; VERSION and the rest of imageEnv are given only to the steps that make the artifacts, never to the tests
            def laneEnv = ['COREPACK_ENABLE_DOWNLOAD_PROMPT=0', 'CI=true', 'CYPRESS_INSTALL_BINARY=0']
            try {
                withEnv(laneEnv) {
                    stage('Windows app: free the workspace') {
                        // Before the checkout deletes the workspace: whatever still holds it is ended by exact pid and what is in it is deleted (scripts/ci-holders.mjs, unstashed from the controller: the workspace may hold an older copy of the repository, or none).
                        // A packaging step cut off by the end of its stage left the packager's 7za, run from the packager's cache, writing dist/desktop/*.zip, and the next build's checkout failed with "Unable to delete ... Tried 3 times".
                        // A holder is ended with the processes it started, deepest first, each by its exact pid; what is held by a current folder is read from the process's own memory. It tries again for four minutes from its start (at least one more time after a first pass that failed) and never works longer than 13, and then fails naming what still holds the workspace. 15: the delete of the install's files (about a hundred thousand) takes minutes on this agent, the 13 minutes at most, and two over.
                        // AIM_CI_GUARD=lane is the opt-in the script requires beside the JENKINS_URL and WORKSPACE Jenkins sets: it deletes the contents of the folder it runs in
                        stageTimeout('Windows app: free the workspace', 15) {
                            unstash 'aim-ci-guard'
                            withEnv(['AIM_CI_GUARD=lane']) {
                                bat 'node scripts/ci-holders.mjs free'
                            }
                        }
                    }
                    stage('Windows app: checkout') {
                        stageTimeout('Windows app: checkout', 10) {
                            // the stage before this one emptied the workspace, but its own cmd.exe (the bat step's wrapper, which has the workspace as its current folder) may still be going out when this starts:
                            // three tries, five seconds apart, then the failure is thrown as it always was. An abort or an expired bound is never retried (FlowInterruptedException)
                            def deleted = false
                            for (int attempt = 1; attempt <= 3 && !deleted; attempt++) {
                                try {
                                    deleteDir()
                                    deleted = true
                                } catch (deleteError) {
                                    if (deleteError instanceof org.jenkinsci.plugins.workflow.steps.FlowInterruptedException || attempt == 3) {
                                        throw deleteError
                                    }
                                    echo "the workspace could not be deleted yet (try ${attempt} of 3): ${deleteError}"
                                    sleep time: 5, unit: 'SECONDS'
                                }
                            }
                            def got = checkout scm
                            if (got.GIT_COMMIT != commit) {
                                error "windows-desktop checked out ${got.GIT_COMMIT}, not the built commit ${commit}"
                            }
                            // the crash dialogs already open on this shared desktop, so the clean-up does not charge an old one to this lane
                            bat 'node scripts/ci-desktop.mjs baseline'
                        }
                    }
                    stage('Windows app: install') {
                        stageTimeout('Windows app: install', 20) {
                            bat 'corepack pnpm install --frozen-lockfile'
                        }
                    }
                    stage('Windows app: tools:fetch') {
                        // the Windows tools and AIM's own Node: Jenkins may download them
                        stageTimeout('Windows app: tools:fetch', 20) {
                            bat 'corepack pnpm tools:fetch'
                        }
                    }
                    withEnv(["VERSION=${version}"]) {
                        stage('Windows app: version') {
                            // VERSION is set around this step: the number the Version stage decided, put into every manifest so the web bundle, the app and the artifacts' names carry it
                            stageTimeout('Windows app: version', 2) {
                                bat 'node scripts/ci-desktop.mjs stamp'
                            }
                        }
                        stage('Windows app: preflight:app') {
                            // This smoke takes its turn on the shared host (onHostTurn), and waits at most 20 minutes for it: the Linux desktop check's bound (19) and a minute. The copy of the unpacked app it makes, beside the Linux check's quit, loaded the shared disk and kept the web from ending in the kill delay
                            // the app's smoke, on the real desktop: it builds the unpacked app itself and may fetch what the packager needs. 45: it takes 2.7 minutes on the development PC, and it passed in 19.7 minutes on this agent (2026-11-27)
                            // (measured: about 2.5 times slower for sequential work, 8 to 10 times for parallel work), about seven starts of the app and the first fetch of Electron's zip and the builder's programs
                            onHostTurn("the Windows app lane's preflight:app", 20) {
                                stageTimeout('Windows app: preflight:app', 45) {
                                    bat 'corepack pnpm preflight:app --fetch'
                                }
                            }
                        }
                        stage('Windows app: build:desktop') {
                            // 60: a 7z payload at -mx=9 and a zip at -mx=7 of about 1.1 GB in 11,000 files take about 6 minutes on the development PC; this agent has two slower cores and a virus scanner that reads every file, and the stage took about 37 minutes on it (2026-11-27), with the installer
                            // The app build takes its turn on the shared host too (onHostTurn), and waits at most 20 minutes for it: the Linux desktop check's bound (19) and a minute. Its first minutes (the 7z payload) load the shared disk as much as the smoke's copy did, so the Linux check, which has waited through the smoke, goes before it
                            onHostTurn("the Windows app lane's build:desktop", 20) {
                                stageTimeout('Windows app: build:desktop', 60) {
                                    bat 'corepack pnpm build:desktop --fetch'
                                }
                            }
                        }
                        stage('Windows app: install check') {
                            // The installer just made is run on this desktop, its pages driven with AutoHotkey, what it did judged and everything removed again (scripts/install-check.mjs; a red check fails the build, so a release never carries an installer the check refused).
                            // 207: the worst case of the script's own waits, from its one table of bounds (BOUNDS and PHASE_SECONDS in scripts/install-check.mjs): the removal of what an earlier check left 9 minutes, the /allusers refusal 5, a new install 35.3
                            // (a 1010 second wait for the files, AIM's first start 3, its quit 2.5, two minutes for another AIM installer to end before it starts and two for its own process to end after its window closed), the upgrade 31.9 (a 1210 second wait: the old version's uninstaller runs first; two minutes for any other installer of AIM to end before it starts and two for its own process to end after), the silent update 62.6 (a driven install first, as the upgrade's, then AIM started with the loopback feed: two minutes for it to say its update is ready, 60 seconds for it to stop, 15 for the installer it starts to appear, a 1210 second wait for that silent install, and the end of the window watch, up to three minutes), the restart update 39.7 (the same waits again with AIM restarting to install, and 15 seconds for the installer to bring AIM back, the first start's wait for its page to answer, then AIM quit), the uninstall 11 (two minutes for another AIM installer to end before it starts and two for its own copy to end after) and a clean-up that has to quit AIM and uninstall 11 (the window dumps of at most a minute each are in them): 205.4 minutes,
                            // and a minute over, rounded up. The stage must outlast them, or its expiry would end the clean-up too (and then the first stage of the finally, install check clean, does it). The long waits have twice the largest whole time measured on this desktop, up to the next ten seconds: a whole new-install drive took 436.5 to 500.3 seconds, the installer an update starts 518.5 to 600.8 seconds, AIM ended by itself 7.2 to 29.3 seconds after its update was ready, and AIM said its update was ready 26.8 to 59.1 seconds after it started. The largest time and a third left too little room: the slowest build's three driven installs took 500.3, 583.2 and 583.5 seconds against bounds then of 670 and 770 seconds, on a quiet host, and an install is the agent's two cores at work for ten minutes, so anything else that runs there stretches it. A bound here only has to catch an installer that hangs, and twice the largest time still does. AIM was back 1.5 seconds after the installer ended.
                            // AIM_INSTALL_CHECK=lane is the opt-in the script requires beside the JENKINS_URL and NODE_NAME Jenkins sets: it uninstalls AIM and removes its data
                            // The check takes its turn on the shared host too (onHostTurn), and waits at most 20 minutes for it: the Linux desktop check's bound (19) and a minute. Its own bound (207) sits inside the turn, so it still measures the work alone
                            onHostTurn("the Windows app lane's install check", 20) {
                                stageTimeout('Windows app: install check', 207) {
                                    withEnv(['AIM_INSTALL_CHECK=lane']) {
                                        bat 'node scripts/install-check.mjs'
                                    }
                                }
                            }
                        }
                        stage('Windows app: collect') {
                            // the installer, the zip and latest.yml (checked against the installer), alone, into aim-desktop/ with a record of their size and hash (the release's number is VERSION, set around this step); they are stashed by the last stage of the lane
                            stageTimeout('Windows app: collect', 5) {
                                bat 'node scripts/ci-desktop.mjs collect'
                            }
                        }
                    }
                    stage('Windows app: version back') {
                        // the manifests the stamp wrote go back to what the checkout holds (it fails naming a manifest that still differs): the four test stages below run on the tree's own version, as they always did
                        stageTimeout('Windows app: version back', 2) {
                            bat 'node scripts/ci-desktop.mjs unstamp'
                        }
                    }
                    stage('Windows app: test:scripts') {
                        // 30: it took about 14.5 minutes when measured (a mostly sequential stage runs about 2.5 times slower on this agent than on the development PC), and has more tests since
                        stageTimeout('Windows app: test:scripts', 30) {
                            bat 'corepack pnpm test:scripts'
                        }
                    }
                    stage('Windows app: test:ci:lane') {
                        // without coverage (the controller's test:ci feeds SonarQube) and with two workers (the agent has 2 cores): the first full run with coverage and one worker used 40 minutes for 332 of about 388 files
                        stageTimeout('Windows app: test:ci:lane', 75) {
                            bat 'corepack pnpm test:ci:lane'
                        }
                    }
                    stage('Windows app: preflight:native') {
                        stageTimeout('Windows app: preflight:native', 20) {
                            bat 'corepack pnpm preflight:native'
                        }
                    }
                    stage('Windows app: preflight:lane:native') {
                        stageTimeout('Windows app: preflight:lane:native', 30) {
                            bat 'corepack pnpm preflight:lane:native'
                        }
                    }
                    stage('Windows app: hand over') {
                        // the stash alone, LAST: several hundred megabytes go to the controller only when every stage before it passed, and not while the controller may still be in its SonarQube analysis (its memory is shared with that server). What the controller unstashes, checks before the tag and archives after it
                        // 45: the controller measured the link from this agent at 0.73 MB/s (a 100 MB stash took 136 s), so the 680 MB of the installer and the zip need about 15.5 minutes, and 15 ran out.
                        // The stage says what it hands over before the stash and how long it took and at what rate after it, so every platform build measures the link. The two lines are printed by scripts/ci-desktop.mjs
                        // (the record's sizes; the sandbox refuses a JSON parser, and the Groovy here is a clock and a subtraction), are information only, and a failure to print one never fails the hand-over:
                        // each command asks for its exit status (no catch: a catch would also swallow an abort, or the bound expiring during the command) and a non-zero one is only echoed. The stash itself is in no catch; when it runs out of its bound the finally says how long it had run
                        stageTimeout('Windows app: hand over', 45) {
                            def sizeStatus = bat(returnStatus: true, script: 'node scripts/ci-desktop.mjs handover-size')
                            if (sizeStatus != 0) {
                                echo "hand over: the size line could not be printed (exit ${sizeStatus})"
                            }
                            def stashStarted = System.currentTimeMillis()
                            def stashed = false
                            try {
                                stash name: 'aim-desktop', includes: 'aim-desktop/*,aim-desktop-record.json'
                                stashed = true
                            } finally {
                                if (!stashed) {
                                    echo "hand over: the stash ran ${System.currentTimeMillis() - stashStarted} ms and did not finish"
                                }
                            }
                            def rateStatus = bat(returnStatus: true, script: "node scripts/ci-desktop.mjs handover-rate ${System.currentTimeMillis() - stashStarted}")
                            if (rateStatus != 0) {
                                echo "hand over: the rate line could not be printed (exit ${rateStatus})"
                            }
                        }
                    }
                }
            } finally {
                try {
                    stage('Windows app: install check clean') {
                        // It runs FIRST in the finally, so a leftover AIM's windows are gone before ci-desktop judges the desktop, and in its own try, so that a failure of the clean-up that follows can never skip it and a failure of this one never skips that. A stage that ended before its own clean-up (its expiry, an abort, a killed node) leaves AIM, which "Run AIM" started through the shell, and its install, Run entry and data folder: this ends them (scripts/install-check.mjs --clean,
                        // from the state the check kept; nothing to do when none is there). 11: the closing of the windows and the removal of an install, 10 minutes of waits, and a minute over
                        stageTimeout('Windows app: install check clean', 11) {
                            if (fileExists('scripts/install-check.mjs')) {
                                withEnv(['AIM_INSTALL_CHECK=lane']) {
                                    def cleanStatus = bat(returnStatus: true, script: 'node scripts/install-check.mjs --clean')
                                    if (cleanStatus != 0) {
                                        leftover = "the Windows app's install check left AIM, its install, its start entry or its data folder on the shared desktop's user (exit ${cleanStatus}); the console says what could not be removed. That is a failure of the lane"
                                        currentBuild.description = leftover
                                    }
                                }
                            } else {
                                echo 'nothing was checked out on the Windows agent, so no install check can have left anything'
                            }
                        }
                    }
                } catch (cleanError) {
                    leftover = "the Windows app's install check clean-up itself failed (${cleanError}): AIM, its install, its start entry or its data folder may still be on the shared desktop's user. That is a failure of the lane"
                    currentBuild.description = leftover
                }
                stage('Windows app: leave the desktop clean') {
                    stageTimeout('Windows app: leave the desktop clean', 5) {
                        if (fileExists('scripts/ci-desktop.mjs')) {
                            def status = bat(returnStatus: true, script: 'node scripts/ci-desktop.mjs clean')
                            if (status == 1) {
                                leftover = "the Windows app left the shared desktop dirty: a process of the built app was still running (ended by the clean-up, or it could not be ended), or a system dialog (Windows' firewall question, 'Windows Security') came up that was not there when the lane began (left as it is: its answer is the owner's); the console names it. That is a failure of the lane"
                                currentBuild.description = leftover
                            } else if (status != 0) {
                                leftover = "the Windows agent's clean-up could not tell whether the shared desktop is clean (exit ${status}: it could not run or could not read the process list or the window list); see the console. This is not a finding about the smoke"
                                currentBuild.description = leftover
                            }
                        } else {
                            echo 'nothing was checked out on the Windows agent, so nothing of this workspace can be running'
                        }
                    }
                }
                // Last: the shared desktop's clean-ups above come first, and an abort during this step cannot skip them. The logs and the shell files a red app check kept on this agent (the next build's first stage deletes them) are put on the build page.
                archiveSmokeLogs('dist/desktop-smoke-logs/**')
            }
            if (leftover != null) {
                error leftover
            }
            desktopStashed = true
        }
    } catch (e) {
        echo "the Windows app: the build ended early: ${e}"
        desktopFailure = e
        // show it in the stage view: this lane ends normally, so a red marker stage says it (buildResult 'SUCCESS' never changes the build result)
        stage('Windows app failed') {
            catchError(buildResult: 'SUCCESS', stageResult: 'FAILURE') {
                error "the Windows app did not get built: ${e}"
            }
        }
    }
}

// The controller's own stages, from Install to the quality gate: run alone for a build with no platform images, and beside the platforms' build for one that has them (below).
def controllerStages() {
    // the image object docker.build returns: kept only so that the Build image line keeps its form; nothing reads it
    def app
    stage('Install') {
        // pnpm via corepack, pinned by the `packageManager` field in package.json.
        // --frozen-lockfile: reproducible, matches the Dockerfile's deps stage.
        sh 'corepack enable && corepack prepare --activate'
        sh 'pnpm install --frozen-lockfile'
        sh 'pnpm --filter @aim/web exec cypress install'   // idempotent; fails loudly if the download is blocked
        dependenciesInstalled = true   // the last step: the x64 AppImage's check, beside this lane, waits for it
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
        // suite starts, and scripts/junit-skips.mjs --lane fails the run when a suite skipped a case it should have run. The
        // tree goes in over stdin and the report comes back on its stdout (the container runs with --rm), so no bind mount needs a host path on this DooD agent and no stopped container waits for another build's prune.
        // The stage binds no loop device, so it takes no loop lock. The lane runs TWO passes in the one container: the first on the image's own tools, found on PATH,
        // the second on the tools tools:fetch put into the image (/opt/aim-tools/linux-<arch>: the floor check, the resolver asked with PATH empty, the same suites on the fetched copies),
        // each with its own report (published by the next stage). The image is built once per hash and kept: its build fetches the manifest's Linux tools (about 300 MB, 110 requests), so
        // the first build after a change to the manifest or to a script of the fetch is the long one; the 60 minutes cover it with both passes (an estimate, not a measurement: the first real build says).
        timeout(time: 60, unit: 'MINUTES') {
            runGated('node scripts/preflight-lane.mjs')
        }
    }

    stage('Report Real-Tool Tests') {
        junit testResults: 'results/vitest-lane/test-results.xml,results/vitest-lane-bundled/test-results.xml', skipPublishingChecks: true, allowEmptyResults: true
        stopIfFailed('Real-tool tests')
    }

    stage('Run Loop Tests') {
        // The Linux loop-image suite (apps/worker/src/sources/block.loop.test.ts): exFAT, FAT32
        // and NTFS images through the worker's real lsblk → blkid → mount -o ro path, as root in a
        // privileged throwaway container (scripts/preflight-loop.mjs, as `corepack pnpm
        // preflight:loop` locally). This agent is a DooD container, so sudo here would give neither
        // CAP_SYS_ADMIN nor /dev/loop-control. The owner turns it on with the global AIM_ALLOW_LOOP.
        //
        // A skipped loop stage on a releasing branch makes the build UNSTABLE (and the Release stage then pushes nothing): a host
        // that dropped the global, or a kernel that lost a driver, must not read as a green build. The same for a case the suite
        // skipped itself (HFS+ without mkfs.hfsplus or a driver), read from its JUnit report.
        def loopSkipped = null    // why the loop suite did not cover everything, or null
        if (env.AIM_ALLOW_LOOP == '1') {
            // AIM_LOOP_SKIP is a developer machine's opt-out for a kernel without a driver, never CI's:
            // cleared here, and the script refuses it on CI anyway. The suite attaches loop devices, so it holds the loop host
            // lock (scripts/with-loop-lock.sh: a flock on a file under JENKINS_HOME, shared with Jenkinsfile.nightly's loop lane).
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
        app = docker.build(env.APP_IMAGE, "--build-arg APP_VERSION=${version} --build-arg NEXT_PUBLIC_APP_VERSION=${version} --label org.opencontainers.image.revision=${scmVars?.GIT_COMMIT ?: 'unknown'} --label org.opencontainers.image.version=${version} --label org.opencontainers.image.source=https://github.com/hotdog-Studio/aim --label org.opencontainers.image.licenses=MIT .")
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
        // Sequential, one stack at a time, same reasoning as the other E2E lanes.
        //
        // The agent is a container with the host's Docker socket (DooD): compose bind sources
        // must be HOST paths (AIM_E2E_ROOT from scripts/ci-host-path.sh), and a port published
        // on the host's loopback is out of the agent's reach, so docker-compose.e2e.ci.yml joins
        // the stack to the agent's `nginx_net` and the smoke and Cypress dial it by this executor's
        // alias there. A build (2026-10-30) failed on exactly this: healthy stack, ECONNREFUSED.
        env.AIM_E2E_ROOT = sh(returnStdout: true, script: 'bash scripts/ci-host-path.sh').trim()
        echo "e2e bind sources under ${env.AIM_E2E_ROOT}, stack ${env.AIM_E2E_ALIAS}"
        def stackUrl = "http://${env.AIM_E2E_ALIAS}:8000"
        // The stack mounts test/fixtures/cards: made here rather than left to the Vitest
        // worker project's globalSetup (a no-op when they exist).
        sh 'node scripts/make-fixture-cards.mjs'
        sh "${e2eCompose} down -v --remove-orphans || true"
        // The stack's /drop (flow 9; read-write here for the After import lane case, read-only by default in
        // production), which the Cypress tasks write as this user: made
        // here, before `up`, since Docker would make a missing bind source owned by root.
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
        // Never beside the x64 AppImage lane: this node also runs the analysis server, and the build container's (or the check's) memory next to the scanner's has no room. The lane sets the flag before its build and clears
        // it in a finally when it ends. Only a build that has the lane (platformsNow) waits: any other build goes straight to the scan, exactly as before. The wait has the lane's own bound, the two stages' together (45 + 15 = 60 minutes: it cannot outlast the lane it waits for)
        // and counts nothing of the scan. It cannot deadlock with the lane's wait for the install: that flag is set by the Install stage, the first of this function.
        if (platformsNow) {
            def waitStarted = System.currentTimeMillis()
            stageTimeout('SonarQube Analysis: wait for the AppImage lane', 60) {
                waitUntil(quiet: true) { !appImageRunning }
            }
            echo "SonarQube Analysis waited ${System.currentTimeMillis() - waitStarted} ms for the AppImage lane to end"
        }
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

// The platform image's build, run BESIDE the controller's stages above when this build makes it (platformsNow) and by no other. The arm64 image is built and
// started on `linux-arm64`; nothing is pushed here, and the image stays on its agent until the Push stage, after the quality gate and the tag. No test lane runs on an agent.
// A check container left by an earlier aborted build is swept at the start of the agent's work. The agent is asked for through onAgentSoon: ten minutes to START the work
// there (offline, or busy with another build: a `main` build and a branch build that asked for the platform image queue for the same executor, and the second fails here after
// ten minutes, saying which agent did not answer), then the bound on the work itself (the wait for the node counts against it).
//
// The same agent then makes the arm64 AppImage, in two stages after the image. 'AppImage: arm64' sweeps what an earlier build left behind when it died with the agent (its containers and smoke images, and its check's containers and volume, by name filter: the board's disk is small),
// trims Docker's build cache to its most recently used 3 GB (the board's one disk holds the system, Docker's data and the workspace together: the trim is the only prune an agent runs, and it removes no container or volume, and no image),
// then builds it with scripts/appimage-build.mjs under a 2500 MB cap, starting it headless (the first start only). Before it starts anything the script removes the board's older build images (--remove-older-images: by tag, only the build images of this
// architecture other than the one it uses, never a prune, never forced: a change to the build image's inputs makes another tag and nothing else removes the old one, and the board's disk would keep them all, so the Jenkinsfile never names the build image).
// It then fails at once with one line when the workspace's disk has too little free space, and the floor follows what is cached: --min-free 10g, 10 GB when the build image has to be made, and --min-free-cached 9g, 9 GB when it is here
// (a build that finds its image does not make it, and needs about 4 GB less: about 8 GB above its start for the build container's tree, its committed image, the smoke container and the copied AppImage; the line says which floor applied and why).
// The 3 GB trim and the floors are measured: a branch build's trim reclaimed 7.96 GB the first time and 1.33 GB the next, when the build image and the cache volumes had stayed on the board and the disk had 9.6 GB free, which a floor of 10 GB for every build refused. The build passed under the 2500 MB cap (the board has no peak-memory file, so the script's line says unknown). 'AppImage anywhere: arm64' installs the tree once with no scripts (the check's host side needs it), checks the programs on three
// arm64 images, and stashes the AppImage's folder only after the check passed. The lane's bound is the sum of its three: the image's 120 minutes (the bound for a cold image build, older than the AppImage work: a branch build found its layers cached and took 3.8), 82 for the build and 15 for the check. A branch build measured the build at 28.2 minutes
// (3 for the build image from cached layers, 14.2 for the packaging, 6.8 and 3.4 for the two smokes): the measured time plus a third is 38, and 44 more are the cost of a cold run that the measured one did not pay (the x64 build's 20-minute first-run allowance, times 2.19, how much slower the board was than the controller in the same build, for a build
// image that a change to its inputs rebuilds). It measured the check at 8.6 minutes (a cold install of 554 packages, no image pulled, a stash of 415 MB in 2.3): the measured time plus a third is 12, and 3 more cover the pulls of the three images, which that build did not need. The lane took 41.3 minutes in that build. The build image and the cache volumes stay on the agent: they are what makes the next build short. The lane has no catch of its own
// inside: the two AppImage stages end in a finally that removes what they made by name (the image stage is cleaned by the catch below and cleanPlatformImages), and that one catch keeps the failure. The build stage's finally also archives the logs a red smoke left in aim-appimage/smoke-logs-*:
// the logs of a red smoke are archived on the build page (the board's smoke has no other record: nothing of its run is kept on the board), and a green build has none, so an empty archive is allowed.
//
// It CATCHES its own failure and ends normally, with the error kept in `platformFailure`: the top-level parallel's failFast then stops the platform build when a CONTROLLER stage
// fails, but a failed platform build does not stop the controller's tests (the build is thrown red after the join, before the Release stage). Either way what the agent made is
// removed right here by name (scripts/ci-images.mjs clean: the check container first, then the images, never a prune), for the platforms still listed as built.
def platformStages() {
    try {
        def commit = scmVars.GIT_COMMIT
        onAgentSoon('linux-arm64', 10, 217) {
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
            stage('AppImage: arm64') {
                def name = "aim-appimage-arm64-${env.BUILD_NUMBER}"
                // what an earlier build left when it died with the agent: its containers, then its smoke images
                sh 'docker ps -aq --filter name=aim-appimage-arm64- | xargs -r docker rm -f || true'
                sh 'docker image ls -q --filter "reference=aim-appimage-smoke:aim-appimage-arm64-*" | xargs -r docker image rm -f || true'
                // and what an earlier build's check left: its containers, then its volume
                sh 'docker ps -aq --filter name=aim-anywhere-arm64- | xargs -r docker rm -f || true'
                sh 'docker volume ls -q --filter name=aim-anywhere-arm64- | xargs -r docker volume rm -f || true'
                // the board's one disk holds the system, Docker's data and this workspace: trim the build cache (only it) to its most recently used 3 GB, which are the layers the image stage just used. No `|| true`: a trim that cannot run is seen at once. The older build images are removed by the script, before its check of the room (below)
                sh 'docker builder prune -f --max-used-space 3GB'
                try {
                    stageTimeout('AppImage: arm64', 82) {
                        sh "node scripts/appimage-build.mjs --arch arm64 --version ${version} --out aim-appimage --memory 2500m --name ${name} --headless-start --min-free 10g --min-free-cached 9g --remove-older-images"
                    }
                } finally {
                    archiveSmokeLogs('aim-appimage/smoke-logs-*/**')
                    sh "docker rm -f ${name}-smoke-off || true"
                    sh "docker rm -f ${name}-copy || true"
                    sh "docker image rm -f aim-appimage-smoke:${name} || true"
                    sh "docker rm -f ${name} || true"
                }
            }
            stage('AppImage anywhere: arm64') {
                try {
                    stageTimeout('AppImage anywhere: arm64', 15) {
                        withEnv(imageEnv) {
                            // the one install on this agent: no scripts, so nothing is compiled and no program is fetched
                            sh 'corepack pnpm install --frozen-lockfile --ignore-scripts'
                            sh 'node scripts/appimage-anywhere.mjs --appimage aim-appimage/*.AppImage --arch arm64 --pull'
                        }
                        withEnv(["VERSION=${version}", 'ARCH=arm64']) {
                            sh 'node scripts/ci-desktop.mjs record-appimage'
                        }
                        stash name: 'aim-appimage-arm64', includes: 'aim-appimage/*'
                        appImagesStashed << 'arm64'
                    }
                } finally {
                    sh 'docker ps -aq --filter name=aim-anywhere-arm64- | xargs -r docker rm -f || true'
                    sh 'docker volume ls -q --filter name=aim-anywhere-arm64- | xargs -r docker volume rm -f || true'
                }
            }
        }
    } catch (e) {
        echo "the arm64 lane (its image, then its AppImage): the build ended early: ${e}"
        platformFailure = e
        // an aborted or failed agent step never ran its own cleanup: remove its check container and images now, from here
        cleanPlatformImages(platformsBuilt, imageEnv)
        // show it in the stage view: this lane ends normally (the failure is thrown after the join), so a red marker stage says it. buildResult 'SUCCESS' never changes the build
        // result (a result is only ever made worse); the marker's own `error` is caught here, never thrown, so the failure semantics stay as they are.
        stage('arm64 lane failed') {
            catchError(buildResult: 'SUCCESS', stageResult: 'FAILURE') {
                error "the arm64 lane (its image, then its AppImage) did not get built: ${e}"
            }
        }
    }
}

// The platform work beside the controller's stages, or the controller's stages alone: the one top-level parallel, one lane per function above.
def runStages() {
    if (platformsNow) {
        // The platform images are made beside the tests, from right after the Version stage: the build of `main`, or one that asked. failFast: a failed controller stage stops them (and
        // `parallel` throws that failure); their own failure is carried in `platformFailure` and thrown after the join, so the tests' reports still publish.
        def lanes = ['controller': { controllerStages() }, 'platforms': { platformStages() }, 'appimage': { appImageStages() }, 'desktop': { desktopStages() }]
        lanes.failFast = true
        try {
            parallel lanes
        } catch (e) {
            echo "the controller's stages failed or the build was stopped; the platform builds were stopped with it: ${e}"
            cleanPlatformImages(platformsBuilt, imageEnv)
            throw e
        }
        if (platformFailure != null) {
            echo 'the arm64 lane (its image, then its AppImage) could not be built (the failure is above): no tag, no version is consumed'
            throw platformFailure
        }
        if (desktopFailure != null) {
            echo 'the Windows app could not be built (the failure is above): no tag, no version is consumed'
            throw desktopFailure
        }
        if (appImageFailure != null) {
            echo 'the x64 AppImage could not be built or checked (the failure is above): no tag, no version is consumed'
            throw appImageFailure
        }
    } else {
        controllerStages()
    }
}

// The three looks before the tag, in order: the arm64 agent, the Windows app's files, the two AppImages.
def readyStages() {
    stage('Platform agents ready') {
        // The last look before a version is consumed. The image was built up to two hours ago and is PUSHED only after the git tag
        // exists; an agent that went away in between (a build agent can be a small shared machine) would leave a tagged release without its image. So the agent is
        // asked once more, right before the tag: does Docker answer as the right engine, is the image this build made still there, and does the registry answer
        // (`scripts/ci-images.mjs ready`; the registry line is information, never a refusal: only an HTTP answer is expected, and the push is what proves it). It
        // runs only when the Release stage will tag with the platform image on (its start check passed: what the gate below asks again, and the build releases: a build that asked for the
        // platform image on a branch that does not release, or one that went UNSTABLE, has nothing to tag, and its image is removed in the Push stage). A failure here consumes no version.
        // Through onAgentSoon, so its bound holds here too: an agent that has not started its stage within 10 minutes (offline, or busy) fails the build before the tag, with 30 for the stage itself.
        if (platformsNow && platformImagesDone.contains('arm64') && releasesNow(scmVars, gitCred, version)) {
            onAgentSoon('linux-arm64', 10, 30) {
                stage('Ready: linux-arm64') {
                    deleteDir()
                    unstash 'aim-ci-images'
                    withEnv(imageEnv) {
                        sh 'node scripts/ci-images.mjs ready arm64'
                    }
                }
            }
        } else {
            echo 'no platform agent to check before the tag (this build made no platform image, or it does not release)'
        }
    }

    stage('Windows app ready') {
        // The last look at the Windows app before a version is consumed. The lane made the installer, the zip and their update file up to hours ago on another machine and stashed them; the controller unstashes
        // them HERE, before the tag, and `verify` checks them against the lane's record (the version in their names, exactly those three files, none empty, every size and hash, and the update file against the installer), so files that
        // did not make the trip consume no version, and the Release gate below asks for this stage's answer (desktopDone). It unstashes only for a build that will go on to release (green so far on a releasing branch), so a branch build that
        // asked for platform work and does not release moves no file; whatever is wrong with the files fails the build before the tag.
        if (platformsNow && desktopStashed && (currentBuild.result == null || currentBuild.result == 'SUCCESS') && releasingBranch(version)) {
            unstash 'aim-desktop'
            withEnv(["VERSION=${version}"]) {
                sh 'node scripts/ci-desktop.mjs verify'
            }
            desktopDone = true
        } else {
            echo 'no Windows app to check before the tag (this build made none, or it does not release)'
        }
    }

    stage('AppImages ready') {
        // The same last look at the two Linux AppImages and their update files. Each lane recorded its own two files (size and SHA-256, aim-appimage-<arch>-record.json, scripts/ci-desktop.mjs record-appimage) right before it stashed the folder: the x64 lane
        // on this node, the arm64 lane on its agent. The controller unstashes both HERE, before the tag, and `collect-appimages` checks each lane's two files against its own lane's record (the record is there, the version, the size and the hash agree) and each update file against its AppImage
        // and copies the four, and nothing else of the folder, into aim-desktop/ beside the Windows files, so that the one folder holds the seven files of the release. A lane that did not deliver, or a file that did not make the trip, consumes no version:
        // the Release gate below asks for this stage's answer (appImagesDone). Like the stage before it, it moves files only for a build that will go on to release (both lanes finished, green so far, on a releasing branch). Its bound is 20 minutes:
        // it unstashes about 0.9 GB that is already on the controller, hashes it twice and copies it, and a hang must fail the build before the tag.
        if (platformsNow && appImagesStashed.contains('x64') && appImagesStashed.contains('arm64') && (currentBuild.result == null || currentBuild.result == 'SUCCESS') && releasingBranch(version)) {
            stageTimeout('AppImages ready', 20) {
                unstash 'aim-appimage-x64'
                unstash 'aim-appimage-arm64'
                withEnv(["VERSION=${version}"]) {
                    sh 'node scripts/ci-desktop.mjs collect-appimages'
                }
                appImagesDone = ['x64', 'arm64']
            }
        } else {
            echo 'no AppImages to check before the tag (this build made none, or it does not release)'
        }
    }
}

// No deploy stage: AIM needs real USB devices (/dev, privileged), so it is not
// deployed from this controller. A green build of `main` or of the current sprint's
// `sprint-<N>/<name>` branch IS the release: the git tag first, then the image into the
// registry; the box with the card reader pulls
// <registry>/hotdogstudio/aim:<version> (docs/deploy.md).
def releaseStage() {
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
            // The rule that cannot drift from the platform build: a build that makes the platform images (platformsNow: main, or a branch build that asked, never with the kill
            // switch off) gets no tag and no version unless its arm64 image was built and started (scripts/ci-images.mjs gate fails naming the missing image;
            // 'off', which is every build with no platform images, never refuses).
            // The same rule for the app the platform work makes: a build that makes platform work gets no tag unless the lane's installer and zip came back and were checked
            // against its record by the stage before this one (desktopDone). The gate reads DESKTOP_APP and DESKTOP_APP_DONE; with the app off it asks nothing of it.
            // And for the two Linux AppImages: no tag unless both lanes' files were checked against their records (appImagesDone, from the AppImages ready stage). The gate reads APPIMAGES and APPIMAGES_DONE.
            withEnv(["DESKTOP_APP=${platformsNow ? 'on' : 'off'}", "DESKTOP_APP_DONE=${desktopDone ? 'yes' : ''}", "APPIMAGES=${platformsNow ? 'on' : 'off'}", "APPIMAGES_DONE=${appImagesDone.join(',')}"]) {
                def gateMode = platformsNow ? 'on' : 'off'
                withEnv(["PLATFORM_IMAGES=${gateMode}", "PLATFORM_IMAGES_DONE=${platformImagesDone.join(',')}"]) {
                    sh 'node scripts/ci-images.mjs gate'
                }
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
}

// The two deliveries after the tag, independent of each other: the desktop apps' archive and the arm64 image's push.
def archiveAndPushStages() {
    stage('Archive desktop apps') {
        // After the quality gate and the git tag, on the controller (the installers are kept on the Jenkins build page until GitHub releases exist): the seven files of the release (the Windows installer, zip and update file, which their lane delivered, and the two
        // Linux AppImages and their update files, which the stage AppImages ready gathered beside them), with a SHA256SUMS file made from the bytes that are here, are archived under aim-desktop/ ("Build Artifacts" of the build). Nothing is archived for a build that did not release. The build that
        // archived them is marked to be kept (the job's discarder keeps the artifacts of its five newest builds, and a release must not lose its installers to five later plain builds; an owner un-keeps it with
        // "Keep this build forever" on its page); a build that archived nothing is never marked. A kept release holds about 1.5 GB on the controller.
        // The two deliveries after the tag, this archive and the arm64 image's push, are independent: a failure here is kept (`archiveFailure`) and the push still runs; the stage after the push
        // tells what is missing in ONE line (RELEASE vN IS INCOMPLETE) with the repair, and fails the build.
        if (released && platformsNow) {
            try {
                withEnv(["VERSION=${version}"]) {
                    sh 'node scripts/ci-desktop.mjs sums'
                }
                archiveArtifacts artifacts: 'aim-desktop/*', allowEmptyArchive: false
                try {
                    currentBuild.keepLog = true
                } catch (keepError) {
                    echo "the archive is there, but this build could not be marked to be kept (${keepError}): mark it by hand with Keep this build forever, or five later builds will drop its installers"
                }
            } catch (e) {
                archiveFailure = e
                echo "the Windows installer, the zip, the two Linux AppImages, the three update files and SHA256SUMS were NOT archived (${e}); the arm64 image is still pushed, and the stage Release verdict says what is missing"
            }
        } else {
            echo 'no desktop apps to archive (this build made none, or it did not release: no tag, so nothing is archived)'
        }
    }

    stage('Push platform images') {
        // After the git tag and the amd64 images: the arm64 image built above, pushed by the agent that holds it as
        // :<version>-<suffix> (main also :latest-<suffix>), the tags scripts/ci-images.mjs names (no sha tag). It checks the
        // image's own platform first and removes what this build made afterwards. A rebuild of a tagged commit re-pushes both images.
        // The tag and the amd64 image exist by now, so a push that fails here (the agent went away, the registry refused or stalled, a bound ran out, the user aborted)
        // leaves a release with fewer than two images: `platformsPushed` says which, and the catch below keeps the failure: the stage Release verdict says so in the console and the build description, with the repair, together with the Windows app's archive if that failed too.
        if (released && platformsNow) {
            try {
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
                            // what this engine holds after the clean, to decide on a bounded builder prune (the build cache is not an image and stays)
                            sh 'docker system df || true'
                            platformsBuilt.remove('arm64')
                        }
                    }
                }
            } catch (e) {
                def notPushed = []
                for (def key : ['arm64']) {
                    if (!platformsPushed.contains(key)) { notPushed << key }
                }
                // kept, not thrown: the stage Release verdict tells what is missing, with the Windows app's archive if that failed too, in one text
                pushFailure = e
                pushNotPushed = notPushed
                echo "the platform image push did not finish (${e}); the stage Release verdict says what is missing and the repair"
            }
        } else {
            echo 'no platform images to push (this build made none, or it did not release: no tag, so nothing of them is pushed)'
            // built for a build that then did not release (a branch build that asked, an UNSTABLE build): nothing is pushed, so remove them now (a no-op when none were built)
            cleanPlatformImages(platformsBuilt, imageEnv)
        }
    }
}

def githubImagesStage() {
    stage('GitHub images') {
        // The images, public: a release of main also publishes its two images as ghcr.io/hotdog-studio/aim:<version> and :latest, each one tag for linux/amd64 and linux/arm64 (scripts/ci-ghcr.mjs says all of it; this
        // stage only calls it). `main` ONLY, and only for a build that released with the platform work: a sprint branch never publishes there, and the private registry keeps everything it has today. It runs after the
        // platform push (the arm64 image is in the private registry by now, and the controller's own amd64 image is still here: the Cleanup stage removes it) and before the GitHub release, so that the release notes name
        // the image only when it was published (`ghcrImage`, read by the stage after this one). When the arm64 push failed there is nothing to publish: the stage Release verdict fails the build.
        // Like the GitHub release it is a delivery after the tag and never throws, except for an abort by a person, which goes on as an abort. UNLIKE the release notice it makes the build UNSTABLE when it cannot publish
        // (a credential that is missing or that GitHub refuses, the token lacking write:packages, or any other failure), because the images are part of the release; running this build again on the same commit publishes them.
        // The credential is the one of the GitHub release (AIM_GITHUB_CREDENTIALS_ID); the token reaches the script as the environment variable GITHUB_TOKEN only, which the script puts on a docker login's standard input.
        def ghcrNote = null
        if (released && platformsNow && env.BRANCH_NAME == 'main') {
            if (pushFailure != null) {
                ghcrNote = "GitHub images SKIPPED: the arm64 image was not pushed, so the multi-arch tags would lack it; the stage Release verdict fails the build: run this build again on the same commit and it publishes the images too"
            } else {
                def ghcrCred = env.AIM_GITHUB_CREDENTIALS_ID ?: ''
                def haveGhcr = false
                try {
                    withCredentials([usernamePassword(credentialsId: ghcrCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN')]) {
                        haveGhcr = true
                    }
                } catch (credentialError) {
                    haveGhcr = false
                }
                if (!haveGhcr) {
                    currentBuild.result = 'UNSTABLE'
                    ghcrNote = "GitHub images SKIPPED: ${ghcrCred ? "no GitHub credential '" + ghcrCred + "'" : "AIM_GITHUB_CREDENTIALS_ID is not set"} (the token needs write:packages)"
                } else {
                    try {
                        // The folder the script keeps its docker login in is named HERE, so that this stage can remove it even when the script is killed before its own finally runs (an abort, the
                        // timeout's SIGTERM, the out-of-memory killer, a restart of the controller): docker login has written the token there by then. A Groovy finally runs on an abort and on a rethrow too.
                        def ghcrTmp = pwd(tmp: true)
                        def ghcrConfig = "${ghcrTmp}/aim-ghcr-${env.BUILD_NUMBER}"
                        // A hard crash or a kill -9 of the controller leaves the folder of an earlier build here, with its token in it, and no finally ran: sweep them first. Only inside that tmp folder, one level,
                        // only names with the fixed prefix, and not at all when the tmp folder's name is empty; a failed sweep is not a failure of this stage.
                        if (ghcrTmp) {
                            withEnv(["AIM_GHCR_TMP=${ghcrTmp}"]) {
                                sh(returnStatus: true, script: 'find "$AIM_GHCR_TMP" -maxdepth 1 -type d -name "aim-ghcr-*" -exec rm -rf {} +')
                            }
                        }
                        try {
                            withCredentials([usernamePassword(credentialsId: ghcrCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN')]) {
                                withEnv(["VERSION=${version}", "TARGET=${target}", "AIM_GHCR_CONFIG=${ghcrConfig}"]) {
                                    def ghcrStatus = sh(returnStatus: true, script: 'timeout 3600 node scripts/ci-ghcr.mjs publish')
                                    if (ghcrStatus == 0) {
                                        ghcrImage = "ghcr.io/hotdog-studio/aim:${version}"
                                        ghcrNote = "GitHub images ghcr.io/hotdog-studio/aim:${version} published (linux/amd64, linux/arm64)"
                                    } else if (ghcrStatus == 3) {
                                        currentBuild.result = 'UNSTABLE'
                                        ghcrNote = "GitHub images SKIPPED: GitHub refused the credential '${ghcrCred}' or a credential value is empty (the console says which; the token needs write:packages)"
                                    } else {
                                        currentBuild.result = 'UNSTABLE'
                                        ghcrNote = "GitHub images of v${version} FAILED (exit ${ghcrStatus}, the console says why): the tag, the private registry's images and the archive are there; run this build again on the same commit to publish them"
                                    }
                                }
                            }
                        } finally {
                            withEnv(["AIM_GHCR_CONFIG=${ghcrConfig}"]) {
                                // returnStatus: a plain sh throws on a failed rm, and in a finally that would replace the abort being passed on
                                def ghcrRemoved = sh(returnStatus: true, script: 'rm -rf "$AIM_GHCR_CONFIG"')
                                if (ghcrRemoved != 0) {
                                    echo "WARNING the folder ${ghcrConfig} (this run's docker login) was not removed (rm exited ${ghcrRemoved}): remove it by hand"
                                }
                            }
                        }
                    } catch (e) {
                        if (e instanceof org.jenkinsci.plugins.workflow.steps.FlowInterruptedException) {
                            throw e
                        }
                        currentBuild.result = 'UNSTABLE'
                        ghcrNote = "GitHub images of v${version} FAILED (${e}): the tag, the private registry's images and the archive are there; run this build again on the same commit to publish them"
                    }
                }
            }
        } else {
            echo 'no GitHub images (only a build of main that released with the platform work publishes them; a sprint branch never does)'
        }
        if (ghcrNote != null) {
            echo ghcrNote
            currentBuild.description = currentBuild.description ? "${currentBuild.description}; ${ghcrNote}" : ghcrNote
        }
    }
}

def githubReleaseStage() {
    stage('GitHub release') {
        // The public notice of a release of main: the GitHub release "AIM <version>" of the tag, with the hand-written notes of the minor (docs/release-notes/1.<minor>.md), the download
        // table, the commits since the previous release, and the installer, the zip, the two AppImages, the three update files and SHA256SUMS attached (scripts/github-release.mjs says all of it, a draft that is published only with every file on it among it; this stage only calls it). `main` ONLY: a sprint branch's
        // release makes none. It runs after the archive and the platform push, so that the release names nothing that is not there: when either failed it does not run (the stage Release verdict says what is
        // missing, and the repair, a new run of this commit, makes this release too: it finds the release of the tag, writes its notes again and leaves its files alone; only a file it lacks is attached).
        // It is the NOTICE, not the release: the tag, the images and the archive are the release. A credential that is missing or that GitHub refuses (401, 403, 404) SKIPS it with a line in the console and in the
        // build description and the build stays green; a failure (GitHub down, a file that is not right) makes the build UNSTABLE, says so, and takes nothing back. The stage never throws, so it cannot hide what
        // the Release verdict reports, except for an abort by a person, which goes on as an abort. The token reaches the script as the environment variable GITHUB_TOKEN only: it is never in a command line and the script never prints it.
        // The upload is about 1.5 GB (the Windows files alone were about 650 MB, under a bound of 1800 seconds): its bound is 4200 seconds, the same margin per byte. The script prints each attachment's size and seconds, and those lines are how the bound is checked against what the uploads cost.
        def githubNote = null
        if (released && platformsNow && env.BRANCH_NAME == 'main') {
            if (archiveFailure != null || pushFailure != null) {
                echo "GitHub release SKIPPED: the archive or the platform push of v${version} did not finish, so the release would name files that are not there; the stage Release verdict says what is missing: run this build again on the same commit and it makes the release too"
            } else {
                def githubCred = env.AIM_GITHUB_CREDENTIALS_ID ?: ''
                def haveGithub = false
                try {
                    withCredentials([usernamePassword(credentialsId: githubCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN')]) {
                        haveGithub = true
                    }
                } catch (credentialError) {
                    haveGithub = false
                }
                if (!haveGithub) {
                    githubNote = "GitHub release SKIPPED: ${githubCred ? "no GitHub credential '" + githubCred + "'" : "AIM_GITHUB_CREDENTIALS_ID is not set"} (set AIM_GITHUB_CREDENTIALS_ID to a Jenkins credential, Username with password: a GitHub user and a token that may write releases of the repository)"
                } else {
                    try {
                        withCredentials([usernamePassword(credentialsId: githubCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN')]) {
                            withEnv(["VERSION=${version}", "GHCR_IMAGE=${ghcrImage}"]) {
                                def githubStatus = sh(returnStatus: true, script: 'timeout 4200 node scripts/github-release.mjs')
                                if (githubStatus == 0) {
                                    githubNote = "GitHub release AIM ${version} published"
                                } else if (githubStatus == 3) {
                                    githubNote = "GitHub release SKIPPED: GitHub refused the credential '${githubCred}' or the branch does not publish (the console says which); the tag, the images and the archive are the release"
                                } else {
                                    currentBuild.result = 'UNSTABLE'
                                    githubNote = "GitHub release of v${version} FAILED (exit ${githubStatus}, the console says why): the tag, the images and the archive are there; run this build again on the same commit to make the release"
                                }
                            }
                        }
                    } catch (e) {
                        if (e instanceof org.jenkinsci.plugins.workflow.steps.FlowInterruptedException) {
                            throw e
                        }
                        currentBuild.result = 'UNSTABLE'
                        githubNote = "GitHub release of v${version} FAILED (${e}): the tag, the images and the archive are there; run this build again on the same commit to make the release"
                    }
                }
            }
        } else {
            echo 'no GitHub release (only a build of main that released with the desktop apps makes one)'
        }
        if (githubNote != null) {
            echo githubNote
            currentBuild.description = currentBuild.description ? "${currentBuild.description}; ${githubNote}" : githubNote
        }
    }
}

def wikiStage() {
    stage('Wiki') {
        // The GitHub wiki is generated from docs/ (scripts/wiki.mjs; docs/versioning.md, "The wiki"): on a release of `main` it is rebuilt and pushed, with the credential of the stage above.
        // Like that stage it is a notice, not the release: a missing or refused credential SKIPS it with a line in the console and the build stays green; another failure makes the build UNSTABLE.
        def wikiNote = null
        if (released && env.BRANCH_NAME == 'main') {
            def wikiCred = env.AIM_GITHUB_CREDENTIALS_ID ?: ''
            def haveWiki = false
            try {
                withCredentials([usernamePassword(credentialsId: wikiCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN')]) {
                    haveWiki = true
                }
            } catch (credentialError) {
                haveWiki = false
            }
            if (!haveWiki) {
                wikiNote = "Wiki SKIPPED: no GitHub credential '${wikiCred}' (set AIM_GITHUB_CREDENTIALS_ID to a Jenkins credential, Username with password: a GitHub user and a token that may write the repository)"
            } else {
                try {
                    withCredentials([usernamePassword(credentialsId: wikiCred, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN')]) {
                        def wikiStatus = sh(returnStatus: true, script: 'timeout 600 node scripts/wiki.mjs publish')
                        if (wikiStatus == 0) {
                            wikiNote = 'Wiki published'
                        } else if (wikiStatus == 3) {
                            wikiNote = "Wiki SKIPPED: GitHub refused the credential '${wikiCred}' or the wiki is not there (the console says which)"
                        } else {
                            currentBuild.result = 'UNSTABLE'
                            wikiNote = "Wiki FAILED (exit ${wikiStatus}, the console says why): the release is not affected; run this build again on the same commit to publish it"
                        }
                    }
                } catch (e) {
                    if (e instanceof org.jenkinsci.plugins.workflow.steps.FlowInterruptedException) {
                        throw e
                    }
                    currentBuild.result = 'UNSTABLE'
                    wikiNote = "Wiki FAILED (${e}): the release is not affected"
                }
            }
        } else {
            echo 'no wiki (only a release of main publishes it)'
        }
        if (wikiNote != null) {
            echo wikiNote
            currentBuild.description = currentBuild.description ? "${currentBuild.description}; ${wikiNote}" : wikiNote
        }
    }
}

// What the pipeline says last: the verdict on the two deliveries, then the clean-up.
def finishStages() {
    stage('Release verdict') {
        // After the tag, the release has two deliveries that do not depend on each other: the desktop apps' archive (the Windows installer and zip, the two AppImages and the three update files) and the arm64 image's push. Each was attempted whatever happened to the other;
        // what did not arrive is said HERE, once, with the repair, in the console and in the build description, and the build then fails. A push that finished and failed after it (the agent lost
        // in its finally) misses no image, and the text must not say one is missing. The stash is gone when the build ends, so the repair is a new run of this commit, which finds the tag and
        // treats it as a rebuild.
        def lacking = []
        def repairs = []
        def missing = []
        if (archiveFailure != null) {
            lacking << 'the desktop apps (installer, zip, both AppImages, the update files, SHA256SUMS) NOT archived'
            missing << "the Windows installer, the zip, the two Linux AppImages, the three update files and SHA256SUMS were NOT archived (${archiveFailure})"
            repairs << 'makes the desktop apps again and archives them'
        }
        if (pushFailure != null && !pushNotPushed.isEmpty()) {
            lacking << "the ${pushNotPushed.join(' and ')} image NOT pushed"
            missing << "the ${pushNotPushed.join(' and ')} image was NOT pushed (${pushFailure})"
            repairs << 'builds the platform image again and pushes it'
        }
        if (!missing.isEmpty()) {
            // main makes the platform work by itself; a branch build got it only because BUILD_PLATFORMS was ticked, and a plain Build Now would run with the default (false) and make none
            def again = env.BRANCH_NAME == 'main' ? 'Replay it, or Build Now before the branch moves' : 'Replay it, or Build with Parameters with BUILD_PLATFORMS ticked before the branch moves (a plain Build Now would make no platform work)'
            def repair = "run this build again on the SAME commit (${again}): it finds v${version} on HEAD, treats it as a rebuild, ${repairs.join(' and ')}"
            echo "RELEASE v${version} IS INCOMPLETE: the git tag and the linux/amd64 image exist; ${missing.join('; and ')}. To repair: ${repair}."
            currentBuild.description = "v${version} tagged, ${lacking.join(' and ')}: ${repair}"
        } else if (pushFailure != null) {
            // The push finished and something after it failed: no image is missing, and the text must not say one is.
            echo "RELEASE v${version}: the git tag and the linux/amd64 image exist, and the platform image was pushed; the build failed after it (${pushFailure}). Check the registry for :${version}-arm64: if it is there, nothing needs repair."
            currentBuild.description = "v${version} tagged, the platform image pushed, the build failed after it"
        }
        if (archiveFailure != null) {
            throw archiveFailure
        }
        if (pushFailure != null) {
            throw pushFailure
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
}

// one build at a time per branch: the Version/Release stages assume nobody else is minting the
// same number (plan-versioning.md)
properties([
    disableConcurrentBuilds(),
    parameters([booleanParam(name: 'BUILD_PLATFORMS', defaultValue: false,
        description: 'Build the linux/arm64 image, the Windows app (installer and zip), the x64 Linux AppImage and the arm64 AppImage beside the tests, as main does (main always does). On a branch that does not release nothing of them is pushed or archived; a branch never moves a latest tag.')]),
    // The installers are kept on the build page, and a build's artifacts are big. This sets the job's WHOLE build discarder (it replaces any the job had): the artifacts of the five newest builds are
    // kept, and every build record is kept (no count and no age limit: the job has none today). The build that archives the Windows app is marked to be kept (keepLog, in the
    // Archive desktop apps stage), which exempts it from this, so a release keeps its installers.
    buildDiscarder(logRotator(numToKeepStr: '-1', daysToKeepStr: '-1', artifactNumToKeepStr: '5', artifactDaysToKeepStr: '-1')),
])

// `timestamps` gives every line of the build's log its time (the Timestamper plugin): this Jenkins answers no stage-timing request, so the minutes of each lane are read from the log.
node { timestamps {
  // Each lane and each group of stages is a function of its own (above), so that the script stays within Java's method size: Jenkins compiles this block, and each function, into one Java method.
  // scripts/jenkinsfile.test.mjs pins the budget for each piece.
  try {
    setUpRun()
    checkoutStage()
    versionStage()
    runStages()
    readyStages()
    releaseStage()
    archiveAndPushStages()
    githubImagesStage()
    githubReleaseStage()
    wikiStage()
    finishStages()
  } catch (e) {
    currentBuild.result = currentBuild.result ?: 'FAILURE'
    throw e
  } finally {
    cleanPlatformImages(platformsBuilt, imageEnv)
    notifyNtfy()
  }
} }
