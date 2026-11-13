// The process the built-in HEIC decoder runs in (see heif-wasm.ts and heif-decode.ts): started with AIM's own Node, one file in, one
// JPEG out. All of its logic is `main` in heif-wasm.ts, which the tests run in-process; this file only connects it to the process.
import process from 'node:process';
import { main } from './heif-wasm.ts';

process.exitCode = await main(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
});
