// The repository is public: no committed text file may cite a private record (a ruling, decision or task number, a review finding, a planning label,
// a sprint, a private CI build number) or name a private machine, account or address. This test reads every tracked text file and names file:line and the match.
// A genuine look-alike (a camera model, an NSIS register, a colour) goes in ALLOWED below with its reason; keep that list small and exact.
// Run with `node --test scripts/public-text.test.mjs` (also part of `corepack pnpm test:scripts`).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { listFiles } from './list-files.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/** Files that are not text, or are not ours to read (lockfile content is generated). */
const NOT_TEXT = /\.(?:png|jpe?g|gif|ico|icns|webp|avif|jp2|jxl|bmp|tiff?|heic|heif|dng|cr2|cr3|nef|arw|raf|orf|rw2|woff2?|ttf|otf|eot|zip|gz|tgz|xz|7z|exe|dll|node|wasm|pdf|mp[34]|mov|mkv|avi|mxf|wav|flac|ogg|insv|3gp|icc|icm|cube|bin)$|(?:^|\/)pnpm-lock\.yaml$/i;

/** Whole files that must name the patterns they forbid: this guard, and the wiki test's own check of machine names. */
const SELF = new Set(['scripts/public-text.test.mjs', 'scripts/wiki.test.mjs']);

/** The patterns. Each is tested on one line at a time. */
export const RULES = [
  { name: 'a ruling or decision number', re: /\b[RD][0-9]{1,4}[a-z]?\b/g },
  { name: 'a plan task number', re: /\bTasks? (?:[0-9]+|w[0-9]|G[0-9])/g },
  { name: 'a design section', re: /design §|\b[Dd]esign [0-9]/g },
  { name: 'a review finding id', re: /\b(?:SW-?[AB]-?[0-9]{1,3}|SH-[0-9]{1,3}|SC-[0-9]{1,3}|SWA-[0-9]+|SWB-[0-9]+|G-[0-9]{2,3}|C[1-5]-[0-9]{1,3}|RX-[0-9]{1,3}|CW-[0-9]+)\b/g },
  { name: 'a planning label', re: /\b(?:GC|DO)[0-9]+\b|\bO[0-9]{1,2}\b|\bL[0-9]{2,3}\b|\bW[0-9]{1,2}(?:-[a-z]+|[a-z])\b|\b[MN]-[0-9]{1,2}\b|\bS0-R\b/g },
  { name: 'a review label', re: /[(,] ?[MIN][0-9]{1,2}[,)]|(?:\/\/|\*|#|')\s?[MI][0-9]{1,2}: /g },
  { name: 'a wave task id', re: /\bw[0-9]{1,2}[a-z]{3,}\b/g },
  { name: 'a sprint or wave number', re: /\b(?:sprints?|waves?) [0-9]{1,2}\b/gi },
  { name: 'a fix round, gate fix or decision number', re: /[Ff]ix round|\b[Gg]ate fix [0-9]|\bDecision [0-9]/g },
  { name: 'a numbered item or call of a review', re: /\((?:item|call) [0-9]+\)/gi },
  { name: 'a numbered note, ledger entry, deferral or review focus', re: /\bNote [0-9]+\b|\b(?:ledger|deferred|review focus) [0-9]+\b/gi },
  { name: 'a private CI build number', re: /\bJenkins builds? [0-9]|\bbuilds? #?[0-9]{1,3}\b|\(#[0-9]{2,3}\)/g },
  { name: 'a pointer to a private record', re: /\bthe brief\b|\bfinal review\b|\bsecurity reader\b|\bthe rulings?\b|\bowner's (?:call|check)\b/g },
  // The same expression as scripts/wiki.test.mjs's 'name no private machine, account or address'.
  { name: 'a private machine, account or address', re: /chimera|\.ts\.net|prodesk|winvm|linvm|pi02|thomasedward|thomas~1|omb-github|@gmail/gi },
];

/**
 * The look-alikes that stay, each exact: `files` limits the path, `token` is tested on the match, `line` on the whole line, `around` on the match with a few characters either side, `before` on the sixty characters in front of it.
 * An entry never exempts a whole file.
 */
export const ALLOWED = [
  { reason: 'Canon camera models (EOS R5, EOS R6, R5 C), as test data and in the connection guide', files: /^(?:apps\/worker\/(?:src|test)\/|test\/|docs\/deploy\.md$)/, token: /^R[0-9]$/, around: /EOS[ -]R[0-9]|R[0-9] (?:C|Mark II)|: 'R5'/ },
  { reason: "NSIS registers $R0 to $R9 in the installer script and the tests that quote them", files: /^(?:apps\/desktop\/build\/installer\.nsh|scripts\/(?:desktop-config|installer-agreement|installer-components)(?:\.test)?\.mjs)$/, token: /^R[0-9]$/, line: /\$R[0-9]/ },
  { reason: "the R0 of a Hugin control-point line in a project fixture", files: /^apps\/worker\/src\/transforms\/panorama\.test\.ts$/, token: /^R0$/, line: /E0\.009 R0 S/ },
  { reason: 'the D50 illuminant of an ICC profile', files: /^test\/helpers\/heic-patch\.ts$/, token: /^D50$/, line: /D50 illuminant/ },
  { reason: 'the "D3" number format of C#', files: /^tools\/win-helper\/Wpd\.cs$/, token: /^D3$/, line: /ToString\("D3"/ },
  { reason: 'the public version scheme: the minor number of a release is its sprint (sprint 0 gives 1.0.0, sprint 1 gives 1.1.0)', files: /^docs\/versioning\.md$/, token: /^sprint [01]$/, line: /sprint 0 gives `1\.0\.0`, sprint 1 gives `1\.1\.0`/ },
  { reason: 'the release test that a sprint branch below the main line skips its release: sprint 13 is test data', files: /^scripts\/ci-release\.test\.mjs$/, token: /^sprint 13$/, line: /Skipping release.*sprint 13|\/sprint 13\/\)/ },
  { reason: "the public address of two bundled packages' authors (sindresorhus, jprichardson) in their own copyright line, which a licence text has to carry unchanged (the notices and the map they are made from)", files: /^(?:THIRD-PARTY-NOTICES\.md|scripts\/third-party-bundled\.json)$/, token: /^@gmail$/, before: /Copyright \(c\) (?:Sindre Sorhus <sindresorhus|(?:2012-2015, )?JP Richardson <jprichardson)$/, around: /@gmail\.com>/ },
  { reason: "7-Zip is a program's name", token: /^build 7$/, line: /build 7-Zip/ },
];

/** Whether a finding is one of the allowed look-alikes. */
function isAllowed(file, token, line, index) {
  const around = line.slice(Math.max(0, index - 4), index + token.length + 8);
  return ALLOWED.some(
    (a) => (a.files === undefined || a.files.test(file)) && a.token.test(token) && (a.line === undefined || a.line.test(line)) && (a.around === undefined || a.around.test(around)) && (a.before === undefined || a.before.test(line.slice(Math.max(0, index - 60), index))),
  );
}

/** The forbidden matches of one text, as `{ file, line, rule, match }`. Pure: tests call it on strings. */
export function findings(text, file) {
  if (SELF.has(file)) return [];
  const found = [];
  text.split('\n').forEach((line, i) => {
    for (const { name, re } of RULES) {
      for (const m of line.matchAll(re)) {
        if (!isAllowed(file, m[0], line, m.index)) found.push({ file, line: i + 1, rule: name, match: m[0] });
      }
    }
  });
  return found;
}

describe('findings', () => {
  it('catches a ruling, a task and a planning label planted in a comment', () => {
    assert.deepEqual(findings('// stays (R612)\n// a plain line\n// Task 188 did it\n// the check (GC7)', 'a.ts').map((f) => [f.line, f.match]), [[1, 'R612'], [3, 'Task 188'], [4, 'GC7']]);
  });

  it('catches a decision, a review id, a sprint, a fix round and a CI build number', () => {
    for (const text of ['per D100', 'SC-03 asked', 'Sprint 12', 'sprint 3', 'Wave 4', 'in wave 2', 'fix round 2', 'Jenkins build 13', 'wave task w3clip', '(item 26)', '(call 7)', 'design §6.11', 'Task 7', 'ledger 12', 'review focus 3', 'deferred 4', 'Note 9', 'under THOMAS~1'])
      assert.equal(findings(text, 'a.ts').length > 0, true, text);
  });

  it('catches a private machine or account', () => {
    assert.deepEqual(findings('on prodesk04 as thomasedward', 'a.ts').map((f) => f.match), ['prodesk', 'thomasedward']);
  });

  it('names the file, the line and the rule of each finding', () => {
    assert.deepEqual(findings('a\n(R7)', 'x/y.md'), [{ file: 'x/y.md', line: 2, rule: 'a ruling or decision number', match: 'R7' }]);
  });

  it('lets a camera model, an NSIS register and a version through, and nothing else on the same line', () => {
    assert.deepEqual(findings("model: 'Canon EOS R5', v1.19.28, 1.18", 'apps/worker/src/a.test.ts'), []);
    assert.deepEqual(findings('ExecWait x $R0', 'apps/desktop/build/installer.nsh'), []);
    assert.deepEqual(findings('ExecWait x $R0', 'apps/worker/src/a.ts').length, 1);
    assert.deepEqual(findings('EOS R5 and (R612)', 'apps/worker/src/a.test.ts').map((f) => f.match), ['R612']);
    assert.deepEqual(findings('EOS R5 (R7)', 'apps/worker/src/a.test.ts').map((f) => f.match), ['R7']);
    assert.deepEqual(findings("model: 'Canon EOS R5', camera: 'R5'", 'apps/worker/src/a.test.ts'), []);
    assert.deepEqual(findings('EOS R5', 'apps/web/src/a.ts').map((f) => f.match), ['R5']);
  });

  it('lets the public address in a bundled package\'s own copyright line through, in the notices and their map only', () => {
    const line = 'Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)';
    assert.deepEqual(findings(line, 'THIRD-PARTY-NOTICES.md'), []);
    assert.deepEqual(findings('Copyright (c) 2012-2015, JP Richardson <jprichardson@gmail.com>', 'THIRD-PARTY-NOTICES.md'), []);
    assert.deepEqual(findings(`{ "text": "MIT License\\n\\n${line}\\n\\nPermission" }`, 'scripts/third-party-bundled.json'), []);
    assert.deepEqual(findings(line, 'docs/a.md').map((f) => f.match), ['@gmail']);
    assert.deepEqual(findings('write to me <me@gmail.com>', 'THIRD-PARTY-NOTICES.md').map((f) => f.match), ['@gmail']);
    assert.deepEqual(findings('Copyright (c) X <other@gmail.com>', 'THIRD-PARTY-NOTICES.md').map((f) => f.match), ['@gmail']);
    assert.deepEqual(findings('{ "text": "MIT\\n\\nCopyright (c) X <other@gmail.com>\\n\\nPermission" }', 'scripts/third-party-bundled.json').map((f) => f.match), ['@gmail']);
    assert.deepEqual(findings('Copyright (c) 2012-2015, JP Richardson <jprichardson@gmail.com>', 'docs/a.md').map((f) => f.match), ['@gmail']);
    assert.deepEqual(findings('mail Sindre Sorhus <sindresorhus@gmail.com> for a licence', 'THIRD-PARTY-NOTICES.md').map((f) => f.match), ['@gmail']);
    assert.deepEqual(findings('Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> and <other@gmail.com>', 'THIRD-PARTY-NOTICES.md').map((f) => f.match), ['@gmail']);
  });

  it('skips this guard and the wiki test, which have to name the patterns', () => {
    assert.deepEqual(findings('(R612) chimera', 'scripts/public-text.test.mjs'), []);
    assert.deepEqual(findings('(R612) chimera', 'scripts/wiki.test.mjs'), []);
  });
});

describe('the repository text', () => {
  it('cites no private record and names no private machine, account or address', () => {
    const problems = [];
    for (const file of listFiles(ROOT)) {
      if (NOT_TEXT.test(file)) continue;
      let text;
      try {
        text = readFileSync(path.join(ROOT, file), 'utf8');
      } catch {
        continue;
      }
      if (text.includes('\0')) continue;
      for (const f of findings(text, file)) problems.push(`${f.file}:${f.line}: ${f.rule}: ${f.match}`);
    }
    assert.deepEqual(problems, []);
  });
});
