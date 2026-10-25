// AIM — Jenkins pipeline. Same shape as another-project's Jenkinsfile: a scripted
// `node { try { stages } catch { } finally { notifyNtfy() } }`, catchError +
// `error` per test stage so every report publishes before the build stops,
// SonarQube analysis + quality gate, cleanup at the end.
//
// Shared controller: this job's globals are AIM_-prefixed (another-project uses RR_)
// so nothing leaks between apps. Recognised globals, all optional:
//   AIM_APP_IMAGE          docker image name for the build (default: aim)
//   AIM_SONAR_PROJECT_KEY  overrides sonar.projectKey from sonar-project.properties
// Credentials: Secret text `ntfy-ci-token` (shared with the other jobs).
//
// The repo is built sprint by sprint (docs/superpowers/plans/). Stages whose
// inputs do not exist yet are skipped on a fileExists() guard rather than
// failing, so the pipeline is green from Sprint 0 and grows with the code:
//   Build image      → Dockerfile               (plan Task 56)
//   Component tests  → apps/web/cypress.config.ts (Task 35)
//   E2E tests        → docker-compose.e2e.yml   (Tasks 57–58)

// Push the build outcome to ntfy (topic `ci`). Missing credential → a log line,
// never a failed build. Only failures/aborts and the first green after a
// failure notify, so a healthy pipeline stays silent.
def notifyNtfy() {
    def result   = currentBuild.currentResult ?: 'SUCCESS'
    def previous = currentBuild.previousBuild?.result
    def fixed    = (result == 'SUCCESS' && previous != null && previous != 'SUCCESS')
    if (result == 'SUCCESS' && !fixed) { return }
    def priority = (result == 'SUCCESS') ? '1' : (result == 'UNSTABLE' ? '3' : '4')
    def title    = fixed ? "${env.JOB_NAME} #${env.BUILD_NUMBER} fixed" : "${env.JOB_NAME} #${env.BUILD_NUMBER} ${result}"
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

node {
  try {
    def app

    env.APP_IMAGE = env.AIM_APP_IMAGE ?: 'aim'
    env.CI = 'true'                      // vitest/cypress switch to junit + lcov reporters on CI (see vitest.config.ts)

    stage('Checkout') {
        deleteDir()                      // clean workspace, as in another-project
        checkout scm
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
        // One Vitest workspace (core, worker, web). `pnpm test:ci` writes
        // results/vitest/test-results.xml (junit) and coverage/lcov.info (v8).
        runGated('pnpm test:ci')
    }

    stage('Report Unit & Integration Tests') {
        junit testResults: 'results/vitest/test-results.xml', skipPublishingChecks: true
        archiveArtifacts artifacts: 'coverage/lcov.info', allowEmptyArchive: true
        stopIfFailed('Unit/integration tests')
    }

    stage('Build image') {
        if (fileExists('Dockerfile')) {
            app = docker.build(env.APP_IMAGE, '.')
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
        // (docker-compose.e2e.yml), driven by Cypress through the browser.
        // Sequential, one stack, same reasoning as another-project's E2E lanes.
        if (fileExists('docker-compose.e2e.yml')) {
            sh 'docker compose -f docker-compose.e2e.yml -p aim-e2e down -v --remove-orphans || true'
            runGated('docker compose -f docker-compose.e2e.yml -p aim-e2e up -d --wait')
            runGated('pnpm --filter @aim/web cypress:e2e')
        } else {
            echo 'Skipping e2e — no docker-compose.e2e.yml yet (plan Tasks 57–58)'
        }
    }

    stage('Report E2E Tests') {
        junit testResults: 'results/cypress-e2e/*.xml', skipPublishingChecks: true, allowEmptyResults: true
        archiveArtifacts artifacts: 'apps/web/cypress/screenshots/**/*.png', allowEmptyArchive: true
        if (fileExists('docker-compose.e2e.yml')) {
            sh 'docker compose -f docker-compose.e2e.yml -p aim-e2e logs --no-color > results/e2e-stack.log 2>&1 || true'
            archiveArtifacts artifacts: 'results/e2e-stack.log', allowEmptyArchive: true
            sh 'docker compose -f docker-compose.e2e.yml -p aim-e2e down -v --remove-orphans || true'
        }
        stopIfFailed('E2E tests')
    }

    stage('SonarQube Analysis') {
        def scannerHome = tool 'SonarScanner'
        def keyArg = env.AIM_SONAR_PROJECT_KEY ? "-Dsonar.projectKey=${env.AIM_SONAR_PROJECT_KEY}" : ''
        withSonarQubeEnv() {
            sh "${scannerHome}/bin/sonar-scanner ${keyArg}"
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

    // No deploy / promote stage: AIM needs real USB devices (/dev, privileged),
    // so it is not deployed from this controller. Release is `docker compose up`
    // on the box with the card reader (docs/deploy.md).

    stage('Cleanup') {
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
