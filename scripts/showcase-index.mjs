#!/usr/bin/env node
// The showcase's index (Task 180, SH-16, D32): reads a run folder (results/showcase/<run>/: shots/<screen>/<state>/<look>.png, the
// records the specs wrote, the junit report) and writes index.html + index.css (a contact sheet by screen, no inline style or script),
// and, against the previous run, diff/<screen>/<state>/<look>.png and the lists of changed, new and missing pictures. The diff is
// information, never a failure (D32); axe results are report-only.
//
//   node scripts/showcase-index.mjs results/showcase/<run> [--previous results/showcase/<older run>]
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

/** The looks in the order a row shows them. */
export const LOOK_ORDER = ['desktop-light', 'desktop-dark', 'phone-light', 'phone-dark', 'narrow-light', 'narrow-dark', 'zoom-light', 'zoom-dark'];

/** pixelmatch's colour tolerance: below it a pixel is the same (anti-aliasing noise). */
const THRESHOLD = 0.1;

/** `&`, `<`, `>`, `"` and `'` as text in HTML. */
export const escapeHtml = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/** Names in one order wherever the run is: `en` collation, not the machine's locale. */
const byName = (a, b) => a.localeCompare(b, 'en');

/** Every file under `dir` with the extension, as sorted POSIX paths relative to it; none when `dir` is not there. */
export async function filesUnder(dir, ext) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(ext))
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .toSorted(byName);
}

/**
 * Runs `each` on the items one after the other (recursively, not in a loop of awaits: each picture is read, compared and let go before
 * the next, so memory stays flat), resolving once the last is done.
 */
async function inTurn(items, each, i = 0) {
  if (i >= items.length) return;
  await each(items[i]);
  await inTurn(items, each, i + 1);
}

/** Removes `dir` and the folders above it up to (not including) `stop`, each only when it is empty. */
async function removeEmptyUp(stop, dir) {
  if (dir === stop || !dir.startsWith(stop) || (await readdir(dir)).length > 0) return;
  await rm(dir, { recursive: true });
  await removeEmptyUp(stop, path.dirname(dir));
}

/**
 * Moves the pictures Cypress wrote (`raw/<spec>/<screen>/<state>/<look>.png`) to `shots/<screen>/<state>/<look>.png`, and lists the
 * failure screenshots it left in `raw` (`<test> (failed).png`) as paths relative to the run. A shot of the same name is replaced.
 */
export async function gatherShots(runDir) {
  const raw = path.join(runDir, 'raw');
  const failed = [];
  await inTurn(await filesUnder(raw, '.png'), async (rel) => {
    const parts = rel.split('/');
    if (parts.length !== 4) {
      if (rel.endsWith(' (failed).png')) failed.push(`raw/${rel}`);
      return;
    }
    const to = path.join(runDir, 'shots', ...parts.slice(1));
    await mkdir(path.dirname(to), { recursive: true });
    await rename(path.join(raw, rel), to);
    await removeEmptyUp(raw, path.dirname(path.join(raw, rel)));
  });
  return failed;
}

/**
 * The shots of a run: `{ id: '<screen>/<state>', screen, state, look, file: 'shots/<screen>/<state>/<look>.png' }`, sorted by screen,
 * state and the look order.
 */
export async function scanShots(runDir) {
  const found = (await filesUnder(path.join(runDir, 'shots'), '.png')).flatMap((rel) => {
    const parts = rel.slice(0, -'.png'.length).split('/');
    if (parts.length !== 3) return [];
    const [screen, state, look] = parts;
    return [{ id: `${screen}/${state}`, screen, state, look, file: `shots/${rel}` }];
  });
  const rank = (look) => (LOOK_ORDER.includes(look) ? LOOK_ORDER.indexOf(look) : LOOK_ORDER.length);
  return found.toSorted((a, b) => a.id.localeCompare(b.id) || rank(a.look) - rank(b.look) || a.look.localeCompare(b.look));
}

/** The records the specs wrote (`records.jsonl`): one object per line; a line that is not JSON is skipped. */
export async function readRecords(runDir) {
  const text = await readFile(path.join(runDir, 'records.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').flatMap((line) => {
    try {
      return line.trim() === '' ? [] : [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/** An attribute's value in the text of a tag, as plain text (the reporter escapes &, <, >, quotes and line breaks). */
function attribute(tag, name) {
  const start = tag.indexOf(` ${name}="`);
  if (start < 0) return '';
  const from = start + name.length + 3;
  const raw = tag.slice(from, tag.indexOf('"', from));
  return raw.replaceAll('&#10;', '\n').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&#39;', "'").replaceAll('&amp;', '&');
}

/** The `<testcase>`s of a junit report that failed, as `{ spec, name, message }`. Reads the reporter's plain XML by its tags, not with a parser. */
export function failuresIn(xml, spec = '') {
  const out = [];
  for (const chunk of xml.split('<testcase').slice(1)) {
    const open = chunk.slice(0, chunk.indexOf('>') + 1);
    // A self-closing testcase has no body.
    const end = chunk.indexOf('</testcase>');
    const body = open.endsWith('/>') || end < 0 ? '' : chunk.slice(open.length, end);
    const failure = body.indexOf('<failure');
    if (failure < 0) continue;
    const tag = body.slice(failure, body.indexOf('>', failure) + 1);
    out.push({ spec, name: attribute(open, 'name'), message: attribute(tag, 'message').split('\n')[0].slice(0, 300) });
  }
  return out;
}

async function readFailures(runDir) {
  const files = await filesUnder(path.join(runDir, 'junit'), '.xml');
  const lists = await Promise.all(files.map(async (f) => failuresIn(await readFile(path.join(runDir, 'junit', f), 'utf8'), f)));
  return lists.flat();
}

/** How many tests the junit reports ran. */
async function countTests(runDir) {
  const files = await filesUnder(path.join(runDir, 'junit'), '.xml');
  const counts = await Promise.all(files.map(async (f) => [...(await readFile(path.join(runDir, 'junit', f), 'utf8')).matchAll(/<testcase\b/g)].length));
  return counts.reduce((a, b) => a + b, 0);
}

/**
 * Compares each shot with the previous run's at the same path. Writes `diff/<id>/<look>.png` (the changed pixels in red over the
 * old one) for a changed shot. Resolves `{ changed: [{shot, pixels, diff}], added: [shot], missing: [path], same: n }`.
 */
export async function compareRuns(runDir, previousDir, shots) {
  const result = { changed: [], added: [], missing: [], same: 0 };
  if (previousDir === undefined) return result;
  const before = new Set(await filesUnder(path.join(previousDir, 'shots'), '.png'));
  await inTurn(shots, async (shot) => {
    const rel = shot.file.slice('shots/'.length);
    if (!before.has(rel)) {
      result.added.push(shot);
      return;
    }
    before.delete(rel);
    const now = PNG.sync.read(await readFile(path.join(runDir, shot.file)));
    const old = PNG.sync.read(await readFile(path.join(previousDir, shot.file)));
    if (now.width !== old.width || now.height !== old.height) {
      result.changed.push({ shot, pixels: -1, diff: null, note: `${old.width}x${old.height} before, ${now.width}x${now.height} now` });
      return;
    }
    const out = new PNG({ width: now.width, height: now.height });
    const pixels = pixelmatch(old.data, now.data, out.data, now.width, now.height, { threshold: THRESHOLD });
    if (pixels === 0) {
      result.same += 1;
      return;
    }
    const diff = `diff/${rel}`;
    await mkdir(path.dirname(path.join(runDir, diff)), { recursive: true });
    await writeFile(path.join(runDir, diff), PNG.sync.write(out));
    result.changed.push({ shot, pixels, diff, note: `${pixels} pixels differ` });
  });
  result.missing = [...before].map((rel) => `shots/${rel}`);
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// The page. No inline style, no inline script: a CSP may forbid both, and a contact sheet needs neither.

export const CSS = `
:root { color-scheme: light dark; --bg: #fff; --fg: #18181b; --muted: #52525b; --line: #d4d4d8; --accent: #1d4ed8; --warn: #b45309; --bad: #b91c1c; --ok: #15803d; }
@media (prefers-color-scheme: dark) { :root { --bg: #09090b; --fg: #f4f4f5; --muted: #a1a1aa; --line: #3f3f46; --accent: #60a5fa; --warn: #fbbf24; --bad: #f87171; --ok: #4ade80; } }
body { margin: 0 auto; max-width: 1400px; padding: 0 16px 48px; background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, sans-serif; }
a { color: var(--accent); }
h1 { margin: 24px 0 4px; font-size: 22px; }
h2 { margin: 32px 0 8px; padding-top: 8px; border-top: 1px solid var(--line); font-size: 18px; }
h3 { margin: 16px 0 4px; font-size: 14px; font-family: ui-monospace, monospace; }
.muted { color: var(--muted); }
.nav { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 12px 0; }
.summary { display: flex; flex-wrap: wrap; gap: 4px 20px; margin: 8px 0; }
.summary b { font-family: ui-monospace, monospace; }
.looks { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-start; }
.look { width: 240px; margin: 0; }
.look a { display: block; max-height: 320px; overflow: hidden; border: 1px solid var(--line); }
.look img { display: block; width: 100%; height: auto; }
.look figcaption { font-size: 12px; color: var(--muted); }
.tag { display: inline-block; padding: 0 6px; border: 1px solid currentColor; border-radius: 2px; font-size: 12px; }
.new { color: var(--ok); } .changed { color: var(--warn); } .missing, .failed { color: var(--bad); }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid var(--line); padding: 4px 8px; text-align: left; vertical-align: top; }
code { font-family: ui-monospace, monospace; font-size: 13px; }
`;

const href = (file) => file.split('/').map((segment) => encodeURIComponent(segment)).join('/');

/** One picture as a figure: a link to the file, a thumbnail (the stylesheet sizes it), and a caption with the diff status. */
function figure(file, alt, caption, status) {
  const tag = status === undefined ? '' : ` <span class="tag ${status}">${status}</span>`;
  const img = `<img loading="lazy" src="${href(file)}" alt="${escapeHtml(alt)}">`;
  return `<figure class="look"><a href="${href(file)}">${img}</a><figcaption>${escapeHtml(caption)}${tag}</figcaption></figure>`;
}

function axeCell(violations) {
  if (violations === undefined) return '';
  if (violations.length === 0) return '<span class="tag new">axe: none</span>';
  const items = violations.map((v) => `<li><code>${escapeHtml(v.rule)}</code> (${escapeHtml(v.impact ?? 'no impact')}): ${escapeHtml(v.help)}<br><span class="muted">${escapeHtml(v.nodes.join('; '))}</span></li>`);
  return `<details><summary><span class="tag changed">axe: ${violations.length}</span></summary><ul>${items.join('')}</ul></details>`;
}

/** The a11y visual pass's pictures (`visual-pass/<spec>/<state>-<look>.png`) as one block per spec; nothing when the run had none. */
function visualPassHtml(files) {
  if (files.length === 0) return [];
  const bySpec = Map.groupBy(files, (f) => f.split('/')[0]);
  const out = [
    '<h2 id="visual-pass">The accessibility visual pass</h2>',
    `<p class="muted">${files.length} pictures from cypress/e2e/a11y, in the suite's eight looks (docs/accessibility.md). The measurements are in <a href="visual-pass/a11y-visual.jsonl">a11y-visual.jsonl</a>.</p>`,
  ];
  for (const [spec, list] of bySpec) {
    const figures = list.map((f) => figure(`visual-pass/${f}`, f, f.slice(spec.length + 1)));
    out.push(`<details><summary>${escapeHtml(spec)} (${list.length})</summary><div class="looks">${figures.join('')}</div></details>`);
  }
  return out;
}

function headHtml(model) {
  const { run, shots, compare, failures, tests, previous } = model;
  const states = new Set(shots.map((s) => s.id));
  const screens = new Set(shots.map((s) => s.screen));
  const against = `against <b>${escapeHtml(previous)}</b>: changed <b>${compare.changed.length}</b>, new <b>${compare.added.length}</b>, missing <b>${compare.missing.length}</b>, same <b>${compare.same}</b>`;
  const links = ['<a href="#changes">Changes</a>', '<a href="#failed">States that failed</a>', '<a href="#masks">Masks</a>', '<a href="#looks">Looks</a>', '<a href="#unsettled">Never settled</a>', ...[...screens].map((s) => `<a href="#screen-${escapeHtml(s)}">${escapeHtml(s)}</a>`)];
  if (model.visualPass?.length > 0) links.push('<a href="#visual-pass">Visual pass</a>');
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>AIM showcase ${escapeHtml(run.name)}</title><link rel="stylesheet" href="index.css"></head><body>`,
    `<h1>AIM showcase <span class="muted">${escapeHtml(run.name)}</span></h1>`,
    `<p class="muted">A local run, for looking at (D29/D36): ${shots.length} pictures of ${states.size} states on ${screens.size} screens. The diff and axe are information; nothing here fails a build.</p>`,
    '<div class="summary">',
    `<span>states <b>${states.size}</b></span><span>pictures <b>${shots.length}</b></span><span>tests run <b>${tests}</b></span><span>failed <b>${failures.length}</b></span>`,
    previous === undefined ? '<span class="muted">no previous run to compare with</span>' : `<span>${against}</span>`,
    '</div>',
    `<nav class="nav">${links.join(' ')}</nav>`,
  ];
}

function changesHtml({ compare, previous, subset }) {
  const out = ['<h2 id="changes">Changes against the previous full run</h2>'];
  if (subset) out.push('<p class="muted">This run took some of the specs (--spec): its states are compared with the latest full run, and the states it did not take are not listed as missing.</p>');
  if (previous === undefined) return [...out, '<p class="muted">There is no earlier full run, so there is nothing to compare with.</p>'];
  if (compare.changed.length + compare.added.length + compare.missing.length === 0) return [...out, '<p>Nothing changed.</p>'];
  out.push('<table><thead><tr><th>Picture</th><th>What</th><th>Diff</th></tr></thead><tbody>');
  for (const c of compare.changed) {
    const diff = c.diff === null ? '' : `<a href="${href(c.diff)}">diff</a>`;
    out.push(`<tr><td><code>${escapeHtml(c.shot.id)}/${escapeHtml(c.shot.look)}</code></td><td><span class="tag changed">changed</span> ${escapeHtml(c.note)}</td><td>${diff}</td></tr>`);
  }
  for (const s of compare.added) out.push(`<tr><td><code>${escapeHtml(s.id)}/${escapeHtml(s.look)}</code></td><td><span class="tag new">new</span></td><td></td></tr>`);
  for (const m of compare.missing) out.push(`<tr><td><code>${escapeHtml(m.slice('shots/'.length))}</code></td><td><span class="tag missing">missing</span> in this run</td><td></td></tr>`);
  out.push('</tbody></table>');
  return out;
}

function failuresHtml({ failures, failureShots = [] }) {
  const out = ['<h2 id="failed">States that failed to produce</h2>'];
  if (failures.length === 0) return [...out, '<p>None: every test passed.</p>'];
  out.push('<table><thead><tr><th>Test</th><th>Why</th></tr></thead><tbody>');
  for (const f of failures) out.push(`<tr><td><code>${escapeHtml(f.name)}</code><br><span class="muted">${escapeHtml(f.spec)}</span></td><td>${escapeHtml(f.message)}</td></tr>`);
  out.push('</tbody></table>');
  const links = failureShots.map((f) => `<a href="${href(f)}">${escapeHtml(path.basename(f))}</a>`);
  if (links.length > 0) out.push(`<p>Failure screenshots: ${links.join(', ')}</p>`);
  return out;
}

function masksHtml({ badMasks: bad = [] }) {
  const out = ['<h2 id="masks">Masks that look wrong</h2>'];
  if (bad.length === 0) return [...out, '<p>None: every mask is a line of text.</p>'];
  const rows = bad.map((b) => `<tr><td><code>${escapeHtml(b.shot.id)}/${escapeHtml(b.shot.look)}</code></td><td>${(b.fraction * 100).toFixed(1)} % black, a block of black over ${wideOf(b.width)} px wide and ${b.wideRows} px tall</td></tr>`);
  return [...out, '<table><thead><tr><th>Picture</th><th>What</th></tr></thead><tbody>', ...rows, '</tbody></table>'];
}

function disagreeHtml({ disagree = [] }) {
  const out = ['<h2 id="looks">Looks shot at different heights</h2>'];
  if (disagree.length === 0) return [...out, '<p>None: every light and dark pair is equally tall.</p>'];
  const rows = disagree.map((d) => `<tr><td><code>${escapeHtml(d.id)}/${escapeHtml(d.size)}</code></td><td>light ${d.light} px, dark ${d.dark} px: one was shot before the page settled</td></tr>`);
  return [...out, '<table><thead><tr><th>Picture</th><th>What</th></tr></thead><tbody>', ...rows, '</tbody></table>'];
}

function unsettledHtml({ unsettled = [] }) {
  const out = ['<h2 id="unsettled">States that never settled</h2>'];
  if (unsettled.length === 0) return [...out, '<p>None: every look waited for a page whose height held still.</p>'];
  out.push('<p class="muted">The page was still changing after 12 s and was shot as it was: its pictures may differ from run to run, or from each other.</p>');
  const rows = unsettled.map((u) => `<tr><td><code>${escapeHtml(u.id)}/${escapeHtml(u.look)}</code></td><td>${escapeHtml(u.spec ?? '')}</td></tr>`);
  return [...out, '<table><thead><tr><th>Picture</th><th>Spec</th></tr></thead><tbody>', ...rows, '</tbody></table>'];
}

function screensHtml({ shots, compare, axe }) {
  const status = new Map([...compare.changed.map((c) => [c.shot.file, 'changed']), ...compare.added.map((s) => [s.file, 'new'])]);
  const out = [];
  for (const screen of new Set(shots.map((s) => s.screen))) {
    out.push(`<h2 id="screen-${escapeHtml(screen)}">${escapeHtml(screen)}</h2>`);
    for (const id of new Set(shots.filter((s) => s.screen === screen).map((s) => s.id))) {
      out.push(`<h3>${escapeHtml(id)} ${axeCell(axe.get(id))}</h3>`);
      const figures = shots.filter((s) => s.id === id).map((s) => figure(s.file, `${s.id} ${s.look}`, s.look, status.get(s.file)));
      out.push(`<div class="looks">${figures.join('')}</div>`);
    }
  }
  return out;
}

/** The index page's HTML for the model `buildModel` makes. */
export function renderIndex(model) {
  const parts = [...headHtml(model), ...changesHtml(model), ...failuresHtml(model), ...masksHtml(model), ...disagreeHtml(model), ...unsettledHtml(model), ...screensHtml(model), ...visualPassHtml(model.visualPass ?? []), '</body></html>'];
  return parts.join('\n');
}

/**
 * A mask is a piece of a line of text: a run of solid black MASK_WIDE of the picture's width (at most MASK_WIDE_PX) for more than
 * MASK_MAX_ROWS rows in a row is a block that swallows the page. The width scales, so a 320 px picture can flag too.
 */
export const MASK_WIDE = 0.9;
export const MASK_WIDE_PX = 400;
export const MASK_MAX_ROWS = 40;

/**
 * Measures the masks (the showcase paints a volatile text solid #000) in a picture: the longest stretch of rows that each hold a black run
 * of `wideOf(width)` or more (`wideRows`), and the share of pixels that are exactly #000. Real pages carry no pure black (the dark theme's
 * page is #09090b). A column of masked dates down a table is tall but narrow and passes; a mask that spans a block of the page does not.
 * Three masked full-width lines in a row still flag; a column of masked dates does not.
 */
/** One row of a picture: how many pixels are exactly #000, and the longest run of them. */
function blackInRow({ width, data }, y) {
  let black = 0;
  let run = 0;
  let longest = 0;
  for (let x = 0; x < width; x += 1) {
    const i = (y * width + x) * 4;
    const isBlack = data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 255;
    run = isBlack ? run + 1 : 0;
    black += isBlack ? 1 : 0;
    longest = Math.max(longest, run);
  }
  return { black, longest };
}

/** How wide a run of black must be, in a picture this wide, to count as a block. */
export const wideOf = (width) => Math.min(MASK_WIDE_PX, Math.floor(width * MASK_WIDE));

export function maskReport(png) {
  const wide = wideOf(png.width);
  let black = 0;
  let wideRows = 0;
  let streak = 0;
  for (let y = 0; y < png.height; y += 1) {
    const row = blackInRow(png, y);
    black += row.black;
    streak = row.longest >= wide ? streak + 1 : 0;
    wideRows = Math.max(wideRows, streak);
  }
  return { fraction: black / (png.width * png.height), wideRows };
}

/** The shots whose masks are off (see maskReport), as `{ shot, fraction, wideRows }`. */
export async function badMasks(runDir, shots) {
  const bad = [];
  await inTurn(shots, async (shot) => {
    const png = PNG.sync.read(await readFile(path.join(runDir, shot.file)));
    const report = maskReport(png);
    if (report.wideRows > MASK_MAX_ROWS) bad.push({ shot, width: png.width, ...report });
  });
  return bad;
}

/** A picture's height, read from its PNG header (width and height are the first two numbers after the signature). */
async function pngHeight(file) {
  const handle = await open(file);
  try {
    const head = Buffer.alloc(24);
    await handle.read(head, 0, 24, 0);
    return head.readUInt32BE(20);
  } finally {
    await handle.close();
  }
}

/** The most two looks of one size (light and dark) may differ in height: more means one of them was shot before the page settled. */
export const LOOK_HEIGHT_TOLERANCE_PX = 2;

/**
 * The states whose light and dark pictures of one size are not equally tall. The scheme changes colours, not layout, so a difference
 * means a look was shot before the page had settled (a log or a table still laying out, a bar still moving). Resolves
 * `{ id, size, light, dark }` per disagreement.
 */
export async function looksThatDisagree(runDir, shots) {
  const heights = new Map(await Promise.all(shots.map(async (shot) => [`${shot.id}|${shot.look}`, await pngHeight(path.join(runDir, shot.file))])));
  const out = [];
  for (const shot of shots.filter((s) => s.look.endsWith('-light'))) {
    const size = shot.look.slice(0, -'-light'.length);
    const light = heights.get(`${shot.id}|${size}-light`);
    const dark = heights.get(`${shot.id}|${size}-dark`);
    if (dark !== undefined && Math.abs(light - dark) > LOOK_HEIGHT_TOLERANCE_PX) out.push({ id: shot.id, size, light, dark });
  }
  return out;
}

/** Everything the page shows, read from the run folder (and the previous run's pictures). */
export async function buildModel(runDir, previousDir, { subset = false } = {}) {
  const failureShots = await gatherShots(runDir);
  const shots = await scanShots(runDir);
  const records = await readRecords(runDir);
  const axe = new Map(records.filter((r) => r.kind === 'axe').map((r) => [r.id, r.violations]));
  return {
    run: { name: path.basename(runDir) },
    previous: previousDir === undefined ? undefined : path.basename(previousDir),
    shots,
    subset,
    compare: subset ? { ...(await compareRuns(runDir, previousDir, shots)), missing: [] } : await compareRuns(runDir, previousDir, shots),
    failures: await readFailures(runDir),
    failureShots,
    badMasks: await badMasks(runDir, shots),
    disagree: await looksThatDisagree(runDir, shots),
    visualPass: await filesUnder(path.join(runDir, 'visual-pass'), '.png'),
    tests: await countTests(runDir),
    axe,
    unsettled: records.filter((r) => r.kind === 'unsettled'),
  };
}

/** Writes index.html and index.css into the run folder; resolves the model. */
export async function writeIndex(runDir, previousDir, options) {
  const model = await buildModel(runDir, previousDir, options);
  await writeFile(path.join(runDir, 'index.css'), CSS);
  await writeFile(path.join(runDir, 'index.html'), renderIndex(model));
  await writeFile(
    path.join(runDir, 'manifest.json'),
    `${JSON.stringify({ run: model.run.name, previous: model.previous ?? null, shots: model.shots.map((s) => s.file), changed: model.compare.changed.map((c) => c.shot.file), added: model.compare.added.map((s) => s.file), missing: model.compare.missing, failures: model.failures }, null, 2)}\n`,
  );
  return model;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [runDir, ...flags] = args;
  const subset = flags.includes('--subset');
  const at = flags.indexOf('--previous');
  const previous = at < 0 ? undefined : flags[at + 1];
  const known = flags.filter((f, i) => f === '--subset' || f === '--previous' || (i === at + 1 && previous !== undefined));
  if (args.length === 0 || known.length !== flags.length || (at >= 0 && previous === undefined)) {
    console.error('usage: node scripts/showcase-index.mjs <run folder> [--previous <older run folder>] [--subset]');
    process.exitCode = 2;
  } else {
    const model = await writeIndex(path.resolve(runDir), previous === undefined ? undefined : path.resolve(previous), { subset });
    console.log(`showcase: ${model.shots.length} pictures, ${model.compare.changed.length} changed, ${model.compare.added.length} new, ${model.compare.missing.length} missing, ${model.failures.length} failed tests; ${path.join(runDir, 'index.html')}`);
  }
}
