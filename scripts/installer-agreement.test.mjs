// Where the pieces of the installer's tool choice meet: the installer's generator (scripts/installer-components.mjs and apps/desktop/build/installer.nsh), the worker that reads
// the record the installer writes (apps/worker/src/tools.ts), and the lane's install check (scripts/install-check.mjs and install-check.ahk). Each piece has tests of its own; these
// fail when one of them moves without the others: a tool word, a key, the record's name, folder or first line, a heading or a box. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { URL } from 'node:url';
import { COMPONENTS_HEADING, RUN_BOX, SIGN_IN_BOX, recordBytes, recordProblems } from './install-check.mjs';
import { OPTIONAL_NAMES, RECORD_COMMENT, installerComponents, renderComponentsInclude } from './installer-components.mjs';
import { loadManifest } from './tools-manifest.mjs';

const worker = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
const { LEFT_OUT_FILE, LEFT_OUT_ITEMS, LEFT_OUT_PROGRAMS, leftOutPrograms, parseLeftOut } = worker;

const sorted = (list) => [...list].toSorted((a, b) => a.localeCompare(b));
const read = (...parts) => readFileSync(new URL(`../${parts.join('/')}`, import.meta.url), 'utf8');

const components = installerComponents({ manifest: loadManifest(), aimVersion: '1.19.18', exiftoolVersion: '13.59.3' });
const include = renderComponentsInclude(components);
const installer = read('apps', 'desktop', 'build', 'installer.nsh');
const drive = read('scripts', 'install-check.ahk');

/** The block of a generated macro, between its `!macro` line and `!macroend`. */
const macro = (name) => new RegExp(String.raw`^!macro ${name}\n([\s\S]*?)^!macroend$`, 'm').exec(include)?.[1] ?? '';
/** The value of a `!define NAME "value"` line of a source, with NSIS's `\\` for a backslash left as written. */
const defined = (source, name) => new RegExp(String.raw`^\s*!define ${name} "([^"]*)"$`, 'm').exec(source)?.[1];

describe('the installer\'s tool words and the worker\'s', () => {
  it('are the same keys with the same word each: the installer\'s OPTIONAL_NAMES equal the worker\'s LEFT_OUT_ITEMS', () => {
    assert.deepEqual(sorted(Object.keys(OPTIONAL_NAMES)), sorted(Object.keys(LEFT_OUT_ITEMS)));
    for (const [key, word] of Object.entries(OPTIONAL_NAMES)) assert.equal(LEFT_OUT_ITEMS[key], word, `the word for '${key}'`);
  });

  it('are the page\'s optional lines: one line per key, labelled with that word', () => {
    assert.deepEqual(components.optional.map((line) => line.id), Object.keys(LEFT_OUT_ITEMS));
    for (const line of components.optional) assert.equal(line.label, LEFT_OUT_ITEMS[line.id], line.id);
  });

  it('name no key the worker has no programs for, and leave none out', () => {
    assert.deepEqual(sorted(Object.keys(OPTIONAL_NAMES)), sorted(Object.keys(LEFT_OUT_PROGRAMS)));
  });
});

describe('the record the installer writes and the worker reads', () => {
  const tickedOff = components.optional.map((line) => line.id);
  /** What the generated install section writes when every optional tool was unticked: the comment line, then one key per line, each ended CRLF (read from the generated text, not rebuilt from the table). */
  const written = () => {
    const block = macro('aimWriteLeftOut');
    const first = /FileWrite \$0 "(.*)\$\\r\$\\n"$/m.exec(block)?.[1];
    const keys = [...block.matchAll(/StrCpy \$R9 "\$R9([a-z]+)\$\\r\$\\n"/g)].map((match) => match[1]);
    assert.ok(first !== undefined && keys.length > 0, 'the macro writes a comment line and some keys');
    return [first, ...keys].map((line) => `${line}\r\n`).join('');
  };

  it('is named, kept and started as the worker reads it: the file name, its folder, and a first line that is a comment to the worker', () => {
    const relative = defined(include, 'AIM_RECORD_PATH');
    assert.equal(path.win32.basename(relative ?? ''), LEFT_OUT_FILE);
    assert.equal(path.win32.dirname(relative ?? ''), String.raw`resources\aim\tools\win32-x64`, 'the folder the desktop shell gives the worker as AIM_BUNDLED_TOOLS_DIR');
    assert.match(read('apps', 'desktop', 'src', 'server.ts'), /AIM_BUNDLED_TOOLS_DIR: p\.join\(options\.aimDir, 'tools', `win32-\$\{options\.arch\}`\)/);
    assert.ok(RECORD_COMMENT.startsWith('#'), 'the worker skips a line that starts with #');
    assert.ok(written().startsWith(`${RECORD_COMMENT}\r\n`));
    assert.deepEqual(parseLeftOut(RECORD_COMMENT), { keys: [], unknown: [] });
  });

  it('has only keys the worker knows and every key the page can untick: the generator\'s possible keys are the worker\'s LEFT_OUT_PROGRAMS keys', () => {
    const text = written();
    const parsed = parseLeftOut(text);
    assert.deepEqual(parsed.unknown, [], 'no word of the record is unknown to the worker');
    assert.deepEqual(sorted(parsed.keys), sorted(Object.keys(LEFT_OUT_PROGRAMS)));
    assert.deepEqual(sorted(tickedOff), sorted(Object.keys(LEFT_OUT_PROGRAMS)));
  });

  it('reads back as the programs of each tool: the worker, given the generated record in the folder the installer names, leaves out every program of every key', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'left-out-agreement-'));
    try {
      writeFileSync(path.join(folder, path.win32.basename(defined(include, 'AIM_RECORD_PATH') ?? '')), written());
      const lines = [];
      const left = leftOutPrograms(folder, (line) => lines.push(line));
      assert.deepEqual(lines, []);
      assert.deepEqual(sorted(left), sorted(Object.values(LEFT_OUT_PROGRAMS).flat()));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('is the record the install check expects, byte for byte, and under the name it looks for', () => {
    assert.deepEqual(Buffer.from(written(), 'latin1'), recordBytes(tickedOff));
    assert.deepEqual(recordProblems(Buffer.from(written(), 'latin1'), tickedOff), []);
    assert.ok(recordProblems(undefined, tickedOff)[0].startsWith(`${LEFT_OUT_FILE} `), 'the check names the file as the worker does');
    for (const subset of [[], ['hugin'], ['rclone', 'dnglab']]) {
      const folder = mkdtempSync(path.join(tmpdir(), 'left-out-agreement-'));
      try {
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, LEFT_OUT_FILE), recordBytes(subset));
        assert.deepEqual(sorted(leftOutPrograms(folder, () => undefined)), sorted(subset.flatMap((key) => LEFT_OUT_PROGRAMS[key])), subset.join(' '));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }
  });
});

describe('the install check and the installer\'s words', () => {
  it('look for the components page\'s heading and the Finish page\'s two boxes as installer.nsh sets them', () => {
    assert.equal(defined(installer, 'MUI_PAGE_HEADER_TEXT'), COMPONENTS_HEADING);
    assert.equal(defined(installer, 'MUI_FINISHPAGE_RUN_TEXT'), RUN_BOX);
    assert.equal(defined(installer, 'MUI_FINISHPAGE_SHOWREADME_TEXT'), SIGN_IN_BOX);
  });

  it('drive the same two boxes by the same words in the AutoHotkey script', () => {
    assert.ok(drive.includes(`["${RUN_BOX}", "${SIGN_IN_BOX}"]`), 'the script lists the boxes it reads');
    assert.ok(drive.includes(`SetBox(finish, "${RUN_BOX}"`));
    assert.ok(drive.includes(`SetBox(finish, "${SIGN_IN_BOX}"`));
    assert.ok(drive.includes(`WaitCtl(finish, "Button", "${RUN_BOX}"`));
  });

  it('expect the lines the generator makes: four required ones, then the optional ones, nine in all, which is the tree the script reads', () => {
    assert.deepEqual(components.required.map((line) => line.label), ['AIM', 'Node.js', 'ExifTool', 'Visual C++ Runtime']);
    assert.equal(components.required.length + components.optional.length, 9);
    assert.match(drive, /tree of nine lines/);
  });

  it('refuse /allusers where the installer does: the argument the check passes is the one installer.nsh refuses, and it quits with a non-zero level', () => {
    const hook = /!macro preInit\n([\s\S]*?)!macroend/.exec(installer)?.[1] ?? '';
    assert.ok(hook.includes('"/allusers"'));
    assert.match(hook, /SetErrorLevel 1\s+Quit/);
    assert.match(read('scripts', 'install-check.mjs'), /ALL_USERS_ARGS = \['\/allusers', '\/S'\]/);
  });
});
