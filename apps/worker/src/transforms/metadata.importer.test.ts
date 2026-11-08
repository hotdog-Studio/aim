import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobs } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { copyCard, fixtureCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tagsOf } from '../../test/helpers/share-fixtures.ts';
import { tree } from '../../test/helpers/tree.ts';
import { endExiftool } from '../dates.ts';

/**
 * The metadata stamp through a real import (ledger 299, R602): the camera's own `.xmp` is found by the scan, listed on its RAW as
 * a sidecar, taken as the seed of the stamped sidecar, and the stamped file lands beside the RAW under the name the instance
 * gives it (`DSC.xmp`, or `DSC.ARW.xmp` with `sidecar_naming: full`). The unit cases in `metadata.test.ts` hand the transform a
 * `sidecars` list; these prove the list is the one the importer builds.
 */
const CAMERA_XMP = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" crs:Exposure2012="+0.65" xmp:Rating="4"/>
</rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>
`;
/** One card per case: a job indexes what it imports, so a second job over the same card would import nothing. */
const CARDS = ['seeded-stem', 'seeded-full'];

describe('the metadata stamp through the worker', { timeout: 60_000 }, () => {
  let worker: TestWorker;

  beforeAll(async () => {
    worker = await startWorker({
      prepare: async (fakeDir) => {
        for (const name of CARDS) {
          const card = path.join(fakeDir, name);
          await copyCard(fixtureCard('pair-sidecar'), card);
          await mkdir(path.join(card, 'DCIM', '100MSDCF'), { recursive: true });
          await writeFile(path.join(card, 'DCIM', '100MSDCF', 'DSC.xmp'), CAMERA_XMP);
        }
      },
    });
    await worker.waitFor((s) => CARDS.every((name) => s.devices.some((d) => d.id === `fake-${name}` && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await Promise.all([worker?.stop(), endExiftool()]);
  });

  /** Imports `card` with the stamp on its RAW only (the JPEG of the pair would make a second `DSC.xmp` under the default name). */
  async function importWith(card: string, root: string, config: Record<string, unknown>): Promise<JobRow> {
    worker.writeSettings({
      version: 1,
      general: { auto_import: false, thumbnails: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root, sidecars: true } }],
      transforms: [{ id: 'stamp', type: 'metadata', name: 'Stamp', apply_to: { kinds: ['photo'], extensions: ['arw'] }, config: { artist: 'Jane Doe', keywords: ['new'], ...config } }],
    });
    const id = await worker.queue.enqueue(`fake-${card}`, 'manual', {});
    await worker.queue.drain();
    return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  }

  it('starts the stamped sidecar from the camera’s .xmp the scan found beside the RAW, and lands it under the card’s name', async () => {
    const root = path.join(worker.configDir, 'nas-seeded');
    const job = await importWith('seeded-stem', root, {});

    expect(job).toMatchObject({ status: 'success', files_failed: 0 });
    expect(await tree(root)).toEqual(['2026/2026-10-23/DSC.ARW', '2026/2026-10-23/DSC.JPG', '2026/2026-10-23/DSC.xmp']);
    const tags = await tagsOf(path.join(root, '2026', '2026-10-23', 'DSC.xmp'));
    expect(tags['XMP-crs:Exposure2012']).toBe('+0.65');
    expect(tags['XMP-xmp:Rating']).toBe(4);
    expect(tags['XMP-dc:Creator']).toBe('Jane Doe');
    expect(tags['XMP-dc:Subject']).toBe('new');
  });

  it('with sidecar_naming full lands <file>.<ext>.xmp beside the RAW, seeded from the same camera .xmp, and leaves the camera’s own beside it', async () => {
    const root = path.join(worker.configDir, 'nas-seeded-full');
    const job = await importWith('seeded-full', root, { sidecar_naming: 'full' });

    expect(job).toMatchObject({ status: 'success', files_failed: 0 });
    expect(await tree(root)).toEqual(['2026/2026-10-23/DSC.ARW', '2026/2026-10-23/DSC.ARW.xmp', '2026/2026-10-23/DSC.JPG', '2026/2026-10-23/DSC.xmp']);
    const stamped = await tagsOf(path.join(root, '2026', '2026-10-23', 'DSC.ARW.xmp'));
    expect(stamped['XMP-crs:Exposure2012']).toBe('+0.65');
    expect(stamped['XMP-dc:Creator']).toBe('Jane Doe');
    expect((await tagsOf(path.join(root, '2026', '2026-10-23', 'DSC.xmp')))['XMP-dc:Creator']).toBeUndefined();
  });
});
