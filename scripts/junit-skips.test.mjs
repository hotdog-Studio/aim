// Tests for scripts/junit-skips.mjs: the skipped cases of a Vitest JUnit report, for the loop stage (UNSTABLE on a
// releasing branch) and the real-tool lane (a skipped suite is a red build).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { laneProblems, skippedCases, testCases } from './junit-skips.mjs';
import { HUGIN_SUITES, LANE_SUITES, WINDOWS_ALLOWED_SKIPS, WINDOWS_WHOLE_SUITES } from './lane-suites.mjs';

const SCRIPT = join(import.meta.dirname, 'junit-skips.mjs');

/** A report in the shape vitest's junit reporter writes: a passing case self-closed, a skipped one with a <skipped/> child. */
const report = (cases) =>
  `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites>\n${cases
    .map(({ file, name, skipped }) =>
      skipped
        ? `<testsuite name="${file}"><testcase classname="${file}" name="${name}" time="0"><skipped/></testcase></testsuite>`
        : `<testsuite name="${file}"><testcase classname="${file}" name="${name}" time="0.01"></testcase></testsuite>`,
    )
    .join('\n')}\n</testsuites>\n`;

const LOOP = report([
  { file: 'src/sources/block.loop.test.ts', name: 'exfat > imports the card', skipped: false },
  { file: 'src/sources/block.loop.test.ts', name: 'hfsplus (SKIPPED: this image has no mkfs.hfsplus (Debian hfsprogs)) > imports &amp; unmounts', skipped: true },
]);

describe('testCases', () => {
  it('reads a name with entities, and tells a skipped case from a passing one', () => {
    const cases = testCases(LOOP);
    assert.equal(cases.length, 2);
    assert.deepEqual(
      skippedCases(LOOP).map((c) => c.name),
      ['hfsplus (SKIPPED: this image has no mkfs.hfsplus (Debian hfsprogs)) > imports & unmounts'],
    );
    assert.equal(cases[0].file, 'src/sources/block.loop.test.ts');
    assert.equal(cases[0].skipped, false);
  });

  it('reads a self-closed passing case and a skipped one that spells <skipped></skipped>', () => {
    const xml = '<testcase classname="a.ts" name="one" time="0"/>\n<testcase classname="b.ts" name="two"><skipped></skipped></testcase>';
    assert.deepEqual(
      testCases(xml).map((c) => [c.file, c.name, c.skipped]),
      [['a.ts', 'one', false], ['b.ts', 'two', true]],
    );
  });
});

describe('a truncated report', () => {
  it('ends instead of looping, with the cases it has (a testcase with no end, or cut inside its tag)', () => {
    const cut = '<testcase classname="a.ts" name="one"/>\n<testcase classname="b.ts" name="two"><skipped/>';
    assert.deepEqual(
      testCases(cut).map((c) => [c.name, c.skipped]),
      [['one', false], ['two', true]],
    );
    assert.deepEqual(testCases('<testcase classname="a.ts" name="th').map((c) => c.skipped), [false]);
  });
});

describe('laneProblems', () => {
  const suites = ['src/a.lane.test.ts', 'src/b.test.ts'];
  const allowed = [/the owner's files/];

  it('is clean when every suite ran and the only skips are the allowed ones', () => {
    const xml = report([
      { file: 'src/a.lane.test.ts', name: 'x', skipped: false },
      { file: 'src/a.lane.test.ts', name: "the owner's files > y", skipped: true },
      { file: 'src/b.test.ts', name: 'z', skipped: false },
    ]);
    assert.deepEqual(laneProblems(xml, suites, allowed), { unexpected: [], empty: [] });
  });

  it('fails a case that skipped itself and a suite that ran nothing (a tool its own probe could not find)', () => {
    const xml = report([
      { file: 'src/a.lane.test.ts', name: 'x', skipped: true },
      { file: 'src/b.test.ts', name: 'z', skipped: true },
    ]);
    const { unexpected, empty } = laneProblems(xml, suites, allowed);
    assert.equal(unexpected.length, 2);
    assert.deepEqual(empty, suites);
  });

  it('fails a suite that is not in the report at all (renamed, or the filter matched nothing)', () => {
    const xml = report([{ file: 'src/a.lane.test.ts', name: 'x', skipped: false }]);
    assert.deepEqual(laneProblems(xml, suites, allowed).empty, ['src/b.test.ts']);
  });
});

describe('as a program', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-junit-skips-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  it('prints each skipped case for the loop stage and exits 0, also when there are none', async () => {
    const withSkip = join(dir, 'loop.xml');
    await writeFile(withSkip, LOOP);
    const out = run([withSkip]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /hfsplus \(SKIPPED: this image has no mkfs\.hfsplus/);
    const none = join(dir, 'none.xml');
    await writeFile(none, report([{ file: 'a.ts', name: 'x', skipped: false }]));
    const clean = run([none]);
    assert.equal(clean.status, 0);
    assert.equal(clean.stdout, '');
  });

  it('exits 2 for a report that is missing, empty or not given, so a stage that needs it fails', async () => {
    assert.equal(run([join(dir, 'absent.xml')]).status, 2);
    const empty = join(dir, 'empty.xml');
    await writeFile(empty, '<testsuites></testsuites>');
    assert.equal(run([empty]).status, 2);
    assert.equal(run([]).status, 2);
  });

  it('exits 1 in lane mode for a skipped case the lane does not allow', async () => {
    const xml = join(dir, 'lane.xml');
    await writeFile(xml, report([{ file: 'apps/worker/src/exporters/restic.lane.test.ts', name: 'is the release', skipped: true }]));
    const out = run(['--lane', xml]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /SKIPPED in the real-tool lane/);
    assert.match(out.stderr, /NO CASE RAN in the real-tool lane: apps\/worker\/src\/exporters\/ascmhl\.test\.ts/);
  });
});

describe('--allow=windows: the Windows list joins the lane’s own, and nothing else', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-junit-skips-win-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  const first = WINDOWS_ALLOWED_SKIPS.find((entry) => entry.whole !== true);
  /** One case per lane suite that ran, so only the skips decide the outcome. */
  const everySuiteRan = LANE_SUITES.map((file) => ({ file, name: 'ran', skipped: false }));

  it('lets the skip a Windows entry names through, and still fails the same skip without the option', async () => {
    const source = readFileSync(join(import.meta.dirname, '..', first.suite), 'utf8').replaceAll(String.raw`\'`, "'");
    const xml = join(dir, 'windows.xml');
    await writeFile(xml, report([...everySuiteRan, { file: first.suite, name: first.title.exec(source)[0], skipped: true }]));
    const without = run(['--lane', xml]);
    assert.equal(without.status, 1);
    assert.match(without.stderr, /SKIPPED in the real-tool lane/);
    const withIt = run(['--lane', '--allow=windows', xml]);
    assert.equal(withIt.status, 0, withIt.stderr);
    assert.match(withIt.stdout, /every lane suite ran/);
  });

  it('still fails a skip that no list allows, and a suite that ran no case, with the option on', async () => {
    const xml = join(dir, 'red.xml');
    await writeFile(xml, report([...everySuiteRan.slice(0, -1), { file: 'apps/worker/src/thumbs.test.ts', name: 'some real case', skipped: true }]));
    const out = run(['--lane', '--allow=windows', xml]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /SKIPPED in the real-tool lane: apps\/worker\/src\/thumbs\.test\.ts: some real case/);
    assert.match(out.stderr, /NO CASE RAN in the real-tool lane/);
  });

  it('refuses an option it does not know instead of ignoring it (exit 2)', async () => {
    const xml = join(dir, 'any.xml');
    await writeFile(xml, report(everySuiteRan));
    const out = run(['--lane', '--allow=mac', xml]);
    assert.equal(out.status, 2);
    assert.match(out.stderr, /--allow=windows/);
    assert.equal(run(['--lane', '--alow=windows', xml]).status, 2);
  });

  it('allows nothing outside lane mode: --allow without --lane is refused (exit 2)', async () => {
    const xml = join(dir, 'loop.xml');
    await writeFile(xml, report(everySuiteRan));
    assert.equal(run(['--allow=windows', xml]).status, 2);
  });
});

describe('--allow=windows: a suite with no Windows form may run no case, with its reason', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-junit-skips-whole-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  const [PERL_SUITE] = WINDOWS_WHOLE_SUITES;
  const elsewhere = LANE_SUITES.filter((suite) => suite !== PERL_SUITE).map((file) => ({ file, name: 'ran', skipped: false }));
  /** What the Windows lane writes for that suite: its describe skipped, so every case of it is skipped. */
  const perlSkipped = ['resolves the shipped perl', 'writes a capture date', 'runs every ExifTool process as the shipped perl'].map((name) => ({
    file: PERL_SUITE,
    name: `ExifTool on the shipped Perl, with a perl that fails first on PATH > ${name}`,
    skipped: true,
  }));

  it('is the ExifTool suite on the shipped Perl, which the Windows app has no use for', () => {
    assert.equal(PERL_SUITE, 'apps/worker/src/exiftool-options.lane.test.ts');
  });

  it('passes a Windows-shaped report in which that suite skipped every case and every other suite ran, with --allow=windows', async () => {
    const xml = join(dir, 'windows.xml');
    await writeFile(xml, report([...elsewhere, ...perlSkipped]));
    const out = run(['--lane', '--allow=windows', xml]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /every lane suite ran/);
  });

  it('fails the same report without the option, saying that no case of the suite ran', async () => {
    const xml = join(dir, 'windows-plain.xml');
    await writeFile(xml, report([...elsewhere, ...perlSkipped]));
    const out = run(['--lane', xml]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /NO CASE RAN in the real-tool lane: apps\/worker\/src\/exiftool-options\.lane\.test\.ts/);
    assert.match(out.stderr, /SKIPPED in the real-tool lane: apps\/worker\/src\/exiftool-options\.lane\.test\.ts/);
  });

  it('also passes when the suite is in the report with no case of it at all, with the option', async () => {
    const xml = join(dir, 'absent.xml');
    await writeFile(xml, report(elsewhere));
    assert.equal(run(['--lane', '--allow=windows', xml]).status, 0);
  });

  it('still fails another lane suite that ran no case, with the option on', async () => {
    const xml = join(dir, 'other-empty.xml');
    await writeFile(xml, report([...elsewhere.slice(1), ...perlSkipped]));
    const out = run(['--lane', '--allow=windows', xml]);
    assert.equal(out.status, 1);
    const emptied = elsewhere[0].file.replaceAll('.', String.raw`\.`);
    assert.match(out.stderr, new RegExp(`NO CASE RAN in the real-tool lane: ${emptied}`));
    assert.ok(!/NO CASE RAN.*exiftool-options/.test(out.stderr), 'the whole-suite entry covers its own suite only');
  });

  it('fails a skip in another suite, with the option on, though the Perl suite skipped whole', async () => {
    const xml = join(dir, 'other-skip.xml');
    await writeFile(xml, report([...elsewhere, ...perlSkipped, { file: 'apps/worker/src/thumbs.test.ts', name: 'a real case', skipped: true }]));
    const out = run(['--lane', '--allow=windows', xml]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /SKIPPED in the real-tool lane: apps\/worker\/src\/thumbs\.test\.ts: a real case/);
  });

  it('fails a Linux run, which names no list, in which the suite ran no case (the fetched Perl set is not there)', async () => {
    const xml = join(dir, 'linux.xml');
    await writeFile(xml, report(elsewhere));
    const out = run(['--lane', xml]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /NO CASE RAN in the real-tool lane: apps\/worker\/src\/exiftool-options\.lane\.test\.ts/);
  });
});

describe('--allow=windows-no-hugin: Hugin\u2019s suites may skip whole, with that option only', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-junit-skips-hugin-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  const outsideHugin = LANE_SUITES.filter((suite) => !HUGIN_SUITES.includes(suite)).map((file) => ({ file, name: 'ran', skipped: false }));
  const huginSkipped = HUGIN_SUITES.map((file) => ({ file, name: 'a Hugin case', skipped: true }));

  it('passes a report in which only the Hugin suites skipped, every case of them, with the option; without it the same report fails', async () => {
    const xml = join(dir, 'hugin.xml');
    await writeFile(xml, report([...outsideHugin, ...huginSkipped]));
    const without = run(['--lane', '--allow=windows', xml]);
    assert.equal(without.status, 1);
    assert.match(without.stderr, /SKIPPED in the real-tool lane: apps\/worker\/src\/transforms\/hdr\.lane\.test\.ts/);
    assert.match(without.stderr, /NO CASE RAN/);
    const withIt = run(['--lane', '--allow=windows', '--allow=windows-no-hugin', xml]);
    assert.equal(withIt.status, 0, withIt.stderr);
    assert.match(withIt.stdout, /every lane suite ran/);
  });

  it('still fails a skip in any other suite, and a non-Hugin suite that ran nothing, with the option on', async () => {
    const xml = join(dir, 'other.xml');
    await writeFile(xml, report([...outsideHugin.slice(1), ...huginSkipped, { file: 'apps/worker/src/thumbs.test.ts', name: 'a real case', skipped: true }]));
    const out = run(['--lane', '--allow=windows-no-hugin', xml]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /SKIPPED in the real-tool lane: apps\/worker\/src\/thumbs\.test\.ts: a real case/);
    assert.match(out.stderr, new RegExp(`NO CASE RAN in the real-tool lane: ${outsideHugin[0].file.replaceAll('.', '\\.')}`));
    assert.ok(!/NO CASE RAN.*hdr\.lane/.test(out.stderr), 'a Hugin suite that ran nothing is allowed with the option');
  });
});
