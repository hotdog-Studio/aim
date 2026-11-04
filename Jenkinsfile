// AIM — Jenkins pipeline. Same shape as another-project's Jenkinsfile: a scripted
// `node { try { stages } catch { } finally { notifyNtfy() } }`, catchError +
// `error` per test stage so every report publishes before the build stops,
// SonarQube analysis + quality gate, cleanup at the end.
//
// Shared controller: this job's globals are AIM_-prefixed (another-project uses RR_)
// so nothing leaks between apps. Recognised globals, all optional:
//   AIM_APP_IMAGE          docker image name for the build (default: aim)
//   AIM_SONAR_PROJECT_KEY  overrides sonar.projectKey from sonar-project.properties
//   AIM_REGISTRY           where green main builds are published (default 127.0.0.1:5000 —
//                          the tailnet registry runs on this controller; a host cannot hairpin
//                          into its own tailnet service VIP, so the push goes over loopback)
//   AIM_GIT_CREDENTIALS_ID fallback for the checkout credential when scm.userRemoteConfigs
//                          is not script-approved (the Version/Release stages push tags with it)
//   AIM_ALLOW_LOOP         '1' runs 'Run Loop Tests' (needs a Docker host that allows --privileged
//                          and a kernel with the exfat and ntfs3 drivers); anything else skips it
// Credentials: Secret text `ntfy-ci-token` (shared with the other jobs).
//
// VERSIONING + RELEASE (docs/versioning.md). scripts/ci-version.sh derives 1.<sprint>.<patch>:
// MAJOR is pinned to 1, MINOR is the sprint number from the root package.json version, PATCH is
// the newest reachable v1.<sprint>.* tag + 1 (one step per green main build; commit prefixes do
// not move the number). Tags are the source of truth for the patch — nothing is written back by
// CI. A green build of `main` is a release: the Release stage pushes
// the git tag FIRST (a number is consumed only once its tag exists), then — once a Dockerfile
// exists — the image as <registry>/hotdogstudio/aim:<sha8>, :<version> and :latest. The
// card-reader box pulls a :<version> from the registry; that is the deploy.
//
// The repo is built sprint by sprint (docs/superpowers/plans/). Stages whose
// inputs do not exist yet are skipped on a fileExists() guard rather than
// failing, so the pipeline is green from Sprint 0 and grows with the code:
//   Build image      → Dockerfile               (plan Task 56)
//   Component tests  → apps/web/cypress.config.ts (Task 35)
//   E2E tests        → docker-compose.e2e.yml   (Tasks 57–58)
//   Cypress e2e      → apps/web/cypress/e2e     (Task 58; the smoke test runs without it)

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
        if (fileExists('apps/web/cypress.config.ts')) {
            sh 'pnpm --filter @aim/web exec cypress install'   // idempotent; fails loudly if the download is blocked
        }
    }

    stage('Lint') {
        // `pnpm lint:report` = eslint -f json -o results/eslint/eslint-report.json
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

    stage('Run Loop Tests') {
        // The Linux loop-image suite (apps/worker/src/sources/block.loop.test.ts, R191): exFAT, FAT32
        // and NTFS images through the worker's real lsblk → blkid → mount -o ro path, as root in a
        // privileged throwaway container (scripts/preflight-loop.mjs, as `corepack pnpm
        // preflight:loop` locally). This agent is a DooD container, so sudo here would give neither
        // CAP_SYS_ADMIN nor /dev/loop-control. The owner turns it on with the global (R176).
        if (env.AIM_ALLOW_LOOP == '1') {
            // AIM_LOOP_SKIP is a developer machine's opt-out for a kernel without a driver, never CI's:
            // cleared here, and the script refuses it on CI anyway.
            withEnv(['AIM_LOOP_SKIP=']) {
                runGated('node scripts/preflight-loop.mjs')
            }
            junit testResults: 'results/vitest-loop/test-results.xml', skipPublishingChecks: true, allowEmptyResults: true
            stopIfFailed('Loop tests')
        } else {
            echo 'Skipping loop tests — the Jenkins global AIM_ALLOW_LOOP is not 1 (it needs a host that allows privileged containers)'
        }
    }

    stage('Build image') {
        if (fileExists('Dockerfile')) {
            // APP_VERSION reaches the worker (plain env), NEXT_PUBLIC_APP_VERSION the web bundle
            // (footer, /api/health) — both build args, see docs/versioning.md
            app = docker.build(env.APP_IMAGE, "--build-arg APP_VERSION=${version} --build-arg NEXT_PUBLIC_APP_VERSION=${version} --label org.opencontainers.image.revision=${scmVars?.GIT_COMMIT ?: 'unknown'} --label org.opencontainers.image.version=${version} --label org.opencontainers.image.source=https://github.com/hotdog-Studio/aim .")
        } else {
            echo 'Skipping image build — no Dockerfile yet (plan Task 56)'
        }
    }

    stage('Run Component Tests') {
        // Cypress component tests mount the client components against the Next
        // dev server; no worker, no image. Single lane: this node is the shared
        // i5-6500 that cannot run concurrent instrumented Next dev servers.
        if (fileExists('apps/web/cypress.config.ts')) {
            runGated('pnpm --filter @aim/web cypress:component')
        } else {
            echo 'Skipping component tests — no cypress config yet (plan Task 35)'
        }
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
        if (fileExists('docker-compose.e2e.yml')) {
            // The agent is a container with the host's Docker socket (DooD): compose bind sources
            // must be HOST paths (AIM_E2E_ROOT from scripts/ci-host-path.sh), and a port published
            // on the host's loopback is out of the agent's reach, so docker-compose.e2e.ci.yml joins
            // the stack to the agent's `nginx_net` and the smoke and Cypress dial it by this build's
            // alias there. Build #14 (2026-10-30) failed on exactly this: healthy stack, ECONNREFUSED.
            env.AIM_E2E_ROOT = sh(returnStdout: true, script: 'bash scripts/ci-host-path.sh').trim()
            echo "e2e bind sources under ${env.AIM_E2E_ROOT}, stack ${env.AIM_E2E_ALIAS}"
            def stackUrl = "http://${env.AIM_E2E_ALIAS}:8000"
            // The stack mounts test/fixtures/cards: made here rather than left to the Vitest
            // worker project's globalSetup (a no-op when they exist).
            sh 'node scripts/make-fixture-cards.mjs'
            sh "${e2eCompose} down -v --remove-orphans || true"
            runGated("${e2eCompose} up -d --wait")
            withEnv(["SMOKE_URL=${stackUrl}"]) {
                runGated('node scripts/smoke.mjs')
            }
            // Before the reset below takes it away (archived by the Report stage).
            sh "${e2eCompose} logs --no-color > results/e2e-smoke-stack.log 2>&1 || true"
            if (fileExists('apps/web/cypress/e2e')) {
                // The smoke left its user in ./e2e/config (/setup then answers 409, so no spec could
                // log in to reset) and its card in ./e2e/fake: Cypress gets a fresh stack. Emptied
                // through the image after `down`, as the Report stage does: the files are root-owned.
                sh "${e2eCompose} down -v --remove-orphans || true"
                runGated('docker run --rm --pull never --entrypoint rm -v "$AIM_E2E_ROOT/e2e:/e2e" "$APP_IMAGE" -rf /e2e/config /e2e/fake')
                runGated("${e2eCompose} up -d --wait")
                withEnv(["CYPRESS_BASE_URL=${stackUrl}"]) {
                    runGated('pnpm --filter @aim/web cypress:e2e')
                }
            } else {
                echo 'Skipping Cypress e2e — no apps/web/cypress/e2e yet (plan Task 58)'
            }
        } else {
            echo 'Skipping e2e — no docker-compose.e2e.yml yet (plan Tasks 57–58)'
        }
    }

    stage('Report E2E Tests') {
        junit testResults: 'results/cypress-e2e/*.xml', skipPublishingChecks: true, allowEmptyResults: true
        archiveArtifacts artifacts: 'apps/web/cypress/screenshots/**/*.png', allowEmptyArchive: true
        if (fileExists('docker-compose.e2e.yml')) {
            sh "${e2eCompose} logs --no-color > results/e2e-stack.log 2>&1 || true"
            archiveArtifacts artifacts: 'results/e2e-*.log', allowEmptyArchive: true
            sh "${e2eCompose} down -v --remove-orphans || true"
            // The container ran as root, so what it wrote to ./e2e is root-owned and the next
            // checkout's deleteDir() could not remove it: hand it back to this user, after `down`
            // so nothing writes there any more, then remove it (the stack logs are archived above,
            // the exported tree's listing below), so an ./e2e at the next checkout means an aborted
            // build. The image is already here; nothing to pull. The bind source is the HOST path
            // (AIM_E2E_ROOT, set in 'Run E2E Tests').
            sh 'docker run --rm --pull never --entrypoint chown -v "${AIM_E2E_ROOT:-$PWD}/e2e:/e2e" "$APP_IMAGE" -R "$(id -u):$(id -g)" /e2e'
            sh 'ls -lR e2e/import > results/e2e-import.txt 2>&1 || true'
            archiveArtifacts artifacts: 'results/e2e-import.txt', allowEmptyArchive: true
            sh 'rm -rf e2e'
        }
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
    // deployed from this controller. A green build of `main` IS the release: the git
    // tag first, then the image into the tailnet registry; the box with the card reader
    // pulls registry.example.com/hotdogstudio/aim:<version> (docs/deploy.md).
    stage('Release') {
        if (currentBuild.result != null && currentBuild.result != 'SUCCESS') {
            echo "Skipping release — build result is ${currentBuild.result}"
        } else if (env.BRANCH_NAME != 'main') {
            echo "Skipping release — '${env.BRANCH_NAME}' is not main (only main releases)"
        } else if (!scmVars?.GIT_COMMIT) {
            error 'checkout scm reported no GIT_COMMIT — cannot release'
        } else if (!gitCred) {
            currentBuild.result = 'UNSTABLE'
            echo 'no checkout credential visible to the pipeline — no tag, no push (approve scm.userRemoteConfigs in Manage Jenkins > In-process Script Approval, or set AIM_GIT_CREDENTIALS_ID)'
        } else {
            withCredentials([sshUserPrivateKey(credentialsId: gitCred, keyFileVariable: 'TAG_KEY')]) {
                withEnv(['GIT_SSH_COMMAND=ssh -i "$TAG_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new',
                         "TARGET=${target}", "SHA=${scmVars.GIT_COMMIT.substring(0, 8)}", "VERSION=${version}",
                         "HAVE_IMAGE=${fileExists('Dockerfile') ? '1' : ''}"]) {
                    sh '''
                        set -e
                        # 1. the git tag FIRST — a number is consumed only once its tag exists; a rebuild of
                        #    the tagged commit finds it on HEAD and carries on; a tag on another commit is an error
                        if git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null; then
                          [ "$(git rev-parse "v$VERSION^{commit}")" = "$(git rev-parse HEAD)" ] || { echo "tag v$VERSION already exists on another commit"; exit 4; }
                          echo "tag v$VERSION already on HEAD — a rebuild of the release"
                        else
                          base=$(bash scripts/ci-version.sh --base)
                          # a sprint's first release has no v1.<sprint>.* tag yet: describe the commits since the newest tag of any sprint (or the root commit)
                          [ "$base" != "(none)" ] || base=$(git describe --tags --match 'v[0-9]*' --abbrev=0 2>/dev/null || git rev-list --max-parents=0 HEAD | tail -1)
                          { echo "aim v$VERSION"; echo; git log --no-merges --format='- %s' "$base..HEAD"; } > "$WORKSPACE/.tagmsg"
                          git -c user.name=Jenkins -c user.email=jenkins@the-ci-host tag -a "v$VERSION" -F "$WORKSPACE/.tagmsg"
                          rm -f "$WORKSPACE/.tagmsg"
                          git push origin "refs/tags/v$VERSION"
                        fi
                        # 2. the image, once there is one: sha, version, latest last
                        if [ -n "$HAVE_IMAGE" ]; then
                          docker tag "$APP_IMAGE" "$TARGET:$SHA"     && docker push "$TARGET:$SHA"
                          docker tag "$APP_IMAGE" "$TARGET:$VERSION" && docker push "$TARGET:$VERSION"
                          docker tag "$APP_IMAGE" "$TARGET:latest"   && docker push "$TARGET:latest"
                          echo "released v$VERSION ($SHA): git tag v$VERSION, registry :$VERSION + :latest"
                        else
                          echo "released v$VERSION ($SHA): git tag only — no Dockerfile yet (plan Task 56), nothing pushed to the registry"
                        fi
                    '''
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
