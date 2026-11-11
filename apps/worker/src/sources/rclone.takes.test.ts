import { takesOf } from '@aim/core/plugins';
import type { SourceFile } from '@aim/core/plugins';
import type { RcClient } from '../rclone/flags.ts';
import type { ListItem } from '../rclone/rcd.ts';
import { rcloneExporter } from '../exporters/rclone.ts';
import { RcloneSource, RcloneSourceConfigSchema } from './rclone.ts';

/**
 * R511 (Task 170): the rclone source and exporter take all three media kinds. The exporter declares `takes` (the default,
 * photo and video, would leave a voice recorder's WAV for the other destinations only); the source lists every file of a
 * card with no filter by kind, so an audio file reaches the scan. The Folder exporter's `takes` is in `importer.audio.test.ts`.
 */

const MOD = '2026-10-23T14:30:12.000000000Z';
const item = (Path: string): ListItem => ({ Path, IsDir: false, Size: 10, ModTime: MOD });
/** A card of one folder holding a photo, a video and an audio recording, each of a different type. */
const LISTING: ListItem[] = [item('Trip/IMG_0001.JPG'), item('Trip/MOV_0002.MP4'), item('Trip/REC_0003.WAV'), item('Trip/REC_0004.FLAC')];

describe('the rclone exporter and source take all three kinds (R511)', () => {
  it('R511: the exporter type declares photo, video and audio', () => {
    expect(rcloneExporter.takes).toEqual(['photo', 'video', 'audio']);
    expect(takesOf(rcloneExporter, rcloneExporter.config.parse({ remote: 'b2' }))).toEqual(['photo', 'video', 'audio']);
  });

  it('R511: the source lists the audio files of a card beside its photos and videos', async () => {
    let now = 0;
    const rcd = {
      ensure: async () => undefined,
      listRemotes: async () => ['sftp'],
      list: async () => LISTING,
    } as unknown as RcClient;
    const source = new RcloneSource({
      config: RcloneSourceConfigSchema.parse({ remote: 'sftp', settle_s: 1 }),
      instance: 'cam',
      log: () => undefined,
      rcd: () => rcd,
      installed: () => Promise.resolve(true),
      now: () => now,
      sleep: () => Promise.resolve(),
      relistMs: 0,
    });
    // The card is offered once its listing has stayed as it is for settle_s.
    await source.poll();
    now = 2000;
    const cards = await source.poll();
    expect(cards.map((c) => c.id)).toEqual(['rclone-sftp-Trip']);

    const session = await source.open(cards[0]!);
    const files: SourceFile[] = [];
    for await (const f of session.list()) files.push(f);
    await session.close();
    expect(files.map((f) => f.relpath).sort((a, b) => a.localeCompare(b))).toEqual(['IMG_0001.JPG', 'MOV_0002.MP4', 'REC_0003.WAV', 'REC_0004.FLAC']);
  });
});
