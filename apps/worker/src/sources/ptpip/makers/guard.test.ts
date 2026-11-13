import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALLOWED_OPERATIONS, isDeniedOperation } from '../packets.ts';

/**
 * The static guard on the maker modules (Task 203). A maker's own operation codes are the one place where the read-only rule could leak:
 * the session's deny-list cannot know which vendor codes (0x9000 and up) change a camera, so each maker file is pinned here to its EXACT
 * set of operation codes. A new code in a maker file fails this test until the list below is edited, and that edit is what a review looks at:
 * the code, its name, what it does, its source, and "reads only" or the owner's yes (every code is also documented next to its definition).
 *
 * Task 203's findings (the task report) built NO maker module: Sony and Nikon are "not supported over the network; use USB", and Canon needs
 * nothing beyond the standard client. So the pinned table is empty, and any file that appears in `makers/` is unpinned and fails here, which is
 * the point: a module is added together with its row, its documentation and its responder mode, or not at all.
 */

const DIR = import.meta.dirname;

/** Maker file name -> the exact operation codes it may name (each one documented beside its definition, each "reads only" or owner-approved). */
const PINNED: Readonly<Record<string, readonly number[]>> = {};

const NUMBER = /\b(?:0[xX][\da-fA-F_]+|\d[\d_]*)\b/g;
const NAMES = /\b(?:DeleteObject|SendObject|SendObjectInfo|FormatStore|ResetDevice|SetDevicePropValue|ResetDevicePropValue|MoveObject|CopyObject|SetObjectPropValue|InitiateCapture|TerminateOpenCapture|PowerDown|SelfTest|RemoteRelease|SetRemoteMode|SetUILock|SendProfileData|SetProfileData|DeleteProfile|UpdateFirmware|SetExtDevicePropValue|ControlDevice)\b/;
/** A maker file may import nothing that writes: no packets of its own, no sockets, no files. */
const FORBIDDEN_IMPORTS = /from '(?:node:(?:fs|net|dgram|child_process|tls|http|https)|fs|net|child_process)(?:\/[\w.]+)?'/;

const codeOf = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join('\n');

/** The operation-code literals of a source, in any notation (hex, decimal, with separators, padded): 0x1000-0x1fff and 0x9000-0x9fff. */
const operationLiterals = (text: string): number[] =>
  [...codeOf(text).matchAll(NUMBER)]
    .map((m) => Number(m[0].replaceAll('_', '')))
    .filter((n) => (n >= 0x1000 && n <= 0x1fff) || (n >= 0x9000 && n <= 0x9fff));

const hexList = (codes: readonly number[]): string => codes.map((c) => '0x' + c.toString(16)).join(', ');

/** Everything wrong with one maker file's source, given the codes it is pinned to (undefined: the file is not pinned at all). */
function problemsOf(name: string, text: string, pinned: readonly number[] | undefined): string[] {
  const problems: string[] = [];
  if (pinned === undefined) problems.push(`${name} is not pinned: add its row to PINNED with each code's name, meaning, source and "reads only"`);
  const found = [...new Set(operationLiterals(text))].toSorted((a, b) => a - b);
  const expected = [...new Set(pinned ?? [])].toSorted((a, b) => a - b);
  if (found.join() !== expected.join()) problems.push(`${name} names codes [${hexList(found)}] but is pinned to [${hexList(expected)}]`);
  for (const code of found) if (isDeniedOperation(code)) problems.push(`${name} names 0x${code.toString(16)}, which is on the deny-list`);
  for (const code of expected) if (isDeniedOperation(code) || ALLOWED_OPERATIONS.has(code)) problems.push(`${name} is pinned to 0x${code.toString(16)}, which is denied or already one of the nine`);
  if (NAMES.test(codeOf(text))) problems.push(`${name} names an operation that writes, deletes, captures, switches a mode or sends a profile or a firmware`);
  if (FORBIDDEN_IMPORTS.test(codeOf(text))) problems.push(`${name} imports a file, socket or process module: a maker module does its I/O only through session.send`);
  if (/\b(?:StartData|EndData|encodeStartData|encodeData|sendData|dataOut)\b/.test(codeOf(text))) problems.push(`${name} builds a data phase: the session has no data-out path by design`);
  return problems;
}

const makerFiles = (): string[] => {
  try {
    return readdirSync(DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  } catch {
    return [];
  }
};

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

describe('the guard itself (it must bite when a maker file is added)', () => {
  it('accepts a source that names exactly its pinned codes, in comments too', () => {
    const source = '// 0x9999 would be a denied-looking number in a comment\nexport const CODES = [0x9201, 0x9202];\n';
    expect(problemsOf('sony.ts', source, [0x9201, 0x9202])).toEqual([]);
  });

  it('flags a file that is not pinned at all', () => {
    expect(problemsOf('sony.ts', 'export const X = 1;', undefined).join()).toContain('is not pinned');
  });

  it('flags a code that is not in the pinned list, whatever its notation', () => {
    for (const spelled of ['0x9203', '37379', '0x92_03', '0x00009203']) {
      expect(problemsOf('canon.ts', `export const C = [0x9201, ${spelled}];`, [0x9201]).join(), spelled).toContain('names codes');
    }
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

  it('flags an operation name that writes, and an import that could write or open a socket', () => {
    expect(problemsOf('nikon.ts', 'await session.send(OP.SendProfileData);', []).join()).toContain('names an operation that writes');
    expect(problemsOf('canon.ts', 'const X = SetRemoteMode;', []).join()).toContain('names an operation that writes');
    expect(problemsOf('canon.ts', "import { writeFile } from 'node:fs';", []).join()).toContain('imports a file, socket or process module');
    expect(problemsOf('canon.ts', "import net from 'node:net';", []).join()).toContain('imports a file, socket or process module');
  });

  it('flags a data phase', () => {
    expect(problemsOf('sony.ts', 'channel.write(encodeStartData(1, payload));', []).join()).toContain('builds a data phase');
  });

  it('reads a code however it is written: hex, decimal, with separators, padded', () => {
    expect(operationLiterals('a = 0x9201; b = 37377; c = 0x92_01; d = 0x00009201; e = 0x2001; f = 15_740; g = 3')).toEqual([0x9201, 0x9201, 0x9201, 0x9201]);
  });
});
