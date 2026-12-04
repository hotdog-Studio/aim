// Tests for scripts/heif-child-proof.mjs (Task 209 fix round 1): what a built Linux image must show of the HEIC decoder child.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CHILD_TIMEOUT_MS, heifChildCommand, heifChildProblem, MAX_FILE_BYTES, MAX_PIXELS, proveHeifChild } from './heif-child-proof.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const HEIC = readFileSync(path.join(ROOT, 'test', 'fixtures', 'heic', 'scene-320.heic'));
const CHILD_IN_IMAGE = '/app/worker/dist/heif-wasm-child.mjs';

let dir;
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-heif-proof-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** A child file the check starts for real: `body` runs with the product's arguments in `args` (file, output, quality, caps). */
function childFile(name, body) {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `import { writeFileSync } from 'node:fs';\nconst args = process.argv.slice(2);\n${body}\n`);
  return file;
}

/** `run` of proveHeifChild over a real local node: the command's `node` is this process's own. */
const runLocally = (args) => execFileSync(process.execPath, args.slice(1), { encoding: 'utf8', timeout: 120_000 });

describe('the three ways the decoder child fails the check, each with its own message', () => {
  it('a child file that is not there', async () => {
    const problem = await proveHeifChild({ run: runLocally, child: path.join(dir, 'nowhere', 'heif-wasm-child.mjs'), heic: HEIC });
    assert.match(problem, /heif-wasm-child\.mjs is not in the image/);
    assert.match(problem, /second entry of apps\/worker\/tsup\.config\.ts/);
  });

  it('a child that exits non-zero, with the last line it said', async () => {
    const child = childFile('exits.mjs', "console.error('first');console.error('the file is not a HEIC/HEIF file libheif can read');process.exit(1);");
    const problem = await proveHeifChild({ run: runLocally, child, heic: HEIC });
    assert.match(problem, /exited 1: the file is not a HEIC\/HEIF file libheif can read$/);
  });

  it('a child that ends well and leaves no file, or an empty one', async () => {
    const none = await proveHeifChild({ run: runLocally, child: childFile('none.mjs', ''), heic: HEIC });
    assert.match(none, /exited 0 but wrote no file/);
    const empty = await proveHeifChild({ run: runLocally, child: childFile('empty.mjs', 'writeFileSync(args[1], Buffer.alloc(0));'), heic: HEIC });
    assert.match(empty, /exited 0 but wrote no file/);
  });

  it('a child that writes something that is not a JPEG', async () => {
    const child = childFile('notjpeg.mjs', "writeFileSync(args[1], 'RIFF....WEBP');");
    assert.match(await proveHeifChild({ run: runLocally, child, heic: HEIC }), /wrote 12 bytes that do not start like a JPEG \(524946\)/);
  });
});

describe('what passes, and how the child is started', () => {
  it('passes a child that writes a JPEG, started with the product\'s own arguments (--no-warnings, the file, an output, quality 90, the two caps)', async () => {
    const child = childFile(
      'ok.mjs',
      "if (args.length !== 5 || args[2] !== '90' || args[3] !== '" + MAX_PIXELS + "' || args[4] !== '" + MAX_FILE_BYTES + "') { console.error('wrong arguments ' + args.join(' ')); process.exit(2); }\n" +
        "if (process.execArgv.join() !== '--no-warnings') { console.error('wrong node arguments ' + process.execArgv.join()); process.exit(2); }\n" +
        "const { readFileSync } = await import('node:fs'); if (readFileSync(args[0]).length !== " + HEIC.length + ") process.exit(3);\n" +
        'writeFileSync(args[1], Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]));',
    );
    assert.equal(await proveHeifChild({ run: runLocally, child, heic: HEIC }), undefined);
  });

  it('decodes the committed picture with the real child, the way the product starts it', async () => {
    const child = path.join(ROOT, 'apps', 'worker', 'src', 'transforms', 'heif-wasm-child.ts');
    assert.equal(await proveHeifChild({ run: runLocally, child, heic: HEIC }), undefined);
  });

  it('says so when the container cannot run the check at all, in one line', async () => {
    const run = () => {
      throw new Error('Error response from daemon: no such image\nsecond line');
    };
    assert.match(await proveHeifChild({ run, child: CHILD_IN_IMAGE, heic: HEIC }), /^the decoder check could not run in the container: Error response from daemon: no such image$/);
  });

  it('judges an answer that is not JSON as a check that printed nothing usable', async () => {
    assert.match(await proveHeifChild({ run: () => 'not json', child: CHILD_IN_IMAGE, heic: HEIC }), /printed no usable answer/);
  });

  it('the command is `node -e <one line, no double quote, no backslash>`: safe through docker exec on every shell', () => {
    const [node, flag, script, ...rest] = heifChildCommand({ child: CHILD_IN_IMAGE, heic: HEIC });
    assert.deepEqual([node, flag, rest], ['node', '-e', []]);
    assert.ok(!script.includes('"') && !script.includes('\\') && !script.includes('\n'));
    assert.ok(script.length < 20_000, 'a command line of a few KB');
  });

  it('uses the caps the worker decodes with (apps/worker/src/transforms/heif-wasm.ts)', async () => {
    const wasm = await import(pathToFileURL(path.join(ROOT, 'apps', 'worker', 'src', 'transforms', 'heif-wasm.ts')).href);
    assert.deepEqual([MAX_PIXELS, MAX_FILE_BYTES], [wasm.MAX_PIXELS, wasm.MAX_FILE_BYTES]);
    assert.ok(CHILD_TIMEOUT_MS >= 30_000);
  });
});

describe('the run of the image smoke of the proof', () => {
  // scripts/smoke.mjs starts its run when it is imported and needs a docker daemon: the bound is pinned in its text, as the caller of this file's proof.
  it('gives the docker run a bound above the own time-out of the child, so that a hung child is told by the proof ("ended by a timeout") and not by a client that was killed with the container still running', () => {
    const smoke = readFileSync(path.join(ROOT, 'scripts', 'smoke.mjs'), 'utf8');
    const body = smoke.slice(smoke.indexOf('async function checkHeifChild()'), smoke.indexOf("ok('image: the HEIC decoder child decodes a picture to a JPEG')"));
    assert.ok(body.includes('CHILD_TIMEOUT_MS + 60_000'), 'the docker run of the proof is bounded by the time-out of the child plus 60 s');
    assert.ok(!body.includes('TOOL_TIMEOUT_MS'), 'not by the 60 s bound of the other docker runs');
    assert.ok(smoke.includes("import { CHILD_TIMEOUT_MS, proveHeifChild } from './heif-child-proof.mjs';"));
  });
});

describe('heifChildProblem on answers the script can give', () => {
  const good = { childFile: true, status: 0, size: 100, head: 'ffd8ff' };
  it('is silent on a good answer', () => assert.equal(heifChildProblem(good, CHILD_IN_IMAGE), undefined));
  it('says a child that exited 0 with no usable size wrote no file: size missing, null, zero, negative, NaN or a string', () => {
    for (const answer of [{ childFile: true, status: 0, head: 'ffd8ff' }, { ...good, size: null }, { ...good, size: 0 }, { ...good, size: -1 }, { ...good, size: Number.NaN }, { ...good, size: 'lots' }]) {
      assert.match(heifChildProblem(answer, CHILD_IN_IMAGE), /exited 0 but wrote no file/, `the input: ${JSON.stringify(answer)}`);
    }
  });
  it('says a child killed by a signal was killed, and a missing answer is no answer', () => {
    assert.match(heifChildProblem({ childFile: true, status: null, signal: 'SIGKILL' }, CHILD_IN_IMAGE), /ended by SIGKILL/);
    assert.match(heifChildProblem(undefined, CHILD_IN_IMAGE), /printed no usable answer/);
  });
});
