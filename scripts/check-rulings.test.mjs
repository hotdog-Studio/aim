// Tests for scripts/check-rulings.mjs, and the check itself over this checkout: every ruling number cited in code or tests has a live
// register entry (RX-10). Run with `node --test scripts/check-rulings.test.mjs` (`corepack pnpm test:scripts` runs every scripts/*.test.mjs).
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { check, citations, isDead, isHistory, load, parseRegister, replacements } from './check-rulings.mjs';

const REGISTER = [
  '# Rulings register',
  '### GC1 — build/CI — HOLDS',
  '### R1 — worker — HOLDS',
  '### R2 — worker — SUPERSEDED (by R3)',
  '### R3 — worker — HOLDS (narrowed by R9)',
  '### R4 — process — LOST',
  '### R5 — web — RETIRED (owner D1)',
  '### R6 — web — UNUSED',
  '### R7 — web — SUPERSEDED (by Task 9, item 2)',
  'R99 appears in a paragraph, not a heading',
].join('\n');
const entries = parseRegister(REGISTER);
const refusals = (text) => check(entries, [{ file: 'x.ts', text }]).refused.map((r) => `${r.line}:R${r.n}`);

describe('parseRegister', () => {
  it('reads the number and the status of every R heading, and nothing else', () => {
    assert.deepEqual([...entries.keys()], [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(entries.get(3), 'HOLDS (narrowed by R9)');
    assert.equal(entries.get(2), 'SUPERSEDED (by R3)');
  });

  it('classifies statuses: SUPERSEDED and LOST are dead, RETIRED and UNUSED are history, the rest live', () => {
    assert.deepEqual([isDead('SUPERSEDED (by R3)'), isDead('LOST (rule recoverable)'), isDead('HOLDS'), isDead('RETIRED (D38)')], [true, true, false, false]);
    assert.deepEqual([isHistory('RETIRED (D38)'), isHistory('UNUSED'), isHistory('PROCESS')], [true, true, false]);
  });

  it('names the replacement of a superseded entry, never the entry itself', () => {
    assert.deepEqual(replacements(2, 'SUPERSEDED (by R3)'), [3]);
    assert.deepEqual(replacements(521, 'SUPERSEDED (by R521 amended, owner decision 2)'), []);
    assert.deepEqual(replacements(7, 'SUPERSEDED (by Task 9, item 2)'), []);
  });
});

describe('citations', () => {
  it('finds R words with their line, both ends of a range, and a number followed by punctuation', () => {
    const found = citations('a\n// see R81, R743.\nit("x (R800-R933)")\nR480(a)').map((c) => `${c.line}:R${c.n}`);
    assert.deepEqual(found, ['2:R81', '2:R743', '3:R800', '3:R933', '4:R480']);
  });

  it('leaves other tokens alone: model names, identifiers, R0, a number glued to letters', () => {
    const text = [
      "Model: 'Canon EOS R5',",
      "camera: 'R5',",
      'const HDR2 = 1; const R2_BUCKET = 2; const R3D = 3;',
      'pto line: R0 S25,1788',
      'a.R7.b',
    ].join('\n');
    assert.deepEqual(citations(text).map((c) => c.n), [7]);
  });
});

describe('check', () => {
  it('lets a live entry through', () => {
    assert.deepEqual(refusals('// R1 and R3 hold'), []);
  });

  it('refuses a number with no entry, a LOST entry and a SUPERSEDED entry', () => {
    assert.deepEqual(refusals('R1\nR4\nR8\nR2 old'), ['2:R4', '3:R8', '4:R2']);
    const why = check(entries, [{ file: 'x.ts', text: 'R4' }]).refused[0].why;
    assert.match(why, /LOST/);
  });

  it('lets a superseded number stand beside its replacement on the same line', () => {
    assert.deepEqual(refusals('// R3, which amends R2'), []);
    assert.deepEqual(refusals('// R2 (see R3)\n// R2 alone'), ['2:R2']);
    assert.deepEqual(refusals('// R7 names no number to cite instead'), ['1:R7']);
  });

  it('skips a quoted camera model only on a line that names a camera or a model, and still checks any other quoted R number', () => {
    assert.deepEqual(refusals("const camera = 'R2';"), []);
    assert.deepEqual(refusals("{ Model: 'R2' }"), []);
    assert.deepEqual(refusals("const x = 'R2';"), ['1:R2']);
    assert.deepEqual(refusals('expect(id).toBe("R4");'), ['1:R4']);
    assert.deepEqual(refusals('it("keeps `R2` quoted", () => {});'), ['1:R2']);
  });

  it('lists a retired or unused number as history without refusing it', () => {
    const { refused, history } = check(entries, [{ file: 'x.ts', text: 'R5\nR6' }]);
    assert.deepEqual(refused, []);
    assert.deepEqual(history.map((h) => h.n), [5, 6]);
  });
});

describe('this checkout', () => {
  it('cites no ruling that is missing from the register, superseded or lost', () => {
    const { entries: register, files } = load(path.resolve(import.meta.dirname, '..'));
    assert.ok(register.size > 900, `the register has ${register.size} entries`);
    assert.ok(files.length > 500, `${files.length} source files were read`);
    const { refused } = check(register, files);
    assert.deepEqual(refused.map((r) => `${r.file}:${r.line} R${r.n} ${r.why}`), []);
  });
});
