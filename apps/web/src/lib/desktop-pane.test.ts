import { describe, expect, it } from 'vitest';
import { APPIMAGE_CANNOT_REPLACE, KEEP_AWAKE_HINT, KEEP_AWAKE_LABEL, PANE_SWITCHES, canCheck, downloadPercent, hasAutoUpdateSwitch, switchEnabled, updateActionText, updateLine, updateNote } from './desktop-pane.ts';
import type { InstallKind, UpdateState } from './desktop.ts';

const AT = Date.UTC(2026, 11, 23, 9, 5);

describe('the line that says where the updater is', () => {
  it.each([
    [{ kind: 'idle', lastCheck: AT }, 'AIM is up to date. Last checked 2026-12-23 09:05.'],
    [{ kind: 'checking' }, 'Checking for updates…'],
    [{ kind: 'available', version: '1.20.4', canInstall: true }, 'AIM 1.20.4 is out.'],
    [{ kind: 'available', version: '1.20.4', canInstall: false }, 'AIM 1.20.4 is out.'],
    [{ kind: 'downloading', version: '1.20.4', percent: 0 }, 'Downloading AIM 1.20.4: 0%'],
    [{ kind: 'downloading', version: '1.20.4', percent: 41 }, 'Downloading AIM 1.20.4: 40%'],
    [{ kind: 'downloading', version: '1.20.4', percent: 49 }, 'Downloading AIM 1.20.4: 40%'],
    [{ kind: 'downloading', version: '1.20.4', percent: 100 }, 'Downloading AIM 1.20.4: 100%'],
    [{ kind: 'preparing', version: '1.20.4' }, 'Getting AIM 1.20.4 ready…'],
    [{ kind: 'ready', version: '1.20.4' }, 'AIM 1.20.4 is ready.'],
    [{ kind: 'failed', what: 'check', message: 'the release could not be read.' }, 'AIM could not check for updates: the release could not be read.'],
    [{ kind: 'failed', what: 'download', message: 'the new version did not download.' }, 'AIM could not download the update: the new version did not download.'],
    [{ kind: 'failed', what: 'update', message: 'the downloaded file is gone.' }, 'AIM could not update: the downloaded file is gone.'],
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

describe('the percent of a download', () => {
  it('is the exact whole percent while downloading, and nothing in any other state', () => {
    expect(downloadPercent({ kind: 'downloading', version: '1.20.4', percent: 41 })).toBe(41);
    expect(downloadPercent({ kind: 'ready', version: '1.20.4' })).toBeUndefined();
    expect(downloadPercent({ kind: 'idle' })).toBeUndefined();
  });

  it('is not in the line the screen reader hears, which changes only every ten percent', () => {
    const lines = Array.from({ length: 101 }, (_, percent) => updateLine({ kind: 'downloading', version: '1.20.4', percent }, 'UTC'));
    expect(new Set(lines).size).toBe(11);
    expect(updateLine({ kind: 'downloading', version: '1.20.4', percent: 41 }, 'UTC')).toBe(updateLine({ kind: 'downloading', version: '1.20.4', percent: 49 }, 'UTC'));
  });
});

describe('the second line under an offered update', () => {
  const OFFERED_HERE: UpdateState = { kind: 'available', version: '1.20.4', canInstall: false };

  it('is only there for an AppImage that cannot replace itself', () => {
    expect(updateNote(OFFERED_HERE, 'appimage')).toBe(APPIMAGE_CANNOT_REPLACE);
    expect(APPIMAGE_CANNOT_REPLACE).toBe('AIM cannot replace its own file here.');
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
    const kinds: UpdateState[] = [{ kind: 'off' }, { kind: 'idle' }, { kind: 'checking' }, { kind: 'downloading', version: '1', percent: 1 }, { kind: 'failed', what: 'check', message: 'x' }];
    for (const state of kinds) expect(updateActionText(state), state.kind).toBeUndefined();
    expect(updateActionText({ kind: 'ready', version: '2' })).toBe('Restart to update to AIM 2');
  });

  it('lets a check start from idle, an offered update and a failure, and from nothing else', () => {
    expect(canCheck({ kind: 'idle' })).toBe(true);
    expect(canCheck({ kind: 'failed', what: 'check', message: 'x' })).toBe(true);
    expect(canCheck({ kind: 'available', version: '1', canInstall: false })).toBe(true);
    for (const state of [{ kind: 'off' }, { kind: 'checking' }, { kind: 'downloading', version: '1', percent: 1 }, { kind: 'ready', version: '1' }] as UpdateState[]) expect(canCheck(state), state.kind).toBe(false);
  });
});

describe('the switch that keeps the computer awake during imports', () => {
  it('is the pane\'s fourth switch, under the key the shell stores, with its label and its hint', () => {
    expect(KEEP_AWAKE_LABEL).toBe('Keep the computer awake during imports');
    expect(KEEP_AWAKE_HINT).toBe('The screen may still turn off.');
    expect(PANE_SWITCHES.map((item) => item.key)).toEqual(['startAtSignIn', 'showWindowAtSignIn', 'openOnCard', 'keepAwake']);
    expect(PANE_SWITCHES[3]).toEqual({ key: 'keepAwake', label: KEEP_AWAKE_LABEL, hint: KEEP_AWAKE_HINT });
  });

  it('is never greyed: it does not depend on another switch', () => {
    expect(switchEnabled('keepAwake', { startAtSignIn: false })).toBe(true);
    expect(switchEnabled('keepAwake', { startAtSignIn: true })).toBe(true);
  });
});
