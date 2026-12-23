// The keys of the installer's left-out record (`left-out-at-install.txt`, written by the Windows installer, read by the worker in apps/worker/src/tools.ts) are
// the shipped tools of scripts/tools-manifest.json, and each key stands for the programs the manifest says it provides (plus `nona`, which Hugin's executor starts).
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { URL } from 'node:url';
import { loadManifest, toolsOf } from './tools-manifest.mjs';

const manifest = loadManifest();
const sorted = (list) => [...list].toSorted((a, b) => a.localeCompare(b));
/** What the executor of a Hugin program starts by name: not provided by the manifest as a program of its own. */
const STARTED_BY_HUGIN = ['nona'];
/** The tools only the Linux keys ship: gphoto2 and perl have no Windows build, and only the Windows installer has a record of what a person left out, so they have no key. */
const LINUX_ONLY_TOOLS = ['gphoto2', 'perl'];

describe('the left-out record', () => {
  it('has a key for every tool of every platform the manifest ships, and for no other (bar a Linux-only tool, which no Windows installer leaves out)', async () => {
    const { LEFT_OUT_PROGRAMS } = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
    for (const key of Object.keys(manifest.platforms)) {
      const shipped = Object.entries(toolsOf(manifest, key)).filter(([name, tool]) => tool.ships && !LINUX_ONLY_TOOLS.includes(name)).map(([name]) => name);
      assert.deepEqual(sorted(Object.keys(LEFT_OUT_PROGRAMS)), sorted(shipped), `the record's keys are what ${key} ships`);
    }
  });

  it("names every key by the installer's item: the same keys as the programs table, with Hugin capitalised as on the components page", async () => {
    const { LEFT_OUT_PROGRAMS, LEFT_OUT_ITEMS } = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
    assert.deepEqual(sorted(Object.keys(LEFT_OUT_ITEMS)), sorted(Object.keys(LEFT_OUT_PROGRAMS)));
    assert.deepEqual(LEFT_OUT_ITEMS, { ffmpeg: 'ffmpeg', rclone: 'rclone', restic: 'restic', dnglab: 'dnglab', hugin: 'Hugin' });
  });

  it("makes each key stand for every program the manifest says that tool provides", async () => {
    const { LEFT_OUT_PROGRAMS } = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
    for (const key of Object.keys(manifest.platforms)) {
      for (const [tool, programs] of Object.entries(LEFT_OUT_PROGRAMS)) {
        const provided = toolsOf(manifest, key)[tool].provides;
        const extra = tool === 'hugin' ? STARTED_BY_HUGIN : [];
        assert.deepEqual(sorted(programs), sorted([...provided, ...extra]), `${tool} on ${key}`);
      }
    }
  });
});
