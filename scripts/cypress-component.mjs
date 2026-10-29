#!/usr/bin/env node
// Runs the web app's Cypress component suite (R87). A shell started from an Electron host
// (VS Code, Claude Code) inherits ELECTRON_RUN_AS_NODE=1, which makes the Cypress binary start
// as plain Node and fail; the child gets a copy of the environment without it.
//
//   corepack pnpm cypress:component
import { spawn } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn('corepack pnpm --filter @aim/web cypress:component', {
  env,
  shell: true,
  stdio: 'inherit',
});

child.on('error', (err) => {
  console.error(`cypress:component could not start: ${err.message}`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  if (signal) console.error(`cypress:component stopped by ${signal}`);
  process.exitCode = code ?? 1;
});
