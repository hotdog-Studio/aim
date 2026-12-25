#!/usr/bin/env node
// Skipped tests in a Vitest JUnit report. Two uses:
// - the loop stage: `node scripts/junit-skips.mjs results/vitest-loop/test-results.xml` prints one line per skipped case (an HFS+ case
//   whose probe found no driver is titled "hfsplus (SKIPPED: <why>)") and exits 0; the Jenkinsfile marks a releasing build UNSTABLE when
//   there are any.
// - the real-tool lane: `node scripts/junit-skips.mjs --lane results/vitest-lane/test-results.xml` exits 1 when a case was skipped that
//   is not on LANE_ALLOWED_SKIPS, or when a suite of LANE_SUITES ran no case at all, so a suite that skips itself (a tool its own probe
//   cannot find) is a red build even if scripts/assert-lane-tools.mjs found the tool. `--allow=windows` adds WINDOWS_ALLOWED_SKIPS (what
//   cannot exist on Windows, each with its reason) to the allowed list: single cases that may skip, and the suites that have no Windows form
//   (WINDOWS_WHOLE_SUITES), which may skip every case and run none: the native real-tool gate, scripts/preflight-lane-native.mjs.
//   `--allow=windows-no-hugin` adds Hugin's suites the same way, for a Windows PC whose Hugin installer did not unpack.
// Exit 2: the report is missing or empty.
import console from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { allowedSkipMatchers, HUGIN_SUITES, LANE_ALLOWED_SKIPS, LANE_SUITES, sameSuite, WINDOWS_ALLOWED_SKIPS, WINDOWS_WHOLE_SUITES } from './lane-suites.mjs';

const ENTITIES = [
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&apos;', "'"],
  ['&amp;', '&'],
];

function unescapeXml(text) {
  return ENTITIES.reduce((acc, [entity, char]) => acc.replaceAll(entity, char), text);
}

/** The value of attribute `name` in the tag text `tag` (a space before it, so `name` never finds `classname`), or ''. */
function attribute(tag, name) {
  const key = ` ${name}="`;
  const at = tag.indexOf(key);
  if (at === -1) return '';
  const from = at + key.length;
  return unescapeXml(tag.slice(from, tag.indexOf('"', from)));
}

/** The index of the `>` that ends the tag starting at `at`: one inside a quoted attribute value (a name such as "a > b") does not. */
function tagEnd(xml, at) {
  let quote = '';
  for (let i = at; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return xml.length;
}

/**
 * Every `<testcase>` of a Vitest JUnit report: `{ file, name, skipped }`. `file` is the case's `classname` (vitest writes the test
 * file's path there). Vitest writes a passing case self-closed and a skipped one with a `<skipped/>` child.
 */
export function testCases(xml) {
  const cases = [];
  let at = xml.indexOf('<testcase ');
  while (at !== -1) {
    const openEnd = tagEnd(xml, at);
    const tag = xml.slice(at, openEnd);
    let skipped = false;
    let next = openEnd;
    if (!tag.endsWith('/')) {
      const close = xml.indexOf('</testcase>', openEnd);
      skipped = xml.slice(openEnd, close === -1 ? xml.length : close).includes('<skipped');
      next = close;
    }
    cases.push({ file: attribute(tag, 'classname'), name: attribute(tag, 'name'), skipped });
    if (next === -1) break; // a truncated report: the last case has no end, and there is nothing after it
    at = xml.indexOf('<testcase ', next);
  }
  return cases;
}

export const skippedCases = (xml) => testCases(xml).filter((c) => c.skipped);

/** The skipped cases of the lane that no allowed pattern covers, and the LANE_SUITES that ran no case. */
export function laneProblems(xml, suites = LANE_SUITES, allowed = LANE_ALLOWED_SKIPS, mayBeEmpty = []) {
  const cases = testCases(xml);
  const unexpected = cases.filter((c) => c.skipped && !allowed.some((re) => re.test(`${c.file} ${c.name}`)));
  // Vitest names the file relative to the project's root (src/...) or to the repo's (apps/worker/src/...): either spelling is that suite.
  const empty = suites.filter((suite) => !mayBeEmpty.includes(suite) && !cases.some((c) => !c.skipped && sameSuite(c.file, suite)));
  return { unexpected, empty };
}

const USAGE = 'usage: junit-skips.mjs [--lane [--allow=windows] [--allow=windows-no-hugin]] <junit.xml>';
/** The lists `--allow=<name>` adds: single cases (`cases`), or whole suites that may also run no case (`suites`). `windows` has both: its case entries and its whole-suite entries. */
const ALLOW_LISTS = { windows: { cases: WINDOWS_ALLOWED_SKIPS, suites: WINDOWS_WHOLE_SUITES }, 'windows-no-hugin': { suites: HUGIN_SUITES } };

function main(argv) {
  const lane = argv.includes('--lane');
  const file = argv.find((a) => !a.startsWith('--'));
  const options = argv.filter((a) => a.startsWith('--') && a !== '--lane');
  const unknown = options.filter((a) => !a.startsWith('--allow=') || !(a.slice('--allow='.length) in ALLOW_LISTS));
  if (file === undefined || unknown.length > 0 || (options.length > 0 && !lane)) {
    if (unknown.length > 0) console.error(`junit-skips: unknown option ${unknown.join(' ')}`);
    console.error(USAGE);
    return 2;
  }
  // `--allow=<list>` adds that list's cases (WINDOWS_ALLOWED_SKIPS: what cannot exist on Windows) to the lane's own allowed skips, and its whole suites (below) to the suites that may skip every case or run none.
  const lists = options.map((a) => ALLOW_LISTS[a.slice('--allow='.length)]);
  const extra = lists.flatMap((list) => allowedSkipMatchers(list.cases ?? []));
  // A whole suite: any case of it may skip, and it may run none (it skips itself for want of a Hugin program, or has no Windows form).
  const wholeSuites = lists.flatMap((list) => list.suites ?? []);
  extra.push({ test: (text) => wholeSuites.some((suite) => sameSuite(text.slice(0, Math.max(text.indexOf(' '), 0)), suite)) });
  let xml;
  try {
    xml = readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`junit-skips: cannot read ${file}: ${e.message}`);
    return 2;
  }
  if (!xml.includes('<testcase ')) {
    console.error(`junit-skips: ${file} holds no test case`);
    return 2;
  }
  if (!lane) {
    for (const c of skippedCases(xml)) console.log(`${c.file}: ${c.name}`);
    return 0;
  }
  const { unexpected, empty } = laneProblems(xml, LANE_SUITES, [...LANE_ALLOWED_SKIPS, ...extra], wholeSuites);
  for (const c of unexpected) console.error(`SKIPPED in the real-tool lane: ${c.file}: ${c.name}`);
  for (const suite of empty) console.error(`NO CASE RAN in the real-tool lane: ${suite}`);
  if (unexpected.length + empty.length > 0) return 1;
  const ran = testCases(xml).filter((c) => !c.skipped).length;
  console.log(`junit-skips: every lane suite ran (${ran} cases ran, ${skippedCases(xml).length} skipped on purpose)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
