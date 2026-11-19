// The door's own entry in a process of its own, for the test that closes its standard input (scripts/lan-door-live.test.mjs). TEST ONLY: it is `main` of
// scripts/lan-door.mjs with the one thing a test must change, the list of interfaces, which is empty here so that nothing is ever bound (the real door would listen on this
// machine's real private addresses). Everything else is the real thing: the environment, the report on the standard output, the watch on the standard input, the signals.
import process from 'node:process';
import { main } from './lan-door.mjs';

await main({
  env: process.env,
  input: () => process.stdin,
  writeOut: (text) => process.stdout.write(text),
  writeErr: (text) => process.stderr.write(text),
  exit: (code) => process.exit(code),
  on: (name, fn) => process.on(name, fn),
  interfaces: () => ({}),
});
