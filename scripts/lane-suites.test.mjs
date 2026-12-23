// Tests for the real-tool lane's suite list: every worker test that runs against a real binary is in it, so a new one
// cannot be left out of the gate by forgetting it (scripts/lane-suites.mjs).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { allowedSkipMatchers, HUGIN_SUITES, LANE_ALLOWED_SKIPS, LANE_SUITES, NOT_LANE_SUITES, WINDOWS_ALLOWED_SKIPS, WINDOWS_WHOLE_SUITES } from './lane-suites.mjs';

const ROOT = join(import.meta.dirname, '..');

/** Every `*.test.ts` under apps/worker, as paths from the repo root with `/`. */
async function workerTests() {
  const entries = await readdir(join(ROOT, 'apps', 'worker'), { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.test.ts') && !e.parentPath.includes('node_modules'))
    .map((e) => join(e.parentPath, e.name).slice(ROOT.length + 1).split('\\').join('/'));
}

describe('the real-tool lane suites', () => {
  it('names files that exist, each once', () => {
    for (const suite of LANE_SUITES) assert.ok(existsSync(join(ROOT, suite)), `${suite} does not exist`);
    assert.equal(new Set(LANE_SUITES).size, LANE_SUITES.length);
    for (const suite of Object.keys(NOT_LANE_SUITES)) assert.ok(existsSync(join(ROOT, suite)), `${suite} does not exist`);
  });

  it('holds every worker test that looks for a real binary with commandExists(), bar the ones that say why not', async () => {
    const missing = [];
    for (const file of await workerTests()) {
      if (LANE_SUITES.includes(file) || file in NOT_LANE_SUITES) continue;
      if (readFileSync(join(ROOT, file), 'utf8').includes('commandExists(')) missing.push(file);
    }
    assert.deepEqual(missing, [], 'add these to LANE_SUITES in scripts/lane-suites.mjs (or to NOT_LANE_SUITES with the reason)');
  });

  it('lets only the owner-fixture cases skip, each as a pattern that still matches a title in a lane suite', () => {
    assert.ok(LANE_ALLOWED_SKIPS.every((re) => re instanceof RegExp));
    assert.ok(LANE_ALLOWED_SKIPS.some((re) => re.test("apps/worker/src/transforms/dng.lane.test.ts the owner's RAW files > x")));
    assert.ok(!LANE_ALLOWED_SKIPS.some((re) => re.test('apps/worker/src/exporters/restic.lane.test.ts is the release the Dockerfile pins')));
    // Titles are written in the source with an escaped apostrophe: the JUnit name has the plain one.
    const sources = LANE_SUITES.map((suite) => readFileSync(join(ROOT, suite), 'utf8').replaceAll(String.raw`\'`, "'"));
    for (const re of LANE_ALLOWED_SKIPS) {
      assert.ok(
        sources.some((source) => re.test(source)),
        `no lane suite holds a title for the allowed skip ${re}`,
      );
    }
  });

  it('has no runtime skip in a lane suite, which vitest does not write as a skipped case (a skipIf or runIf is what the lane sees)', () => {
    const runtimeSkip = /(?:ctx|context|task|t)\.skip\(|\b(?:it|test|describe)\.skip\(/;
    const found = LANE_SUITES.filter((suite) => runtimeSkip.test(readFileSync(join(ROOT, suite), 'utf8')));
    assert.deepEqual(found, [], 'a runtime ctx.skip() is invisible to scripts/junit-skips.mjs --lane: use skipIf/runIf');
  });
});

describe("the suite of ExifTool on the app's own Perl", () => {
  const SUITE = 'apps/worker/src/exiftool-options.lane.test.ts';

  it('is a lane suite, so both passes of the Linux lane run it and a Linux lane that cannot find the Perl set fails instead of skipping', () => {
    assert.ok(LANE_SUITES.includes(SUITE));
    const source = readFileSync(join(ROOT, SUITE), 'utf8');
    assert.doesNotMatch(source, /commandExists\(/, 'it finds the set by the fetched folder, not by a program on PATH');
    assert.ok(!LANE_ALLOWED_SKIPS.some((re) => re.test(`${SUITE} ExifTool on the shipped Perl, with a perl that fails first on PATH > reads`)), 'no Linux skip is allowed for it');
  });

  it('may run no case on Windows only, as a whole suite, for the reason that no Perl is fetched there', () => {
    const entries = WINDOWS_ALLOWED_SKIPS.filter((entry) => entry.suite === SUITE);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].whole, true);
    assert.match(entries[0].reason, /no Perl is fetched/);
    assert.deepEqual(WINDOWS_WHOLE_SUITES, [SUITE]);
  });
});

describe('the Windows allow-list: what can NOT exist on Windows, each with its reason', () => {
  /** The entries that name one case by its title, and those that name a whole suite with no Windows form. */
  const cases = WINDOWS_ALLOWED_SKIPS.filter((entry) => entry.whole !== true);
  const wholes = WINDOWS_ALLOWED_SKIPS.filter((entry) => entry.whole === true);

  it('gives every entry a suite of the lane and a reason of its own, and either a title pattern or `whole: true`, never both and never neither', () => {
    assert.ok(WINDOWS_ALLOWED_SKIPS.length > 0);
    for (const entry of WINDOWS_ALLOWED_SKIPS) {
      assert.ok(LANE_SUITES.includes(entry.suite), `${entry.suite} is not a lane suite`);
      assert.equal(typeof entry.reason, 'string');
      assert.ok(entry.reason.trim().length >= 20, `${entry.suite}: the reason is missing or too short to be one`);
      if (entry.whole === true) assert.equal(entry.title, undefined, `${entry.suite}: a whole-suite entry has no title`);
      else assert.ok(entry.title instanceof RegExp, `${entry.suite}: the entry is neither whole nor names a case title`);
      assert.ok(entry.whole === undefined || entry.whole === true, `${entry.suite}: whole is true or absent`);
    }
    const reasons = WINDOWS_ALLOWED_SKIPS.map((e) => e.reason);
    assert.equal(new Set(reasons).size, reasons.length, 'a reason copied from another entry is not a reason');
  });

  it('names a suite that exists and a title that is still in it, so an entry cannot outlive its test', () => {
    for (const entry of WINDOWS_ALLOWED_SKIPS) assert.ok(existsSync(join(ROOT, entry.suite)), `${entry.suite} does not exist`);
    for (const entry of cases) {
      const source = readFileSync(join(ROOT, entry.suite), 'utf8').replaceAll(String.raw`\'`, "'");
      assert.ok(entry.title.test(source), `${entry.suite} holds no title for ${entry.title}`);
    }
  });

  it('allows a skip only in the suite the entry names, and not the Linux list’s own cases twice', () => {
    const [entry] = cases;
    const matchers = allowedSkipMatchers(cases);
    // The text of a title as the suite's source holds it (a case's name in the JUnit report is that text).
    const source = readFileSync(join(ROOT, entry.suite), 'utf8').replaceAll(String.raw`\'`, "'");
    const title = entry.title.exec(source)[0];
    assert.ok(matchers.some((m) => m.test(`${entry.suite.replace('apps/worker/', '')} ${title}`)), 'relative to the project root');
    assert.ok(matchers.some((m) => m.test(`${entry.suite} ${title}`)), 'relative to the repo root');
    assert.ok(!matchers.some((m) => m.test(`apps/worker/src/thumbs.test.ts ${title}`)), 'the same title in another suite is not allowed');
  });

  it('does not allow what is merely red: no case entry covers a suite’s every case', () => {
    for (const entry of cases) {
      assert.ok(!entry.title.test('x'), `${entry.suite}: the title pattern matches anything`);
      assert.ok(entry.title.source.length >= 12, `${entry.suite}: the title pattern is too loose to be one case`);
    }
  });

  it('lists the whole suites once each, as WINDOWS_WHOLE_SUITES, and gives a suite either its cases or the whole of it', () => {
    assert.ok(wholes.length > 0);
    assert.deepEqual(WINDOWS_WHOLE_SUITES, wholes.map((entry) => entry.suite));
    assert.equal(new Set(WINDOWS_WHOLE_SUITES).size, WINDOWS_WHOLE_SUITES.length);
    for (const suite of WINDOWS_WHOLE_SUITES) assert.ok(!cases.some((entry) => entry.suite === suite), `${suite} is a whole-suite entry and has case entries too`);
  });

  it('lets a whole-suite entry allow any case of its suite, and no case of another', () => {
    const [entry] = wholes;
    const matchers = allowedSkipMatchers(wholes);
    assert.ok(matchers.some((m) => m.test(`${entry.suite} any case at all`)));
    assert.ok(matchers.some((m) => m.test(`${entry.suite.replace('apps/worker/', '')} any case at all`)));
    assert.ok(!matchers.some((m) => m.test('apps/worker/src/thumbs.test.ts any case at all')));
  });
});

describe("the suites that skip when Hugin's installer did not unpack", () => {
  it('are the lane suites that start Hugin programs, and exactly those: each one asks for a Hugin program and every other suite asks for none', () => {
    const hugin = /'(?:align_image_stack|enfuse|enblend|pto_gen|cpfind|hugin_executor)'/;
    const asking = LANE_SUITES.filter((suite) => hugin.test(readFileSync(join(ROOT, suite), 'utf8')));
    assert.deepEqual([...HUGIN_SUITES].toSorted((a, b) => a.localeCompare(b)), asking.toSorted((a, b) => a.localeCompare(b)));
    for (const suite of HUGIN_SUITES) assert.ok(LANE_SUITES.includes(suite), suite);
  });
});

describe('the hooks of the suites that make their fixtures with real programs on a slow agent', () => {
  it('carry their own bound in the file: the focus stack, HDR and panorama suites close every beforeAll and afterAll with HOOK_MS', () => {
    for (const suite of ['focus-stack', 'hdr', 'panorama']) {
      const text = readFileSync(join(ROOT, `apps/worker/src/transforms/${suite}.lane.test.ts`), 'utf8');
      const hooks = text.match(/^ {2}(?:beforeAll|afterAll)\(/gm) ?? [];
      assert.equal(hooks.length, 2, `${suite}: expected a beforeAll and an afterAll`);
      assert.equal(text.match(/^ {2}\}, HOOK_MS\);$/gm)?.length, 2, `${suite}: each hook ends with HOOK_MS`);
      assert.match(text, /^const HOOK_MS = \d{3}_000;$/m, `${suite}: HOOK_MS is a number of seconds written out`);
    }
  });
});
