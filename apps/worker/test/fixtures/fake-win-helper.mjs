// A stand-in for aim-helper.exe: a Node script that speaks the helper's protocol (one JSON object per line on stdin and
// stdout, replies `{ id, ok: true, ... }` or `{ id, ok: false, code, message }`) so the client and the worker's tests run on
// every platform. Started with `process.execPath` and this file.
//
// The real commands it answers: `hello`, `job.adopt`, `job.release`. The extra commands exist for the tests:
//   echo { value }        replies { value }
//   fail { code }         replies { ok: false, code, message }
//   park { tag }          holds its reply until an `unpark` with the same tag; replies { tag }
//   unpark { tag }        releases the parked request and replies { unparked: tag }
//   events { n }          sends n lines { id, event: 'file', n: <i> } and then the reply { count: n }
//   die                   exits at once without a reply (a crash)
// Arguments: `--exit-on-start` exits before answering `hello`; `--log=<file>` appends every request line it receives to the
// file (so a test sees what reached the helper, in order); `--no-release` leaves `job.release` out of `hello`'s commands; `--fail-release` makes `job.release` fail.
import { appendFileSync } from 'node:fs';
import process from 'node:process';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--exit-on-start')) process.exit(3);
const logFile = args.find((a) => a.startsWith('--log='))?.slice('--log='.length);
const commands = ['echo', 'events', 'fail', 'hello', 'job.adopt', 'park', 'unpark', ...(args.includes('--no-release') ? [] : ['job.release'])].toSorted();

/** @type {Map<string, { id: number }>} */
const parked = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function fail(id, code, message) {
  send({ id, ok: false, code, message });
}

function handle(request) {
  const { id, cmd } = request;
  switch (cmd) {
    case 'hello':
      send({ id, ok: true, version: 'fake-1', commands });
      return;
    case 'job.adopt':
      if (!Number.isInteger(request.pid) || request.pid <= 0) fail(id, 'BAD_REQUEST', 'pid must be a positive integer');
      else send({ id, ok: true, pid: request.pid });
      return;
    case 'job.release':
      if (args.includes('--fail-release')) fail(id, 'FAILED', 'SetInformationJobObject failed (Win32 error 5)');
      else if (commands.includes('job.release')) send({ id, ok: true });
      else fail(id, 'UNKNOWN_COMMAND', 'unknown command: job.release');
      return;
    case 'echo':
      send({ id, ok: true, value: request.value });
      return;
    case 'fail':
      fail(id, request.code ?? 'FAILED', 'the fake helper was asked to fail');
      return;
    case 'park':
      parked.set(request.tag, { id });
      return;
    case 'unpark': {
      const held = parked.get(request.tag);
      parked.delete(request.tag);
      if (held) send({ id: held.id, ok: true, tag: request.tag });
      send({ id, ok: true, unparked: request.tag });
      return;
    }
    case 'events':
      for (let i = 1; i <= request.n; i += 1) send({ id, event: 'file', n: i });
      send({ id, ok: true, count: request.n });
      return;
    case 'die':
      process.exit(4);
      return;
    default:
      fail(id, 'UNKNOWN_COMMAND', `unknown command: ${String(cmd)}`);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  if (logFile) appendFileSync(logFile, `${line}\n`);
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    fail(null, 'BAD_REQUEST', 'the line is not JSON');
    return;
  }
  if (typeof request !== 'object' || request === null || !Number.isInteger(request.id) || typeof request.cmd !== 'string') {
    fail(null, 'BAD_REQUEST', 'a request has a numeric id and a cmd');
    return;
  }
  handle(request);
});
// stdin closed: the worker is gone or has stopped us.
lines.on('close', () => process.exit(0));
