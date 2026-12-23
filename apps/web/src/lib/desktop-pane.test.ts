import { describe, expect, it } from 'vitest';
import { APPIMAGE_READ_ONLY, canCheck, hasAutoUpdateSwitch, updateActionText, updateLine, updateNote } from './desktop-pane.ts';
import type { InstallKind, UpdateState } from './desktop.ts';

const AT = Date.UTC(2026, 11, 23, 9, 5);

describe('the line that says where the updater is', () => {
  it.each([
    [{ kind: 'idle', lastCheck: AT }, 'AIM is up to date. Last checked 2026-12-23 09:05.'],
    [{ kind: 'checking' }, 'Checking for updates…'],
    [{ kind: 'available', version: '1.20.4', canInstall: true }, 'AIM 1.20.4 is out.'],
    [{ kind: 'available', version: '1.20.4', canInstall: false }, 'AIM 1.20.4 is out.'],
    [{ kind: 'downloading', version: '1.20.4', percent: 41 }, 'Downloading AIM 1.20.4: 41%'],
    [{ kind: 'ready', version: '1.20.4' }, 'AIM 1.20.4 is ready.'],
    [{ kind: 'failed', message: 'no network' }, 'AIM could not check for updates: no network'],
  ] as Array<[UpdateState, string]>)('for %j is %s', (state, line) => {
    expect(updateLine(state, 'UTC')).toBe(line);
  });

  it('shows the time of the last check in the zone it is given', () => {
    expect(updateLine({ kind: 'idle', lastCheck: AT }, 'Europe/Copenhagen')).toBe('AIM is up to date. Last checked 2026-12-23 10:05.');
  });

  it('says nothing before a check was made, with no updater, and for a time no date can hold', () => {
    expect(updateLine({ kind: 'idle' }, 'UTC')).toBeUndefined();
    expect(updateLine({ kind: 'off' }, 'UTC')).toBeUndefined();
    expect(updateLine({ kind: 'idle', lastCheck: 1e20 }, 'UTC')).toBeUndefined();
    expect(updateLine({ kind: 'idle', lastCheck: Number.NaN }, 'UTC')).toBeUndefined();
  });
});

describe('the second line under an offered update', () => {
  const OFFERED_HERE: UpdateState = { kind: 'available', version: '1.20.4', canInstall: false };

  it('is only there for an AppImage that cannot replace itself', () => {
    expect(updateNote(OFFERED_HERE, 'appimage')).toBe(APPIMAGE_READ_ONLY);
    expect(APPIMAGE_READ_ONLY).toBe('AIM cannot update itself here: the folder of the AppImage is read-only.');
    for (const kind of ['installer', 'zip', 'unpacked'] as InstallKind[]) expect(updateNote(OFFERED_HERE, kind), kind).toBeUndefined();
    expect(updateNote({ kind: 'available', version: '1.20.4', canInstall: true }, 'appimage')).toBeUndefined();
    expect(updateNote({ kind: 'ready', version: '1.20.4' }, 'appimage')).toBeUndefined();
  });
});

describe('the switch for automatic updates', () => {
  it('is for every install but the zip, which only looks for an update', () => {
    expect((['installer', 'appimage', 'unpacked'] as InstallKind[]).map(hasAutoUpdateSwitch)).toEqual([true, true, true]);
    expect(hasAutoUpdateSwitch('zip')).toBe(false);
  });
});

describe('the buttons', () => {
  it('has the action button for an offered update and a ready one only', () => {
    const kinds: UpdateState[] = [{ kind: 'off' }, { kind: 'idle' }, { kind: 'checking' }, { kind: 'downloading', version: '1', percent: 1 }, { kind: 'failed', message: 'x' }];
    for (const state of kinds) expect(updateActionText(state), state.kind).toBeUndefined();
    expect(updateActionText({ kind: 'ready', version: '2' })).toBe('Restart to update to AIM 2');
  });

  it('lets a check start from idle, an offered update and a failure, and from nothing else', () => {
    expect(canCheck({ kind: 'idle' })).toBe(true);
    expect(canCheck({ kind: 'failed', message: 'x' })).toBe(true);
    expect(canCheck({ kind: 'available', version: '1', canInstall: false })).toBe(true);
    for (const state of [{ kind: 'off' }, { kind: 'checking' }, { kind: 'downloading', version: '1', percent: 1 }, { kind: 'ready', version: '1' }] as UpdateState[]) expect(canCheck(state), state.kind).toBe(false);
  });
});
