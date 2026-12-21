// The install check's AutoHotkey script must LOAD. AutoHotkey stops at the first load-time error (a reserved word used as a variable, a missing brace), and the lane's first
// run of the script was the first time anything parsed it: a build once ended with "the drive script exited 2 and wrote no error". `/Validate` loads a script and exits without running
// any of it (nothing is started, no window comes up), so this runs on a development PC and on the Windows agent, wherever AutoHotkey v2 is installed at its usual path, and is a
// recorded platform skip elsewhere (scripts/platform-skips.json).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { AHK_SCRIPT, AUTOHOTKEY } from './install-check.mjs';

const run = promisify(execFile);

const NO_AUTOHOTKEY = process.platform !== 'win32' || !existsSync(AUTOHOTKEY);

/** `AutoHotkey64.exe /ErrorStdOut=UTF-8 /Validate <script>`: `{ exitCode, output }` (the error goes to the output, never to a dialog). */
async function validate(script) {
  try {
    const { stdout, stderr } = await run(AUTOHOTKEY, ['/ErrorStdOut=UTF-8', '/Validate', script], { windowsHide: true, timeout: 60_000 });
    return { exitCode: 0, output: `${stdout}${stderr}`.trim() };
  } catch (error) {
    return { exitCode: typeof error.code === 'number' ? error.code : null, output: `${error.stdout ?? ''}${error.stderr ?? ''}`.trim() };
  }
}

describe('the install check script loads', { skip: NO_AUTOHOTKEY && `AutoHotkey v2 is not at ${AUTOHOTKEY} (a Windows program; the Windows agent has it)` }, () => {
  it('scripts/install-check.ahk passes /Validate with exit 0 and no message', async () => {
    const seen = await validate(AHK_SCRIPT);
    assert.deepEqual(seen, { exitCode: 0, output: '' }, `AutoHotkey said: ${seen.output}`);
  });

  it('refuses a script with a reserved word for a variable, so the check above can fail', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-ahk-load-'));
    try {
      const broken = path.join(folder, 'broken.ahk');
      await writeFile(broken, '#Requires AutoHotkey v2.0\nuntil := 1\n');
      const seen = await validate(broken);
      assert.notEqual(seen.exitCode, 0);
      assert.match(seen.output, /reserved word/);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

// AutoHotkey v2 names are case-insensitive, and a function or a class is a global variable: a local assigned under the same name (`remote := Remote(...)`) hides it, and the call on
// the right-hand side then reads the empty local ("This local variable has not been assigned a value") at run time, which /Validate does not see. This reads the source on every machine.
describe('the install check script keeps its functions and classes out of its variables', () => {
  const source = readFileSync(AHK_SCRIPT, 'utf8');
  const defined = new Set([...source.matchAll(/^(?:class )?([A-Za-z_]\w*)(?:\([^)]*\))? \{$/gm)].map((match) => match[1].toLowerCase()));
  const assigned = source
    .split('\n')
    .filter((line) => line.includes(' := '))
    .map((line) => line.trim().split(' := ')[0])
    .filter((name) => /^[A-Za-z_]\w*$/.test(name));

  it('closes each window inside a try that goes on to the next, and writes the line about it in a try of its own AFTER the close: a vanished window or a failed write cannot skip a close or fail the clean-up', () => {
    const start = source.indexOf('CloseWindows() {');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    const steps = body.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith(';'));
    const wanted = ['for hwnd in WinGetList(', 'try {', 'title := WinGetTitle(', 'WinClose(', '} catch {', 'continue', 'try Out('];
    let from = 0;
    for (const step of wanted) {
      const at = steps.findIndex((line, index) => index >= from && line.startsWith(step));
      assert.ok(at >= 0, `${step} is there, in this order`);
      from = at + 1;
    }
  });

  it('says that /ErrorStdOut covers load-time errors only, and what keeps the run-time ones off the desktop', () => {
    assert.match(source, /OnError\(Uncaught\)/);
    assert.match(source, /ExitApp\(1\)/);
    assert.match(source, /^; .*run-time error.*OnError.*ExitApp/m, 'a comment in the script says how a run-time error is kept off the desktop');
  });

  it('defines the functions and the class it calls', () => {
    for (const name of ['drive', 'remote', 'waitforpage', 'pageof', 'settreebox', 'closewindows']) assert.ok(defined.has(name), `${name} is not defined at the left margin`);
  });

  it('assigns no variable under the name of a function or a class, in any letter case', () => {
    assert.ok(assigned.length > 20, 'the scan found the assignments');
    assert.deepEqual(
      assigned.filter((name) => defined.has(name.toLowerCase())),
      [],
    );
  });
});

