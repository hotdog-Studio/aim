import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALLOWED_OPERATIONS, isDeniedOperation } from '../packets.ts';

/**
 * The static guard on the maker modules (Task 203). A maker's own operation codes are the one place where the read-only rule could leak:
 * the session's deny-list cannot know which vendor codes (0x9000 and up) change a camera, so each maker file is pinned here to its EXACT
 * set of operation codes.
 *
 * WHAT IS THE CONTROL. The control is the review trigger: a file that appears under `makers/` (any depth, any script extension) fails
 * the first test until its row is added to `PINNED`, and that edit is what a reviewer reads: each code, its name, what it does, its source,
 * and "reads only" or the owner's yes. The content checks below are a convenience against accidents and the obvious evasions, not a proof:
 * a determined author can always hide a number from a lexical scan, which is why the row and the review exist.
 *
 * WHAT IT FLAGS, AND WHY.
 *  - an operation code written as a hex, binary or octal literal in 0x1000-0x1fff or 0x9000-0x9fff, or as a decimal literal in 0x9000-0x9fff
 *    (36864-40959): the codes of the pinned set must match the file both ways. Plain decimals below that (5000, 4096, 8191) are ordinary numbers
 *    (timeouts, sizes) and are NOT read as codes; a code is written in hex.
 *  - a hex, binary or octal literal next to an arithmetic or bitwise operator (`0x9201 + 1`, `0x90 << 8`): a code is written whole, never built.
 *  - `parseInt`, `eval`, `Function(`, `fromCharCode`: a code built at run time.
 *  - any import that is not `../session.ts`, `../packets.ts` or a sibling in `makers/` (single or double quotes, `import()`, `require`): codes
 *    imported from outside the directory would hide from the scan, and a node module could write or open a socket.
 *  - `encodeOperationRequest`, `netConnect`, `createConnection`, `.connect(`: a maker module does its I/O only through `session.send`.
 *  - an operation name that writes, deletes, captures, switches a mode, or sends a profile or a firmware, and any data-phase builder.
 *  - any code on the deny-list, even when somebody pins it.
 *
 * Task 203's findings built NO maker module: Sony and current Nikon bodies are "not supported over the network; use USB", and Canon and
 * older Nikon use the standard client only, so the pinned table is empty and any file in `makers/` fails here.
 */

const DIR = import.meta.dirname;
const SCRIPT = /\.(?:[cm]?[jt]s|tsx?)$/;

/** Maker file (relative to `makers/`, forward slashes) -> the exact operation codes it may name (each documented beside its definition, each "reads only" or owner-approved). */
const PINNED: Readonly<Record<string, readonly number[]>> = {};

/** A hex, binary or octal literal, or a decimal one (digits with `_`). */
const NUMBER = /\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*)\b/g;
const NAMES = /\b(?:DeleteObject|SendObject|SendObjectInfo|FormatStore|ResetDevice|SetDevicePropValue|ResetDevicePropValue|MoveObject|CopyObject|SetObjectPropValue|InitiateCapture|TerminateOpenCapture|PowerDown|SelfTest|RemoteRelease|SetRemoteMode|SetUILock|SendProfileData|SetProfileData|DeleteProfile|UpdateFirmware|SetExtDevicePropValue|ControlDevice)\b/;
const SOCKETS = /\b(?:encodeOperationRequest|netConnect|createConnection)\b|\.connect\(/;
const RUNTIME_BUILT = /\b(?:parseInt|eval|fromCharCode)\b|\bFunction\s*\(/;
const DATA_PHASE = /\b(?:StartData|EndData|encodeStartData|encodeData|sendData|dataOut)\b/;
/** A prefixed literal (0x, 0b, 0o) with an arithmetic or bitwise operator right before or after it. */
const BUILT_CODE = /(?:0[xXbBoO][\da-fA-F_]+)\s*(?:<<|>>>?|[+\-*/%|&^])|(?:<<|>>>?|[+\-*/%|&^])\s*0[xXbBoO][\da-fA-F_]/;
/** Every module specifier a file imports or requires: `from '…'`, `from "…"`, `import('…')`, `require('…')`. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"`])([^'"`]*)\1/g;
const ALLOWED_SPECIFIERS = new Set(['../session.ts', '../packets.ts']);
/** A computed specifier (`import(name)`, `require(name)`) cannot be read at all. */
const COMPUTED_IMPORT = /\b(?:import|require)\s*\(\s*[^'"`\s)]/;

const codeOf = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join('\n');

const toNumber = (literal: string): number => Number(literal.replaceAll('_', ''));

/** The operation-code literals of a source: hex, binary or octal in 0x1000-0x1fff or 0x9000-0x9fff, and decimal only in 0x9000-0x9fff. */
const operationLiterals = (text: string): number[] =>
  [...codeOf(text).matchAll(NUMBER)]
    .filter((m) => /^0[xXbBoO]/.test(m[0]) || toNumber(m[0]) >= 0x9000)
    .map((m) => toNumber(m[0]))
    .filter((n) => (n >= 0x1000 && n <= 0x1fff) || (n >= 0x9000 && n <= 0x9fff));

const hexList = (codes: readonly number[]): string => codes.map((c) => '0x' + c.toString(16)).join(', ');

const specifiersOf = (text: string): string[] => [...codeOf(text).matchAll(SPECIFIER)].map((m) => m[2] as string);
const allowedSpecifier = (specifier: string): boolean => ALLOWED_SPECIFIERS.has(specifier) || /^\.\/[\w-]+\.ts$/.test(specifier);

/** What each pattern means when it matches a maker file's code. */
const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [NAMES, 'names an operation that writes, deletes, captures, switches a mode or sends a profile or a firmware'],
  [BUILT_CODE, 'builds a number with an operator next to a hex, binary or octal literal: write each operation code whole'],
  [RUNTIME_BUILT, 'builds something at run time (parseInt, eval, Function, fromCharCode): write each operation code as a literal'],
  [COMPUTED_IMPORT, 'has an import or require whose module is not a literal'],
  [SOCKETS, 'names the packet encoder or a socket: a maker module does its I/O only through session.send'],
  [DATA_PHASE, 'builds a data phase: the session has no data-out path by design'],
];

/** What is wrong with the codes a file names against the codes it is pinned to (undefined: the file is not pinned at all). */
function codeProblems(name: string, text: string, pinned: readonly number[] | undefined): string[] {
  const problems: string[] = [];
  if (pinned === undefined) problems.push(`${name} is not pinned: add its row to PINNED with each code's name, meaning, source and "reads only"`);
  const found = [...new Set(operationLiterals(text))].toSorted((a, b) => a - b);
  const expected = [...new Set(pinned ?? [])].toSorted((a, b) => a - b);
  if (found.join() !== expected.join()) problems.push(`${name} names codes [${hexList(found)}] but is pinned to [${hexList(expected)}]`);
  for (const c of found) if (isDeniedOperation(c)) problems.push(`${name} names 0x${c.toString(16)}, which is on the deny-list`);
  for (const c of expected) if (isDeniedOperation(c) || ALLOWED_OPERATIONS.has(c)) problems.push(`${name} is pinned to 0x${c.toString(16)}, which is denied or already one of the nine`);
  return problems;
}

/** Everything wrong with one maker file's source, given the codes it is pinned to (undefined: the file is not pinned at all). */
function problemsOf(name: string, text: string, pinned: readonly number[] | undefined): string[] {
  const code = codeOf(text);
  const imports = specifiersOf(text)
    .filter((specifier) => !allowedSpecifier(specifier))
    .map((specifier) => `${name} imports '${specifier}': a maker file imports only ../session.ts, ../packets.ts and its siblings in makers/`);
  const rules = RULES.filter(([pattern]) => pattern.test(code)).map(([, message]) => `${name} ${message}`);
  return [...codeProblems(name, text, pinned), ...imports, ...rules];
}

/** Every script file under `makers/` at any depth, except tests, relative to `makers/`. */
function makerFiles(dir = DIR, prefix = ''): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) return makerFiles(path.join(dir, entry.name), `${relative}/`);
    return SCRIPT.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name) ? [relative] : [];
  });
}

describe('the maker modules of the PTP/IP client are pinned to their exact operation codes (static guard)', () => {
  it('holds exactly the maker files that are pinned: today none, because no maker module was built', () => {
    expect(makerFiles().toSorted()).toEqual(Object.keys(PINNED).toSorted());
  });

  it('finds no problem in any maker file that exists', () => {
    for (const file of makerFiles()) expect(problemsOf(file, readFileSync(path.join(DIR, file), 'utf8'), PINNED[file]), file).toEqual([]);
  });

  it('pins no code that is denied, already allowed, or not an operation code', () => {
    for (const [file, codes] of Object.entries(PINNED)) {
      for (const code of codes) {
        expect(isDeniedOperation(code), `${file} 0x${code.toString(16)}`).toBe(false);
        expect(ALLOWED_OPERATIONS.has(code), `${file} 0x${code.toString(16)}`).toBe(false);
        expect(code >= 0x9000 && code <= 0x9fff, `${file} 0x${code.toString(16)} is a vendor code`).toBe(true);
      }
    }
  });
});

describe('the guard itself (it must bite when a maker file is added, and must not bite on ordinary numbers)', () => {
  it('accepts a source that names exactly its pinned codes, in comments too', () => {
    const source = "// 0x9999 would be a denied-looking number in a comment\nimport type { PtpIpSession } from '../session.ts';\nexport const CODES = [0x9201, 0x9202];\n";
    expect(problemsOf('sony.ts', source, [0x9201, 0x9202])).toEqual([]);
  });

  it('flags a file that is not pinned at all', () => {
    expect(problemsOf('sony.ts', 'export const X = 1;', undefined).join()).toContain('is not pinned');
  });

  it('flags a code that is not in the pinned list, in every notation: hex, padded, separators, binary, octal, and decimal in the vendor range', () => {
    for (const spelled of ['0x9203', '0x92_03', '0x00009203', '0b1001001000000011', '0o111003', '37379']) {
      expect(problemsOf('canon.ts', `export const C = [0x9201, ${spelled}];`, [0x9201]).join(), spelled).toContain('names codes');
    }
    // The 0x1xxx range (standard operations) is read in hex, binary and octal as well.
    expect(problemsOf('canon.ts', 'export const C = [0x1007];', []).join()).toContain('names codes');
    expect(problemsOf('canon.ts', 'export const C = [0b1000000000111];', []).join()).toContain('names codes');
  });

  it('does not read an ordinary number as a code: timeouts, sizes, ports, response and event codes', () => {
    const source = 'export const N = [5000, 4096, 8191, 10_000, 15_740, 36863, 40960, 0x2001, 0x4002, 0x3801, 0xfff, 0x2000];';
    expect(operationLiterals(source)).toEqual([]);
    expect(problemsOf('canon.ts', `import type { MakerSteps } from '../session.ts';\n${source}`, [])).toEqual([]);
  });

  it('flags a pinned code that the file no longer names (the list and the file must agree both ways)', () => {
    expect(problemsOf('canon.ts', 'export const C = [0x9201];', [0x9201, 0x9202]).join()).toContain('names codes');
  });

  it('flags every deny-list code, even when somebody pins it', () => {
    for (const code of [0x100b, 0x1019, 0x9804, 0x9808, 0x9811, 0x95c2, 0x95c5]) {
      const found = problemsOf('nikon.ts', `export const C = [0x${code.toString(16)}];`, [code]).join();
      expect(found, code.toString(16)).toContain('deny-list');
      expect(found, code.toString(16)).toContain('denied or already one of the nine');
    }
  });

  it('flags a code built by arithmetic or at run time, which a literal scan would not see whole', () => {
    for (const built of ['0x9201 + 1', '0x90 << 8', '1 + 0x9201', '0x9200 | 2', '0b1001 << 12']) {
      expect(problemsOf('sony.ts', `export const C = ${built};`, []).join(), built).toContain('builds a number');
    }
    for (const built of ["parseInt('9202', 16)", "eval('0x9202')", 'String.fromCharCode(1)', "new Function('return 1')"]) {
      expect(problemsOf('sony.ts', `export const C = ${built};`, []).join(), built).toContain('at run time');
    }
    expect(problemsOf('sony.ts', 'export const T = 10_000 * 3 + 1;', [])).toEqual([]);
  });

  it('flags every import that leaves the allowed three: another file outside makers/, a node module in either quote style, a dynamic import, a require, a computed one', () => {
    for (const bad of [
      "import { LIST } from '../vendor-ops.ts';",
      "import { Z } from '../../elsewhere.ts';",
      'import net from "node:net";',
      "import { writeFile } from 'node:fs';",
      "import dns from 'node:dns';",
      "const m = await import('node:http2');",
      "const f = require('fs');",
      'export const x = import(name);',
    ]) {
      expect(problemsOf('canon.ts', bad, []).join(), bad).toMatch(/imports '|not a literal/);
    }
    for (const good of ["import type { PtpIpSession } from '../session.ts';", 'import { OP } from "../packets.ts";', "import { other } from './sony-helpers.ts';"]) {
      expect(problemsOf('canon.ts', good, []), good).toEqual([]);
    }
  });

  it('flags the packet encoder and a socket, and an operation name that writes', () => {
    expect(problemsOf('canon.ts', 'encodeOperationRequest(1, 2, [])', []).join()).toContain('packet encoder or a socket');
    expect(problemsOf('canon.ts', 'netConnect(host, port, signal)', []).join()).toContain('packet encoder or a socket');
    expect(problemsOf('canon.ts', 'socket.connect(port)', []).join()).toContain('packet encoder or a socket');
    expect(problemsOf('nikon.ts', 'await session.send(OP.SendProfileData);', []).join()).toContain('names an operation that writes');
    expect(problemsOf('canon.ts', 'const X = SetRemoteMode;', []).join()).toContain('names an operation that writes');
  });

  it('flags a data phase', () => {
    expect(problemsOf('sony.ts', 'channel.write(encodeStartData(1, payload));', []).join()).toContain('builds a data phase');
  });

  it('finds maker files at any depth and in any script extension, and never a test or a data file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-makers-guard-'));
    try {
      mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
      for (const name of ['sony.ts', 'notes.js', 'x.mjs', 'a/b/deep.mts', 'sony.test.ts', 'a/b/deep.test.mts', 'data.json', 'README.md']) writeFileSync(path.join(root, name), '');
      expect(makerFiles(root).toSorted()).toEqual(['a/b/deep.mts', 'notes.js', 'sony.ts', 'x.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads a code however it is written', () => {
    expect(operationLiterals('a = 0x9201; b = 37377; c = 0x92_01; d = 0x00009201; e = 0b1001001000000001; f = 0o111001; g = 0x2001; h = 15_740; i = 3; j = 4096')).toEqual([0x9201, 0x9201, 0x9201, 0x9201, 0x9201, 0x9201]);
  });
});
