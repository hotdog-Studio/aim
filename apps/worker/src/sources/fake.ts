import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { DeviceInfo, Source, SourceCapabilities } from '@aim/core/plugins';
import { promised } from '@aim/core/util';
import { DirSession } from './dir-session.ts';
import { walkDir } from './walk.ts';

/** Like a card reader that mounts nothing: DCIM-gated, "Safe to remove" once done. */
export const FAKE_CAPABILITIES: SourceCapabilities = { mounts: false, camera: false, cameraFolders: true, removable: true };

/** Subfolders of `dir` act as cards, for development and tests. */
export class FakeSource implements Source {
  readonly kind = 'fake';
  readonly instance: string;
  readonly capabilities = FAKE_CAPABILITIES;
  private readonly dir: string;

  constructor(dir: string, instance = 'fake') {
    this.dir = dir;
    this.instance = instance;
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
        sourceInstance: this.instance,
        label: entry.name,
        model: 'Fake card',
        fstype: 'fake',
        size,
      });
    }
    return devices;
  }

  open(dev: DeviceInfo): Promise<DirSession> {
    return promised(() => {
      const name = dev.label ?? dev.id.replace(/^fake-/, '');
      return new DirSession(dev.id, path.join(this.dir, name), async () => {});
    });
  }
}
