import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { DeviceInfo, Source } from '@aim/core/plugins';
import { DirSession } from './dir-session.ts';
import { walkDir } from './walk.ts';

/** Subfolders of `dir` act as cards, for development and tests. */
export class FakeSource implements Source {
  kind = 'fake' as const;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async poll(): Promise<DeviceInfo[]> {
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch {
      return []; // the worker may start before fixtures exist
    }
    const devices: DeviceInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      let size = 0;
      for await (const f of walkDir(path.join(this.dir, entry.name), { skipHidden: false })) {
        size += f.size;
      }
      devices.push({
        id: `fake-${entry.name}`,
        sourceKind: 'fake',
        label: entry.name,
        model: 'Fake card',
        fstype: 'fake',
        size,
      });
    }
    return devices;
  }

  async open(dev: DeviceInfo): Promise<DirSession> {
    const name = dev.label ?? dev.id.replace(/^fake-/, '');
    return new DirSession(dev.id, path.join(this.dir, name), async () => {});
  }
}
