#!/usr/bin/env node
// Runs one of the web app's Cypress suites, `component` (R87) or `e2e` (Task 58), passing any
// further arguments on to `cypress run`. A shell started from an Electron host (VS Code, Claude
// Code) inherits ELECTRON_RUN_AS_NODE=1, which makes the Cypress binary start as plain Node and
// fail; the child gets a copy of the environment without it. It runs apps/web's own Cypress (what
// its `cypress:component` and `cypress:e2e` scripts call) under this Node, with no shell between.
//
//   corepack pnpm cypress:component
//   corepack pnpm cypress:e2e                  # against CYPRESS_BASE_URL, http://127.0.0.1:8000 by default
//   corepack pnpm cypress:e2e --spec cypress/e2e/02-auto-import.cy.ts   # spec paths are relative to apps/web
import { spawn } from 'node:child_process';
import console from 'node:console';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

const WEB = path.join(import.meta.dirname, '..', 'apps', 'web');
const TYPES = new Set(['component', 'e2e']);
/** The CLI of the cypress package apps/web depends on. */
const CYPRESS = path.join(
  path.dirname(createRequire(path.join(WEB, 'package.json')).resolve('cypress/package.json')),
  'bin',
  'cypress',
);

const [type, ...args] = process.argv.slice(2);
if (TYPES.has(type)) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(process.execPath, [CYPRESS, 'run', `--${type}`, ...args], { cwd: WEB, env, stdio: 'inherit' });
  child.on('error', (err) => {
    console.error(`cypress ${type} could not start: ${err.message}`);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    if (signal) console.error(`cypress ${type} stopped by ${signal}`);
    process.exitCode = code ?? 1;
  });
} else {
  console.error('usage: node scripts/cypress.mjs component|e2e [cypress run options]');
  process.exitCode = 2;
}
