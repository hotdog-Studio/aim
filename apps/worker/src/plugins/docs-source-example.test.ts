import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Source, SourceSession, SourceType } from '@aim/core/plugins';
import { linkPluginModules, loadDropIns } from './load.ts';
import { PluginRegistry } from './registry.ts';

/** The guide the example lives in, and the worker's own packages the example imports (`zod`). */
const GUIDE = fileURLToPath(new URL('../../../../docs/plugins.md', import.meta.url));
const WORKER_MODULES = fileURLToPath(new URL('../../node_modules', import.meta.url));

/** The drop-in source example of `docs/plugins.md`, as written there: the one code block that declares a source type. */
async function exampleFromGuide(): Promise<string> {
  const guide = await readFile(GUIDE, 'utf8');
  const blocks = [...guide.matchAll(/```js\r?\n([\s\S]*?)```/g)].map((m) => m[1]!);
  const found = blocks.filter((block) => block.includes("pluginKind: 'source'"));
  expect(found).toHaveLength(1);
  return found[0]!;
}

let dir: string;
let cards: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-docs-source-'));
  cards = path.join(dir, 'cards');
  await mkdir(path.join(dir, 'plugins'));
  await mkdir(path.join(cards, 'A7', 'DCIM'), { recursive: true });
  await mkdir(path.join(cards, '.hidden'), { recursive: true });
  await writeFile(path.join(cards, 'A7', 'DCIM', 'DSC0001.JPG'), 'jpg-bytes');
  await writeFile(path.join(cards, 'A7', 'notes.txt'), 'abc');
  await writeFile(path.join(cards, 'loose.jpg'), 'not a card');
  await writeFile(path.join(dir, 'plugins', 'folder-cards.mjs'), await exampleFromGuide());
  await linkPluginModules(path.join(dir, 'plugins'), WORKER_MODULES, () => {});
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function load(): Promise<PluginRegistry> {
  const reg = new PluginRegistry();
  await loadDropIns(path.join(dir, 'plugins'), reg);
  return reg;
}

async function sourceOf(reg: PluginRegistry, instance = 'studio'): Promise<Source> {
  const type = reg.get('source', 'folder-cards') as SourceType;
  const config = type.config.parse({ dir: cards });
  return type.create(instance, config, { run: () => Promise.reject(new Error('unused')), log: () => {} });
}

async function filesOf(session: SourceSession): Promise<string[]> {
  const relpaths: string[] = [];
  for await (const f of session.list()) relpaths.push(f.relpath);
  return relpaths;
}

describe('the drop-in source example in docs/plugins.md', () => {
  it('loads as written, as a source type that is not built in, with no load error', async () => {
    const reg = await load();
    expect(reg.errors).toEqual([]);
    expect(reg.describe().find((d) => d.typeId === 'folder-cards')).toMatchObject({
      kind: 'source',
      displayName: 'Folder of cards',
      builtin: false,
      capabilities: { mounts: false, camera: false, cameraFolders: false, removable: false },
    });
  });

  it('asks for a folder, with the directory picker, and refuses an empty one', async () => {
    const reg = await load();
    expect(await reg.validateInstanceConfig('source', 'folder-cards', { dir: cards })).toEqual([]);
    expect(await reg.validateInstanceConfig('source', 'folder-cards', { dir: '' })).toEqual([expect.objectContaining({ path: 'dir' })]);
    expect(reg.describe().find((d) => d.typeId === 'folder-cards')?.schema.properties).toMatchObject({ dir: { widget: 'dir' } });
  });

  it('polls each folder as a card of its instance, and leaves hidden folders and loose files out', async () => {
    const source = await sourceOf(await load());
    const found = await source.poll();
    expect(found.map((d) => ({ id: d.id, label: d.label, sourceKind: d.sourceKind, sourceInstance: d.sourceInstance }))).toEqual([
      { id: 'studio-A7', label: 'A7', sourceKind: 'folder-cards', sourceInstance: 'studio' },
    ]);
  });

  it('gives two instances of the type different card ids for folders of one name', async () => {
    const reg = await load();
    const [one, two] = await Promise.all([sourceOf(reg, 'studio'), sourceOf(reg, 'office')]);
    const ids = [...(await one!.poll()), ...(await two!.poll())].map((d) => d.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('opens a card and lists its files in place, whole', async () => {
    const source = await sourceOf(await load());
    const [card] = await source.poll();
    const session = await source.open(card!);
    expect(await filesOf(session)).toEqual(['DCIM/DSC0001.JPG', 'notes.txt']);
  });

  it('reads a file where it is: materialize answers the path inside the folder', async () => {
    const source = await sourceOf(await load());
    const [card] = await source.poll();
    const session = await source.open(card!);
    const first = await session.list()[Symbol.asyncIterator]().next();
    expect(await session.materialize(first.value, path.join(dir, 'work'))).toBe(path.join(cards, 'A7', 'DCIM', 'DSC0001.JPG'));
  });

  it('polls nothing while the folder does not exist yet', async () => {
    const type = (await load()).get('source', 'folder-cards') as SourceType;
    const source = type.create('studio', { dir: path.join(dir, 'later') }, { run: () => Promise.reject(new Error('unused')), log: () => {} });
    expect(await source.poll()).toEqual([]);
  });
});
