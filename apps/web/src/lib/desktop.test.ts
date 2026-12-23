import { afterEach, describe, expect, it, vi } from 'vitest';
import { FILE_KIND_EXTENSIONS, aimDesktop, fileKindOf } from './desktop.ts';
import type { AimDesktop } from './desktop.ts';

const holder = globalThis as { aimDesktop?: unknown };

function bridge(extra: Partial<Record<keyof AimDesktop, unknown>> = {}): unknown {
  return {
    version: '1.19.0',
    platform: 'win32',
    importFolderNote: null,
    sandboxOff: false,
    menuEntry: 'unavailable',
    installKind: 'installer',
    getSettings: vi.fn(),
    setSettings: vi.fn(),
    pickFolder: vi.fn(),
    pickFile: vi.fn(),
    notify: vi.fn(),
    setUnread: vi.fn(),
    deviceAttached: vi.fn(),
    setActivity: vi.fn(),
    getOtherDevices: vi.fn(),
    setOtherDevices: vi.fn(),
    onSettingsChanged: vi.fn(),
    openLogFolder: vi.fn(),
    getUpdateState: vi.fn(),
    checkForUpdates: vi.fn(),
    updateAction: vi.fn(),
    onUpdateState: vi.fn(),
    ...extra,
  };
}

describe('aimDesktop', () => {
  afterEach(() => {
    delete holder.aimDesktop;
  });

  it('is undefined where there is no bridge: a browser, and the server, which has no window at all', () => {
    expect(aimDesktop()).toBeUndefined();
  });

  it('is the bridge the shell exposed', () => {
    const found = bridge({ importFolderNote: 'Kept out of OneDrive' });
    holder.aimDesktop = found;
    expect(aimDesktop()).toBe(found);
  });

  it('is the bridge of the Linux app too', () => {
    const found = bridge({ platform: 'linux' });
    holder.aimDesktop = found;
    expect(aimDesktop()).toBe(found);
  });

  it.each(['own', 'elsewhere', 'unavailable'])('is the bridge of a Linux app whose menu entry is %s and whose sandbox is off', (menuEntry) => {
    const found = bridge({ platform: 'linux', menuEntry, sandboxOff: true });
    holder.aimDesktop = found;
    expect(aimDesktop()).toBe(found);
  });

  it.each(['installer', 'zip', 'appimage', 'unpacked'])('is the bridge of an app installed as %s', (installKind) => {
    const found = bridge({ installKind });
    holder.aimDesktop = found;
    expect(aimDesktop()).toBe(found);
  });

  it('is the same object every time, so a component that reads it twice sees no change', () => {
    holder.aimDesktop = bridge();
    expect(aimDesktop()).toBe(aimDesktop());
  });

  it.each([
    ['null', null],
    ['text', 'aimDesktop'],
    ['an element that has the id aimDesktop (the browser names an element on window)', { nodeType: 1, id: 'aimDesktop' }],
    ['a bridge with no version', bridge({ version: undefined })],
    ['a bridge on a platform the app is not built for', bridge({ platform: 'darwin' })],
    ['a bridge on freebsd', bridge({ platform: 'freebsd' })],
    ['a bridge with an empty platform', bridge({ platform: '' })],
    ['a bridge whose platform is a number', bridge({ platform: 7 })],
    ['a bridge whose note is a number', bridge({ importFolderNote: 7 })],
    ['a bridge with no sandbox answer (a shell of an older build)', bridge({ sandboxOff: undefined })],
    ['a bridge whose sandbox answer is text', bridge({ sandboxOff: 'yes' })],
    ['a bridge with no menu entry answer (a shell of an older build)', bridge({ menuEntry: undefined })],
    ['a bridge whose menu entry is a boolean', bridge({ menuEntry: true })],
    ['a bridge whose menu entry is a kind nobody knows', bridge({ menuEntry: 'maybe' })],
    ['a bridge with no install kind (a shell of an older build)', bridge({ installKind: undefined })],
    ['a bridge whose install kind is a kind nobody knows', bridge({ installKind: 'deb' })],
    ['a bridge whose install kind is text in another case', bridge({ installKind: 'Zip' })],
    ['a bridge with no getUpdateState call (a shell of an older build)', bridge({ getUpdateState: undefined })],
    ['a bridge with no checkForUpdates call', bridge({ checkForUpdates: undefined })],
    ['a bridge whose updateAction is not a function', bridge({ updateAction: 'now' })],
    ['a bridge with no onUpdateState call', bridge({ onUpdateState: undefined })],
    ['a bridge with no folder picker', bridge({ pickFolder: undefined })],
    ['a bridge whose file picker is not a function', bridge({ pickFile: 'yes' })],
    ['a bridge with no settings call', bridge({ getSettings: undefined })],
    ['a bridge with no notify call (a shell of an older build)', bridge({ notify: undefined })],
    ['a bridge whose setUnread is not a function', bridge({ setUnread: 3 })],
    ['a bridge with no deviceAttached call', bridge({ deviceAttached: undefined })],
    ['a bridge with no setActivity call', bridge({ setActivity: undefined })],
    ['a bridge with no getOtherDevices call (a shell of an older build)', bridge({ getOtherDevices: undefined })],
    ['a bridge with no onSettingsChanged call (a shell of an older build)', bridge({ onSettingsChanged: undefined })],
    ['a bridge whose openLogFolder is not a function', bridge({ openLogFolder: true })],
    ['a bridge whose setOtherDevices is not a function', bridge({ setOtherDevices: 'on' })],
  ])('is undefined for %s', (_name, found) => {
    holder.aimDesktop = found;
    expect(aimDesktop()).toBeUndefined();
  });
});

describe('fileKindOf', () => {
  it('names the shell\'s kind for the extension a field declares, with or without its dot, in any case', () => {
    for (const extension of ['.cube', 'cube', '.CUBE', 'Cube']) expect(fileKindOf(extension), extension).toBe('lut');
  });

  it('has no kind for an extension the shell has no dialog for, or for what is not text', () => {
    for (const extension of ['.jpg', '*', '', '.', '.cube.exe', 'cu be', undefined, null, 3, ['.cube']]) expect(fileKindOf(extension), String(extension)).toBeUndefined();
  });

  it('has one kind, and its extension is in the table', () => {
    expect(FILE_KIND_EXTENSIONS).toEqual({ lut: '.cube' });
  });
});
