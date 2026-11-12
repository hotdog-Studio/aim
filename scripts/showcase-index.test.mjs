import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PNG } from 'pngjs';
import { badMasks, compareRuns, escapeHtml, failuresIn, filesUnder, gatherShots, looksThatDisagree, readRecords, renderIndex, scanShots, writeIndex } from './showcase-index.mjs';

/** A solid picture of the colour. */
function picture(width, height, [r, g, b]) {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i += 1) png.data.set([r, g, b, 255], i * 4);
  return PNG.sync.write(png);
}

async function put(dir, rel, data) {
  await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
  await writeFile(path.join(dir, rel), data);
}

let tmp;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'showcase-index-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('showcase-index: collecting a run', () => {
  it('moves what Cypress wrote to shots/<screen>/<state>/<look>.png and lists the failure screenshots', async () => {
    const red = picture(4, 4, [255, 0, 0]);
    await put(tmp, 'raw/jobs.cy.ts/jobs/empty/desktop-light.png', red);
    await put(tmp, 'raw/jobs.cy.ts/jobs/empty/phone-dark.png', red);
    await put(tmp, 'raw/jobs.cy.ts/showcase jobs -- a test (failed).png', red);
    const failed = await gatherShots(tmp);
    assert.deepEqual(await readdir(path.join(tmp, 'raw', 'jobs.cy.ts')), ['showcase jobs -- a test (failed).png'], 'the folders it emptied are gone');
    assert.deepEqual(failed, ['raw/jobs.cy.ts/showcase jobs -- a test (failed).png']);
    assert.deepEqual(await filesUnder(path.join(tmp, 'shots'), '.png'), ['jobs/empty/desktop-light.png', 'jobs/empty/phone-dark.png']);
  });

  it('lists the shots by screen, state and look order', async () => {
    const red = picture(2, 2, [255, 0, 0]);
    for (const rel of ['b/two/phone-dark.png', 'b/two/desktop-light.png', 'a/one/zoom-light.png', 'a/one/desktop-dark.png', 'a/one/odd.png']) await put(tmp, `shots/${rel}`, red);
    const shots = await scanShots(tmp);
    assert.deepEqual(shots.map((s) => `${s.id}/${s.look}`), ['a/one/desktop-dark', 'a/one/zoom-light', 'a/one/odd', 'b/two/desktop-light', 'b/two/phone-dark']);
    assert.equal(shots[0].file, 'shots/a/one/desktop-dark.png');
  });

  it('skips a record line that is not JSON', async () => {
    await put(tmp, 'records.jsonl', '{"kind":"shot","id":"a/b"}\nnot json\n\n{"kind":"axe","id":"a/b","violations":[]}\n');
    assert.deepEqual((await readRecords(tmp)).map((r) => r.kind), ['shot', 'axe']);
  });

  it('reads the failed tests of a junit report', () => {
    const xml = [
      '<testsuites><testsuite name="s">',
      '<testcase name="showcase: a passes" time="1"></testcase>',
      '<testcase name="showcase: b fails &amp; more" time="1"><failure message="Timed out: expected &apos;x&apos;&#10;second line" type="AssertionError">stack</failure></testcase>',
      '<testcase name="c empty"/>',
      '</testsuite></testsuites>',
    ].join('\n');
    assert.deepEqual(failuresIn(xml, 'f.xml'), [{ spec: 'f.xml', name: 'showcase: b fails & more', message: "Timed out: expected 'x'" }]);
  });
});

describe('showcase-index: the diff against the previous run', () => {
  it('tells same, changed (with a diff picture), new and missing apart, and a different size as changed', async () => {
    const prev = path.join(tmp, 'prev');
    const run = path.join(tmp, 'run');
    await put(prev, 'shots/s/same/desktop-light.png', picture(4, 4, [10, 10, 10]));
    await put(prev, 'shots/s/changed/desktop-light.png', picture(4, 4, [10, 10, 10]));
    await put(prev, 'shots/s/resized/desktop-light.png', picture(4, 4, [10, 10, 10]));
    await put(prev, 'shots/s/gone/desktop-light.png', picture(4, 4, [10, 10, 10]));
    await put(run, 'shots/s/same/desktop-light.png', picture(4, 4, [10, 10, 10]));
    await put(run, 'shots/s/changed/desktop-light.png', picture(4, 4, [250, 250, 250]));
    await put(run, 'shots/s/resized/desktop-light.png', picture(4, 6, [10, 10, 10]));
    await put(run, 'shots/s/fresh/desktop-light.png', picture(4, 4, [10, 10, 10]));
    const shots = await scanShots(run);
    const result = await compareRuns(run, prev, shots);
    assert.equal(result.same, 1);
    assert.deepEqual(result.changed.map((c) => c.shot.id).toSorted(), ['s/changed', 's/resized']);
    assert.deepEqual(result.added.map((s) => s.id), ['s/fresh']);
    assert.deepEqual(result.missing, ['shots/s/gone/desktop-light.png']);
    const changed = result.changed.find((c) => c.shot.id === 's/changed');
    assert.equal(changed.pixels, 16);
    assert.ok((await stat(path.join(run, changed.diff))).size > 0, 'the diff picture is written');
    assert.equal(result.changed.find((c) => c.shot.id === 's/resized').diff, null);
  });

  it('has nothing to compare without a previous run', async () => {
    await put(tmp, 'shots/s/a/desktop-light.png', picture(2, 2, [1, 2, 3]));
    const result = await compareRuns(tmp, undefined, await scanShots(tmp));
    assert.deepEqual(result, { changed: [], added: [], missing: [], same: 0 });
  });
});

describe('showcase-index: the masks', () => {
  /** A white picture with a solid black box at (x, y). */
  function withBox(width, height, box) {
    const png = new PNG({ width, height });
    png.data.fill(255);
    for (let y = box.y; y < box.y + box.h; y += 1) for (let x = box.x; x < box.x + box.w; x += 1) png.data.set([0, 0, 0, 255], (y * width + x) * 4);
    return PNG.sync.write(png);
  }

  it('flags three masked full-width lines in a phone picture, which a fixed 400 px threshold missed', async () => {
    await put(tmp, 'shots/s/lines/phone-light.png', withBox(375, 800, { x: 10, y: 100, w: 340, h: 60 }));
    await put(tmp, 'shots/s/word/phone-light.png', withBox(375, 800, { x: 10, y: 100, w: 90, h: 16 }));
    const bad = await badMasks(tmp, await scanShots(tmp));
    assert.deepEqual(bad.map((b) => b.shot.id), ['s/lines']);
  });

  it('lets a mask the size of a line of text pass, and flags a block that swallows the page', async () => {
    await put(tmp, 'shots/s/line/desktop-light.png', withBox(1000, 2000, { x: 10, y: 10, w: 120, h: 16 }));
    await put(tmp, 'shots/s/tall/desktop-light.png', withBox(1000, 2000, { x: 10, y: 1500, w: 900, h: 500 }));
    await put(tmp, 'shots/s/wide/desktop-light.png', withBox(1000, 200, { x: 0, y: 0, w: 1000, h: 100 }));
    // A column of masked dates down a table: 470 px tall, 120 px wide.
    await put(tmp, 'shots/s/column/desktop-light.png', withBox(1000, 2000, { x: 10, y: 300, w: 120, h: 470 }));
    const bad = await badMasks(tmp, await scanShots(tmp));
    assert.deepEqual(bad.map((b) => b.shot.id).toSorted(), ['s/tall', 's/wide']);
    assert.equal(bad.find((b) => b.shot.id === 's/tall').wideRows, 500);
  });
});

describe('showcase-index: looks shot before the page settled', () => {
  it('names a state whose light picture is not as tall as its dark one, and a pair of equal height passes', async () => {
    const grey = [128, 128, 128];
    await put(tmp, 'shots/s/early/desktop-light.png', picture(100, 1174, grey));
    await put(tmp, 'shots/s/early/desktop-dark.png', picture(100, 1452, grey));
    await put(tmp, 'shots/s/early/phone-light.png', picture(50, 900, grey));
    await put(tmp, 'shots/s/early/phone-dark.png', picture(50, 900, grey));
    await put(tmp, 'shots/s/steady/desktop-light.png', picture(100, 800, grey));
    await put(tmp, 'shots/s/steady/desktop-dark.png', picture(100, 801, grey));
    const found = await looksThatDisagree(tmp, await scanShots(tmp));
    assert.deepEqual(found, [{ id: 's/early', size: 'desktop', light: 1174, dark: 1452 }]);
  });
});

describe('showcase-index: a run that took some of the specs, and states that never settled', () => {
  it('lists no missing picture for a subset run, which is only compared with the states it took', async () => {
    const prev = path.join(tmp, 'prev');
    const run = path.join(tmp, 'run');
    await put(prev, 'shots/s/a/desktop-light.png', picture(4, 4, [10, 10, 10]));
    await put(prev, 'shots/other/b/desktop-light.png', picture(4, 4, [10, 10, 10]));
    await put(run, 'shots/s/a/desktop-light.png', picture(4, 4, [200, 10, 10]));
    const full = await writeIndex(run, prev);
    assert.deepEqual(full.compare.missing, ['shots/other/b/desktop-light.png']);
    const subset = await writeIndex(run, prev, { subset: true });
    assert.deepEqual(subset.compare.missing, []);
    assert.equal(subset.compare.changed.length, 1);
    assert.match(await readFile(path.join(run, 'index.html'), 'utf8'), /compared with the latest full run/);
  });

  it('lists the looks that hit the settle cap under their own heading', async () => {
    await put(tmp, 'shots/s/slow/desktop-light.png', picture(2, 2, [1, 2, 3]));
    await put(tmp, 'records.jsonl', `${JSON.stringify({ kind: 'unsettled', id: 's/slow', look: 'desktop-light', spec: 'cypress/e2e/showcase/x.cy.ts' })}\n`);
    await writeIndex(tmp, undefined);
    const html = await readFile(path.join(tmp, 'index.html'), 'utf8');
    assert.match(html, /States that never settled/);
    assert.match(html, /<code>s\/slow\/desktop-light<\/code>/);
    const clean = await mkdtemp(path.join(os.tmpdir(), 'showcase-clean-'));
    try {
      await put(clean, 'shots/s/a/desktop-light.png', picture(2, 2, [1, 2, 3]));
      await writeIndex(clean, undefined);
      assert.match(await readFile(path.join(clean, 'index.html'), 'utf8'), /None: every look waited/);
    } finally {
      await rm(clean, { recursive: true, force: true });
    }
  });
});

describe('showcase-index: the page', () => {
  it('writes an index with no inline style or script (a CSP may forbid both), the shots, the axe results and the failures', async () => {
    await put(tmp, 'raw/x.cy.ts/jobs/empty/desktop-light.png', picture(2, 2, [1, 2, 3]));
    await put(tmp, 'raw/x.cy.ts/showcase x -- a b (failed).png', picture(2, 2, [1, 2, 3]));
    await put(tmp, 'records.jsonl', `${JSON.stringify({ kind: 'axe', id: 'jobs/empty', violations: [{ rule: 'color-contrast', impact: 'serious', help: 'Contrast <low>', nodes: ['p.x'] }] })}\n`);
    await put(tmp, 'junit/a.xml', '<testsuite><testcase name="showcase x a &lt;b&gt;"><failure message="boom">s</failure></testcase></testsuite>');
    await writeIndex(tmp, undefined);
    const html = await readFile(path.join(tmp, 'index.html'), 'utf8');
    assert.ok(!/<style|\sstyle=|<script|\son[a-z]+=/i.test(html), 'no inline style, script or handler');
    assert.match(html, /<link rel="stylesheet" href="index\.css">/);
    assert.match(html, /src="shots\/jobs\/empty\/desktop-light\.png"/);
    assert.match(html, /axe: 1/);
    assert.match(html, /Contrast &lt;low&gt;/);
    assert.match(html, /States that failed to produce/);
    assert.match(html, /showcase x a &lt;b&gt;/);
    assert.ok((await stat(path.join(tmp, 'index.css'))).size > 0);
    const manifest = JSON.parse(await readFile(path.join(tmp, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.shots, ['shots/jobs/empty/desktop-light.png']);
  });

  it('says there is nothing to compare with on a first run, and escapes what it prints', () => {
    const model = { run: { name: 'r<1>' }, previous: undefined, shots: [], compare: { changed: [], added: [], missing: [], same: 0 }, failures: [], failureShots: [], axe: new Map(), tests: 0 };
    const html = renderIndex(model);
    assert.match(html, /nothing to compare with/);
    assert.match(html, /r&lt;1&gt;/);
    assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});
