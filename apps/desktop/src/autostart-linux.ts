// Start at sign-in on Linux: one desktop file, `<config home>/autostart/<ENTRY_NAME>.desktop`, whose `Exec` starts the AppImage with `--hidden`. It reads back
// the way Windows reads its Run value (`windowsState` in autostart.ts): no file is off, an entry that is ours and current is on and left alone, one the desktop
// switched off is off and left as it was made, and one that is ours but names another file, lacks `--hidden` or has no entry group is stale and replaced.
// The AppImage moving (the user's, or the updater's rename) makes the entry stale, and the next start re-points it. Plain logic: the file system comes in as
// `EntryFs`, so every case runs on any machine, and nothing here loads Electron.
import path from 'node:path';
import { ENTRY_NAME, HIDDEN_ARGUMENT } from './autostart.ts';
import type { AutostartControl, EntryState } from './autostart.ts';
import { configHome, desktopEntryText, execArgument, readDesktopEntry, repointedText } from './desktop-file.ts';
import type { EntryFs, EntrySyncFs } from './desktop-file.ts';

export type { EntryFs } from './desktop-file.ts';

/** The autostart entry's file: `autostart/<ENTRY_NAME>.desktop` in the config home (the Desktop Entry autostart rule of the base directories). Throws when there is no home. */
export function autostartFile(env: NodeJS.ProcessEnv, home: string): string {
  return path.posix.join(configHome(env, home), 'autostart', `${ENTRY_NAME}.desktop`);
}

/**
 * The state of the entry text for `appImage`. `Hidden=true` and `X-GNOME-Autostart-enabled=false` in the entry group are how a desktop (and its settings tool)
 * switches an entry off: `disabled`, whatever else the file says. Else the entry is `current` when its `Exec` is exactly what AIM writes for this AppImage.
 */
function stateOf(text: string | undefined, appImage: string): EntryState {
  if (text === undefined) return 'absent';
  const keys = readDesktopEntry(text);
  if (keys === undefined) return 'stale';
  if (keys.get('Hidden') === 'true' || keys.get('X-GNOME-Autostart-enabled') === 'false') return 'disabled';
  return keys.get('Exec') === `${execArgument(appImage)} ${HIDDEN_ARGUMENT}` ? 'current' : 'stale';
}

/** The control over the entry file `file` for `appImage` (the file the user has, `$APPIMAGE`, never the program inside the AppImage's mount). */
export function linuxAutostart(deps: { file: string; appImage: string; fs: EntryFs; syncFs: EntrySyncFs }): AutostartControl {
  const { file, appImage, fs, syncFs } = deps;
  const read = async (): Promise<EntryState> => stateOf(await fs.read(file), appImage);
  const apply = async (on: boolean): Promise<void> => {
    if (on) { // eslint-disable-line sonarjs/no-selector-parameter -- NOSONAR: AutostartControl's one switch, shared by the three controls and their callers
      await fs.makeFolder(path.posix.dirname(file));
      await fs.write(file, desktopEntryText({ appImage, autostart: true }));
    } else {
      await fs.remove(file);
    }
  };
  return {
    sync: async () => {
      const state = await read();
      if (state === 'stale') await apply(true);
      return state === 'current' || state === 'stale';
    },
    apply,
    read: async () => {
      const state = await read();
      return state === 'current' || state === 'stale';
    },
    repoint: (renamed) => {
      if (renamed === appImage) return;
      const text = syncFs.read(file);
      // Only the entry AIM wrote for this AppImage is followed: one the desktop switched off, one that is gone and one the person changed to start something else are left as they are.
      if (text === undefined || stateOf(text, appImage) !== 'current') return;
      // Only the lines that name the old file change: the person's own keys, comments and delay stay.
      syncFs.write(file, repointedText(text, appImage, renamed));
    },
  };
}
