// Tests for scripts/platform-skips.mjs and the list it is pinned to (Task 199, design §7): a test that does not run on one of the two
// machines for a platform reason is on scripts/platform-skips.json with a group and a reason, and docs/testing.md counts them. A new,
// unexplained platform skip fails here, on Windows and on Linux alike (this reads sources; it runs no suite).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { balanced, initializerOf, isPlatformCondition, isTestSource, namesPlatform, platformSkips, scanSource, titleAfter } from './platform-skips.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const LIST = JSON.parse(readFileSync(path.join(ROOT, 'scripts', 'platform-skips.json'), 'utf8'));
const DOCS = readFileSync(path.join(ROOT, 'docs', 'testing.md'), 'utf8');

/** The platform skips of a made-up source, as `file :: title [kind]`. */
const found = (source) => scanSource('x.test.ts', source).filter((s) => s.platform).map((s) => `${s.title} [${s.kind}]`);

describe('the scanner reads every form of a skip', () => {
  it('sees skipIf and runIf on it, test and describe, with the title on the next line too', () => {
    assert.deepEqual(
      found(`
        it.skipIf(process.platform === 'win32')('a', () => {});
        describe.runIf(process.platform === 'linux')('b', () => {});
        test.skipIf(process.getuid?.() === 0)(
          'c',
          () => {},
        );`),
      ['a [it.skipIf]', 'b [describe.runIf]', 'c [test.skipIf]'],
    );
  });

  it('sees a runtime ctx.skip() under the title of its test, and under its helper when it sits in one', () => {
    assert.deepEqual(found("it('links', async (ctx) => {\n  if (bad) ctx.skip();\n});"), ['links [ctx.skip]']);
    assert.deepEqual(found("it('x', () => {});\nasync function linkDir(a, ctx) {\n  ctx.skip();\n}"), ['function linkDir [ctx.skip]']);
  });

  it('does not take a mention of ctx.skip() in a string, or a method of another object, for a skip', () => {
    assert.deepEqual(found("assert.deepEqual(found, [], 'a runtime ctx.skip() is invisible');"), []);
    assert.deepEqual(found('this.ctx.skip(); progress.skip();'), []);
  });

  it('sees a node:test skip option on the line of its call, through the constant that holds it', () => {
    const source = "const POSIX_ONLY = process.platform === 'win32' && 'x';\nit('stops', { skip: POSIX_ONLY, timeout: 5 }, () => {});";
    assert.deepEqual(found(source), ['stops [node:test skip]']);
    assert.deepEqual(found("describe('d', { skip: process.platform !== 'win32' && 'y' }, () => {});"), ['d [node:test skip]']);
  });

  it('sees an early return on the platform and a static skip', () => {
    assert.deepEqual(found("it('a', () => {\n  if (process.platform === 'win32') return;\n});"), ['a [early return]']);
    assert.deepEqual(found("it.skip('later', () => {});"), ['later [static skip]']);
    assert.deepEqual(found("describe.skip('d', () => {});\nxit('old', () => {});"), ['d [static skip]', 'old [static skip]']);
  });

  it('sees a node:test skip written without the space, this.skip(), and the platform named as linux, darwin or mac', () => {
    assert.deepEqual(found("it('a', {skip: process.platform === 'win32'}, () => {});"), ['a [node:test skip]']);
    assert.deepEqual(found("it('b', function () {\n  this.skip();\n});"), ['b [ctx.skip]']);
    assert.deepEqual(found("describe.skipIf(isMac)('m', () => {});\nit.runIf(IS_LINUX)('l', () => {});\nit.skipIf(os.type() !== 'Darwin')('d', () => {});"), ['m [describe.skipIf]', 'l [it.runIf]', 'd [it.skipIf]']);
    assert.deepEqual(found("it.skipIf(machineIsBusy)('not a platform', () => {});"), []);
  });

  it('reads the condition of an early return, not the comment after it', () => {
    assert.deepEqual(found("it('x', () => {\n  if (parsed.error) return; // the Linux lane runs it\n});"), []);
    assert.deepEqual(found("it('y', () => {\n  if (process.platform === 'linux') return; // Windows only\n});"), ['y [early return]']);
  });

  it('tells a branch on the HOST from a branch on an injected platform (a parameter or a loop variable named platform)', () => {
    // Injected: every iteration runs on both machines, so nothing is skipped for the platform of the machine.
    assert.deepEqual(found("for (const platform of ['win32', 'linux']) {\n  it('x', () => {\n    if (platform !== 'win32') return;\n  });\n}"), []);
    assert.deepEqual(found("function build(dir, platform) {\n  if (platform !== 'win32') return 1;\n}"), []);
    assert.deepEqual(found("it.skipIf(platform !== 'win32')('p', () => {});"), []);
    assert.deepEqual(found("describe.each(['win32', 'linux'])('as %s', (platform) => {\n  it.skipIf(platform !== 'win32')('q', () => {});\n});"), []);
    assert.deepEqual(found("import { platform } from './mine.ts';\nit.skipIf(platform !== 'win32')('r', () => {});"), []);
    assert.deepEqual(found("const { platform } = options;\nit.skipIf(platform !== 'win32')('s', () => {});"), []);
    assert.deepEqual(found("const platform = 'linux';\nit.skipIf(platform === 'x')('e', () => {});"), []);
    assert.deepEqual(found("it.skipIf(label === 'linux')('t', () => {});"), []);
    // Host: the machine's own platform, directly, through the helpers that read it, or through a name the file binds from it.
    assert.deepEqual(found("it('a', () => {\n  if (process.platform === 'win32') return;\n});"), ['a [early return]']);
    assert.deepEqual(found("it.skipIf(currentPlatform() !== 'win32')('b', () => {});\nit.skipIf(os.platform() === 'linux')('c', () => {});"), ['b [it.skipIf]', 'c [it.skipIf]']);
    assert.deepEqual(found("const platform = process.platform;\nit.skipIf(platform !== 'win32')('d', () => {});"), ['d [it.skipIf]']);
    assert.deepEqual(found("const platform: Platform = process.platform === 'win32' ? 'win32' : 'linux';\nit.skipIf(platform !== 'win32')('typed', () => {});"), ['typed [it.skipIf]']);
    assert.deepEqual(found("const platform = process.platform;\nit('a', () => {\n  if (platform !== 'win32') return;\n});"), ['a [early return]']);
    assert.deepEqual(found("const { platform } = process;\nit.skipIf(platform !== 'win32')('u', () => {});"), ['u [it.skipIf]']);
    assert.deepEqual(found("const { platform: host, arch } = process;\nit.skipIf(host !== 'win32')('v', () => {});"), ['v [it.skipIf]']);
    assert.deepEqual(found("import { platform } from 'node:os';\nit.skipIf(platform() !== 'win32')('w', () => {});"), ['w [it.skipIf]']);
    assert.deepEqual(found("import { arch, platform as hostOs } from 'node:process';\nit.skipIf(hostOs !== 'win32')('x', () => {});"), ['x [it.skipIf]']);
    assert.deepEqual(found("import { platform } from \"os\";\nit('y', () => {\n  if (platform() === 'win32') return;\n});"), ['y [early return]']);
    assert.deepEqual(found("it.skipIf(process['platform'] === 'win32')('z', () => {});"), ['z [it.skipIf]']);
    assert.deepEqual(found("for (const platform of [process.platform]) {\n  it.skipIf(platform !== 'win32')('loop', () => {});\n}"), ['loop [it.skipIf]']);
    assert.deepEqual(found("it.skipIf(onWindows)('n1', () => {});\ndescribe.runIf(WINDOWS)('n2', () => {});\nit.skipIf(process.env.OS === 'Windows_NT')('n3', () => {});"), ['n1 [it.skipIf]', 'n2 [describe.runIf]', 'n3 [it.skipIf]']);
    // A host name shadowed by a parameter of the same name in one file: counted (the safe side), and the list says why.
    assert.deepEqual(found("const platform = process.platform;\nfunction f(platform) {\n  if (platform !== 'win32') return;\n}"), ['function f [early return]']);
  });

  it('leaves out a skip whose condition is not about the platform (a missing tool, a missing file)', () => {
    assert.deepEqual(found("describe.skipIf(!HAS_RCLONE)('r', () => {});\nit.skipIf(!existsSync(file))('f', () => {});"), []);
    assert.deepEqual(found("describe('c', { skip: !existsSync(csc) && 'no compiler' }, () => {});"), []);
  });

  it('follows ONE constant of the same file to the platform, and no further', () => {
    assert.deepEqual(found("const skip = realHelperSkipReason();\ndescribe.skipIf(skip !== undefined)('h', () => {});"), ['h [describe.skipIf]']);
    assert.deepEqual(found("const AS_ROOT = process.getuid?.() === 0;\nit.skipIf(locked && AS_ROOT)('r', () => {});"), ['r [it.skipIf]']);
    assert.deepEqual(found("const a = process.platform;\nconst b = a;\nit.skipIf(b)('two hops', () => {});"), []);
  });

  it('counts the tests under a describe-level skip, nested ones too, and leaves the count out for a describe that holds an .each or a skip that is not a describe', () => {
    const cases = (source) => scanSource('x.test.ts', source).filter((s) => s.platform).map((s) => s.cases);
    assert.deepEqual(cases("describe('d', { skip: process.platform !== 'win32' && 'y' }, () => {\n  it('a', () => {});\n  describe('inner', () => {\n    it('b', () => {});\n    test('c', () => {});\n  });\n});"), [3]);
    assert.deepEqual(cases("describe.skipIf(isMac)('m', () => {\n  it('a', () => {});\n  it.skipIf(x)('b', () => {});\n});"), [2]);
    assert.deepEqual(cases("describe.skipIf(isMac)('m', () => {\n  it.each([1, 2])('a %i', () => {});\n});"), [undefined]);
    assert.deepEqual(cases("it.skipIf(isMac)('one', () => {});"), [undefined]);
  });

  it('reads a condition with brackets and quotes in it to its end', () => {
    assert.equal(balanced("f(a === ')' && (b), c)", 1), "a === ')' && (b), c");
    assert.equal(balanced('f(never closed', 1), undefined);
    assert.equal(titleAfter("  ('it\\'s a title', x)", 0), "it's a title");
    assert.equal(initializerOf('const A = 1 +\n  2;\nconst B = 3;', 'A'), 'const A = 1 +\n  2;');
    assert.equal(initializerOf('nothing', 'A'), undefined);
  });

  it('knows what names the platform, and which files are test sources', () => {
    for (const text of ['process.platform', 'process.getuid?.()', '!posix', 'realHelperSkipReason()', 'caseSensitive', 'os.platform()', 'currentPlatform()', 'isMac']) assert.ok(namesPlatform(text), text);
    for (const text of ['!HAS_X', 'ok', 'referenceTool', "platform !== 'win32'", "platform === 'linux'"]) assert.ok(!namesPlatform(text), text);
    assert.ok(isPlatformCondition('skip !== undefined', 'const skip = process.platform;'));
    assert.ok(!isPlatformCondition('skip !== undefined', 'const skip = 3;'));
    for (const file of ['apps/worker/src/a.test.ts', 'scripts/a.test.mjs', 'apps/worker/test/helpers/x.ts', 'apps/web/cypress/tasks.ts']) assert.ok(isTestSource(file), file);
    for (const file of ['apps/worker/src/a.ts', 'scripts/a.mjs', 'docs/a.md', 'scripts/platform-skips.test.mjs']) assert.ok(!isTestSource(file), file);
  });
});

/** `file :: title`, with a counter for a title a file uses twice. */
function keysOf(entries) {
  const seen = new Map();
  return entries.map(({ file, title }) => {
    const key = `${file} :: ${title}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    return `${key} #${seen.get(key)}`;
  });
}

describe('the recorded platform skips', () => {
  const actual = platformSkips(ROOT);

  it('hold every platform skip in the test sources: a new one is added to scripts/platform-skips.json with a group and a reason, and counted in docs/testing.md', () => {
    const listed = new Set(keysOf(LIST.skips));
    const unlisted = keysOf(actual).filter((key) => !listed.has(key));
    assert.deepEqual(unlisted, [], 'platform skips that are not on scripts/platform-skips.json (each needs a group, a reason and a case count, and a line in docs/testing.md)');
  });

  it('hold nothing that is gone: a skip that was removed or renamed leaves the list too', () => {
    const present = new Set(keysOf(actual));
    assert.deepEqual(
      keysOf(LIST.skips).filter((key) => !present.has(key)),
      [],
      'entries of scripts/platform-skips.json that no skip in the test sources matches (renamed title, removed skip)',
    );
  });

  it('count the tests under a describe-level skip as the list says (the list is written by hand: a test added under a skipped describe is a case the machine skips)', () => {
    const counted = new Map(actual.filter((skip) => skip.cases !== undefined).map((skip) => [`${skip.file} :: ${skip.title}`, skip.cases]));
    const keyOf = (entry) => `${entry.file} :: ${entry.title}`;
    const wrong = LIST.skips.filter((entry) => counted.has(keyOf(entry)) && counted.get(keyOf(entry)) !== entry.cases);
    assert.deepEqual(
      wrong.map((entry) => `${keyOf(entry)}: the list says ${entry.cases}, the file holds ${counted.get(keyOf(entry))}`),
      [],
    );
  });

  it('give every entry a known group and a case count', () => {
    for (const entry of LIST.skips) {
      assert.ok(entry.group in LIST.groups, `${entry.file} :: ${entry.title}: unknown group ${entry.group}`);
      assert.ok(Number.isInteger(entry.cases) && entry.cases >= 0, `${entry.file} :: ${entry.title}: cases`);
    }
    for (const [name, group] of Object.entries(LIST.groups)) {
      assert.ok(['windows', 'linux', 'either', 'neither'].includes(group.skippedOn), `${name}: skippedOn`);
      assert.ok(typeof group.reason === 'string' && group.reason.length > 20, `${name}: a reason of its own`);
    }
  });

  it('say the reason in the title of a vitest skip, for the groups that are about a platform (node:test prints its skip string)', () => {
    const bySource = new Map(actual.map((skip) => [`${skip.file} :: ${skip.title}`, skip]));
    for (const entry of LIST.skips) {
      if (!LIST.groups[entry.group].titleNote) continue;
      const skip = bySource.get(`${entry.file} :: ${entry.title}`);
      if (skip === undefined || skip.kind === 'node:test skip') continue;
      assert.match(entry.title, /\b(?:POSIX|Windows|Linux)\b/, `${entry.file} :: ${entry.title}`);
      assert.match(entry.title, /\bonly\b/, `${entry.file} :: ${entry.title}`);
    }
  });

  it('are counted in docs/testing.md as the list counts them, per group and per machine', () => {
    const section = DOCS.split('### Platform skips, counted')[1]?.split(/\n#{2,3} /)[0] ?? '';
    assert.ok(section !== '', 'docs/testing.md has no "Platform skips, counted" section');
    const rows = new Map();
    for (const line of section.split('\n').filter((l) => l.startsWith('| `'))) {
      const [group, skips, cases] = line.split('|').slice(1).map((c) => c.trim().replaceAll('`', ''));
      rows.set(group, { skips: Number(skips), cases: Number(cases) });
    }
    for (const [name, group] of Object.entries(LIST.groups)) {
      const entries = LIST.skips.filter((e) => e.group === name);
      assert.deepEqual(rows.get(name), { skips: entries.length, cases: entries.reduce((n, e) => n + e.cases, 0) }, `docs/testing.md row for ${name}`);
      assert.ok(group.skippedOn.length > 0);
    }
    assert.equal(rows.size, Object.keys(LIST.groups).length, 'a row in docs/testing.md names a group that is not on the list');
    for (const machine of ['windows', 'linux']) {
      const skipped = LIST.skips.filter((e) => ['either', machine].includes(LIST.groups[e.group].skippedOn));
      const cases = skipped.reduce((n, e) => n + e.cases, 0);
      // The "places" are the listed skips of that machine: pinned like the cases (they were kept by hand and could drift without a red test).
      const places = skipped.length;
      assert.ok(section.includes(`Skipped on ${machine === 'windows' ? 'Windows' : 'Linux'}: **${cases}** cases in ${places} places`), `docs/testing.md: Skipped on ${machine}: **${cases}** cases in ${places} places`);
    }
  });
});
