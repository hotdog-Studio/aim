// The web mirrors the bridge's types (apps/web/src/lib/desktop.ts), because it cannot import the shell's package. This test pins the two
// declarations together: it compiles a small file that imports `AimDesktop` and its parts from both sides and asks the compiler whether each
// pair is the same type. A change to one side only makes the compiler report it, and this test fails with that report. A second compile, of a
// deliberately different mirror, proves that the check can fail (a pass that could not fail would mean nothing).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { FILE_KIND_EXTENSIONS, NOTICE_LIMITS, fileKindOf } from '../../web/src/lib/desktop.ts';
import { appPath } from '../../web/src/lib/desktop-feed.ts';
import { READ_PARAM as WEB_READ_PARAM, clickedEntry, withoutClickedEntry } from '../../web/src/lib/desktop-read.ts';
import { AUTO_UPDATE_LABEL, CHECK_FOR_UPDATES, DESKTOP_APP_ANCHOR, NEEDS_START_AT_SIGN_IN, OPEN_LOG_FOLDER, OPEN_ON_CARD, OTHER_DEVICES_HEADING, PANE_SWITCHES, SHOW_WINDOW_AT_SIGN_IN, START_AT_SIGN_IN, canCheck, menuEntrySwitch, switchEnabled, updateActionText } from '../../web/src/lib/desktop-pane.ts';
import { LOGIN_OFF } from '../../web/src/lib/other-devices.ts';
import { PAGE_SETTINGS } from './bridge.ts';
import { OTHER_DEVICES_PATH } from './shell.ts';
import { MAX_BODY_CHARS, MAX_HREF_CHARS, MAX_TITLE_CHARS, isAppPath } from './page-calls.ts';
import { READ_PARAM, openingPath } from './page-notices.ts';
import { FILE_KINDS } from './pickers.ts';
import { canCheckForUpdates } from './tray.ts';
import type { UpdateState } from './updates.ts';
import { PROBLEM_LOGIN_OFF, TRAY_CHECK_FOR_UPDATES, TRAY_LOG_FOLDER, TRAY_OPEN_ON_CARD, TRAY_OTHER_DEVICES, TRAY_SHOW_WINDOW_AT_SIGN_IN, TRAY_START_AT_SIGN_IN, updateItemText } from './texts.ts';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const WEB_DESKTOP = path.resolve(SRC, '../../web/src/lib/desktop.ts');

/** The types that must be the same on both sides: each is declared in one module of the shell, and under the same name in the web's file. */
const PAIRS = [
  ['AimDesktop', 'bridge'],
  ['AimDesktopInfo', 'bridge'],
  ['PageSettingsPatch', 'bridge'],
  ['PickFolderOptions', 'bridge'],
  ['PickFileOptions', 'bridge'],
  ['PageNotice', 'page-calls'],
  ['DesktopSettings', 'settings'],
  ['PageSettings', 'bridge'],
  ['OtherDevicesState', 'network'],
  ['DesktopPlatform', 'paths'],
  ['MenuEntryKind', 'bridge'],
  ['FileKind', 'pickers'],
  ['UpdateState', 'updates'],
  ['InstallKind', 'install-kind'],
] as const;

/** A source that fails to compile when a pair differs: `const x: Same<A, B> = true` is an error when `Same` is false. `Same` is identity (the compiler's own test for two types being one), not mutual assignability, which lets an optional member on one side only, or a readonly flip, through. */
function checkSource(web: string): string {
  const lines = ['type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;'];
  PAIRS.forEach(([name, shellModule], index) => {
    const shellFile = `${SRC}/${shellModule}.ts`;
    lines.push(`import type { ${name} as Shell${index} } from ${JSON.stringify(shellFile)};`);
    lines.push(`import type { ${name} as Web${index} } from ${JSON.stringify(web)};`);
    lines.push(`export const same${index}: Same<Shell${index}, Web${index}> = true;`);
  });
  return lines.join('\n');
}

/**
 * The files read from disk, parsed once for every compile of this file: the compiler options are the same throughout, so a file's parsed tree does not depend on the compile. Keyed by
 * name and language version. The made-up files (the check file and the copy of the web's declarations) are never kept: each compile gets its own.
 */
const parsed = new Map<string, ts.SourceFile>();

/** The compiler's complaints about `source`, which sits beside the shell's files so its relative imports resolve. */
function diagnosticsOf(source: string, overrides: Record<string, string> = {}): string[] {
  const virtual = path.join(SRC, '__web-mirror-check__.ts');
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    types: ['node'],
    lib: ['lib.es2023.d.ts'],
  };
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  const files: Record<string, string> = { [virtual]: source, ...overrides };
  host.getSourceFile = (fileName, languageVersion, ...rest) => {
    const text = files[path.normalize(fileName)];
    if (text !== undefined) return ts.createSourceFile(fileName, text, languageVersion, true);
    const key = `${path.normalize(fileName)}|${JSON.stringify(languageVersion)}`;
    let file = parsed.get(key);
    if (file === undefined) {
      file = original(fileName, languageVersion, ...rest);
      if (file !== undefined) parsed.set(key, file);
    }
    return file;
  };
  const exists = host.fileExists.bind(host);
  host.fileExists = (fileName) => path.normalize(fileName) in files || exists(fileName);
  const read = host.readFile.bind(host);
  host.readFile = (fileName) => files[path.normalize(fileName)] ?? read(fileName);
  const program = ts.createProgram([virtual], options, host);
  const checked = program.getSourceFile(virtual);
  if (checked === undefined) throw new Error('the check file was not compiled');
  return ts.getPreEmitDiagnostics(program, checked).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

describe('the web\'s mirror of the bridge', () => {
  it('declares the same types as the shell, for every part of the bridge', () => {
    expect(diagnosticsOf(checkSource(WEB_DESKTOP))).toEqual([]);
  }, 60_000);

  it('can fail: a mirror that drops a call, adds a field or widens a kind is reported', () => {
    const real = ts.sys.readFile(WEB_DESKTOP) ?? '';
    const copy = path.join(path.dirname(WEB_DESKTOP), '__mirror-copy__.ts');
    const variants: Record<string, string> = {
      'a dropped call': real.replace("  pickFile: (options: PickFileOptions) => Promise<string | null>;\n", ''),
      'a dropped notification call': real.replace('  notify: (notice: PageNotice) => void;\n', ''),
      'a notification call that takes a count': real.replace('setUnread: (count: number) => void;', 'setUnread: (count: string) => void;'),
      'a notice with a part more': real.replace('  href: string;\n}', '  href: string;\n  silent: boolean;\n}'),
      'an added field': real.replace('  workerPort: number;\n', '  workerPort: number;\n  extra: boolean;\n'),
      'a widened kind': real.replace("export type FileKind = 'lut';", "export type FileKind = 'lut' | 'photo';"),
      // The drift mutual assignability cannot see: an optional member on one side only, and a readonly flip.
      'an optional member added to the folder options': real.replace('export interface PickFolderOptions {\n  defaultPath?: string;', 'export interface PickFolderOptions {\n  defaultPath?: string;\n  title?: string;'),
      'an optional member added to the file options': real.replace('  kind: FileKind;\n  defaultPath?: string;', '  kind: FileKind;\n  defaultPath?: string;\n  filters?: string[];'),
      'an optional member added to the settings': real.replace('  keepAwake: boolean;\n}', '  keepAwake: boolean;\n  extra?: boolean;\n}'),
      'a settings document without the menu switch': real.replace('  menuEntry: boolean;\n  menuEntryWritten: boolean;\n', '  menuEntryWritten: boolean;\n'),
      'a settings document without the update switch': real.replace('  menuEntryWritten: boolean;\n  autoUpdate: boolean;\n', '  menuEntryWritten: boolean;\n'),
      'a menu switch that may be text': real.replace('  menuEntry: boolean;\n', '  menuEntry: boolean | string;\n'),
      'an info without the sandbox answer': real.replace('  sandboxOff: boolean;\n', ''),
      'a sandbox answer that may be text': real.replace('  sandboxOff: boolean;\n', '  sandboxOff: boolean | string;\n'),
      'an info without the menu entry kind': real.replace('  menuEntry: MenuEntryKind;\n', ''),
      'a menu entry kind with a fourth kind': real.replace("export type MenuEntryKind = 'own' | 'elsewhere' | 'unavailable';", "export type MenuEntryKind = 'own' | 'elsewhere' | 'unavailable' | 'unknown';"),
      'a menu entry kind that lost one': real.replace("export type MenuEntryKind = 'own' | 'elsewhere' | 'unavailable';", "export type MenuEntryKind = 'own' | 'unavailable';"),
      'a page that may set the written mark itself': real.replace("'openOnCard' | 'trayHintShown' | 'menuEntry'", "'openOnCard' | 'trayHintShown' | 'menuEntry' | 'menuEntryWritten'"),
      'a dropped call of the switch': real.replace('  setOtherDevices: (on: boolean) => Promise<OtherDevicesState>;\n', ''),
      'a dropped subscription to the settings': real.replace('  onSettingsChanged: (listener: (settings: PageSettings) => void) => () => void;\n', ''),
      'a subscription whose listener gets text': real.replace('(listener: (settings: PageSettings) => void) => () => void;', '(listener: (settings: string) => void) => () => void;'),
      'a document without its sequence number': real.replace('export interface PageSettings extends DesktopSettings {\n  revision: number;\n}', 'export interface PageSettings extends DesktopSettings {}'),
      'a sequence number that may be text': real.replace('  revision: number;\n}', '  revision: number | string;\n}'),
      'a settings call that answers without the number': real.replace('getSettings: () => Promise<PageSettings>;', 'getSettings: () => Promise<DesktopSettings>;'),
      'an info without the install kind': real.replace('  installKind: InstallKind;\n}', '}'),
      'an install kind with a fifth kind': real.replace("'installer' | 'zip' | 'appimage' | 'unpacked';", "'installer' | 'zip' | 'appimage' | 'unpacked' | 'deb';"),
      'an install kind that lost one': real.replace("'installer' | 'zip' | 'appimage' | 'unpacked';", "'installer' | 'zip' | 'appimage';"),
      'a state with no download percent': real.replace('  | { kind: \'downloading\'; version: string; percent: number }', "  | { kind: 'downloading'; version: string }"),
      'a state that lost the preparing kind': real.replace("  | { kind: 'preparing'; version: string }\n", ''),
      'a preparing state without its version': real.replace("{ kind: 'preparing'; version: string }", "{ kind: 'preparing' }"),
      'a state that may not install': real.replace('canInstall: boolean }', 'canInstall?: boolean }'),
      'a state with a kind more': real.replace("  | { kind: 'checking' }\n", "  | { kind: 'checking' }\n  | { kind: 'paused' }\n"),
      'a failed state without its cause': real.replace("| { kind: 'failed'; what: FailedWhat; message: string };", "| { kind: 'failed'; message: string };"),
      'a failed state whose cause may be text': real.replace("what: FailedWhat;", "what: string;"),
      'a failed cause with a fourth kind': real.replace("export type FailedWhat = 'check' | 'download' | 'update';", "export type FailedWhat = 'check' | 'download' | 'update' | 'restart';"),
      'a failed state without its message': real.replace("| { kind: 'failed'; what: FailedWhat; message: string };", "| { kind: 'failed'; what: FailedWhat };"),
      'a check time that may be text': real.replace('lastCheck?: number', 'lastCheck?: number | string'),
      'a dropped call for the state of the updater': real.replace('  getUpdateState: () => Promise<UpdateState>;\n', ''),
      'a call that checks and takes an argument': real.replace('checkForUpdates: () => Promise<void>;', 'checkForUpdates: (force: boolean) => Promise<void>;'),
      'a dropped call for the update action': real.replace('  updateAction: () => Promise<void>;\n', ''),
      'a subscription to the updater whose listener gets text': real.replace('onUpdateState: (listener: (state: UpdateState) => void) => () => void;', 'onUpdateState: (listener: (state: string) => void) => () => void;'),
      'a page that may not set the update switch': real.replace("'menuEntry' | 'autoUpdate' | 'keepAwake';", "'menuEntry' | 'keepAwake';"),
      'a page that may not set the keep-awake switch': real.replace(" | 'keepAwake';", ';'),
      'a settings document without the keep-awake switch': real.replace('  autoUpdate: boolean;\n  keepAwake: boolean;\n', '  autoUpdate: boolean;\n'),
      'a dropped log folder call': real.replace('  openLogFolder: () => Promise<void>;\n', ''),
      'a log folder call that takes a path': real.replace('openLogFolder: () => Promise<void>;', 'openLogFolder: (folder: string) => Promise<void>;'),
      'a state with a member more': real.replace('  warnings: string[];\n  problem: string | null;', '  warnings: string[];\n  problem: string | null;\n  extra: boolean;'),
      'a state whose port may be text': real.replace('  port: number | null;\n  addresses', '  port: number | string | null;\n  addresses'),
      'an address with a part more': real.replace('addresses: { url: string; interface: string }[];', 'addresses: { url: string; interface: string; family: number }[];'),
      'the retired network switch still in the settings': real.replace('  otherDevices: boolean;\n  trayHintShown: boolean;\n', '  otherDevices: boolean;\n  network: boolean;\n  trayHintShown: boolean;\n'),
      'a page that may set the switch itself': real.replace("'openOnCard' | 'trayHintShown'", "'openOnCard' | 'otherDevices' | 'trayHintShown'"),
      'a readonly flip': real.replace('export interface AimDesktopInfo {\n  version: string;', 'export interface AimDesktopInfo {\n  readonly version: string;'),
      'a call that may answer undefined': real.replace('pickFolder: (options: PickFolderOptions) => Promise<string | null>', 'pickFolder: (options: PickFolderOptions) => Promise<string | null | undefined>'),
    };
    // Control: an unchanged copy compiles clean, so a variant's complaint is about its change and not about the copy.
    expect(diagnosticsOf(checkSource(copy), { [copy]: real })).toEqual([]);
    for (const [name, changed] of Object.entries(variants)) {
      expect(changed, `${name} was not applied`).not.toBe(real);
      // The complaint must be the pair's own (`Same` came out false), not some other error in the changed copy that would also pass for any change.
      const diagnostics = diagnosticsOf(checkSource(copy), { [copy]: changed });
      expect(diagnostics.some((text) => text.includes("not assignable to type 'false'")), `${name}: ${diagnostics.join(' | ')}`).toBe(true);
    }
  }, 120_000);

  it('names the clicked entry by the same query word, and the page reads what the shell writes (and takes it out again)', () => {
    expect(WEB_READ_PARAM).toBe(READ_PARAM);
    for (const href of ['/jobs/3', '/notifications?show=all&page=2', '/settings?x=1#other-devices', '/']) {
      const opened = new URL(openingPath(href, 41), 'http://aim.invalid');
      expect(clickedEntry(opened.search)).toBe(41);
      expect(withoutClickedEntry(opened)).toBe(href);
    }
  });

  it('limits a notice to the same sizes in the web\'s table as in the shell\'s checks', () => {
    expect(NOTICE_LIMITS).toEqual({ title: MAX_TITLE_CHARS, body: MAX_BODY_CHARS, href: MAX_HREF_CHARS });
  });

  // One table, run against the page's `appPath` (which falls back to the notifications page) and the shell's `isAppPath`: the two must agree on every path.
  const PATHS: Array<[string, string, boolean]> = [
    ['the root', '/', true],
    ['a job', '/jobs/12', true],
    ['a fragment and a query', '/settings?x=1#other-devices', true],
    ['a space and an accent', '/jobs/José Müller', true],
    ['an encoded double slash (a path, not a host)', '/%2F%2Fhost', true],
    ['a dot-dot path with a double slash inside', '/..//host', true],
    ['exactly 500 characters', `/${'a'.repeat(499)}`, true],
    ['501 characters', `/${'a'.repeat(500)}`, false],
    ['the empty string', '', false],
    ['no leading slash', 'jobs/12', false],
    ['another host without a scheme', '//host/x', false],
    ['a backslash after the slash', String.raw`/\host`, false],
    ['two backslashes after the slash', String.raw`/\\host`, false],
    ['a backslash inside', String.raw`/jobs\12`, false],
    ['an address', 'https://host/', false],
    ['a script', 'javascript:alert(1)', false],
    ['a line feed', '/a\nb', false],
    ['a tab', '/a\tb', false],
    ['a NUL', '/a\u0000', false],
    ['DEL', '/a\u007f', false],
    ['a control character of the second block', '/a\u0085', false],
  ];

  it.each(PATHS)('the page and the shell agree on a path of the app: %s', (_name, href, valid) => {
    expect(isAppPath(href), 'the shell').toBe(valid);
    expect(appPath(href) === href, 'the page').toBe(valid);
    // What the page does with one that is not: the notifications page, which both accept.
    if (!valid) expect(isAppPath(appPath(href))).toBe(true);
  });

  it('says the same sentence for "the login is off" on the page as the shell does', () => {
    expect(LOGIN_OFF).toBe(PROBLEM_LOGIN_OFF);
  });

  it('filters each kind to the same extension in the web\'s table as in the shell\'s list', () => {
    expect(Object.keys(FILE_KIND_EXTENSIONS).sort()).toEqual(Object.keys(FILE_KINDS).sort());
    for (const [kind, { extensions }] of Object.entries(FILE_KINDS)) {
      expect(extensions).toHaveLength(1);
      expect(FILE_KIND_EXTENSIONS[kind as keyof typeof FILE_KINDS]).toBe(`.${extensions[0]}`);
      expect(fileKindOf(`.${extensions[0]}`)).toBe(kind);
    }
  });
});

/** One state of each kind, with a version the words carry: what the tray and the pane are compared on. */
const STATES: UpdateState[] = [
  { kind: 'off' },
  { kind: 'idle' },
  { kind: 'idle', lastCheck: 1_766_000_000_000 },
  { kind: 'checking' },
  { kind: 'available', version: '1.20.4', canInstall: true },
  { kind: 'available', version: '1.20.4', canInstall: false },
  { kind: 'downloading', version: '1.20.4', percent: 40 },
  { kind: 'preparing', version: '1.20.4' },
  { kind: 'ready', version: '1.20.4' },
  { kind: 'failed', what: 'check', message: 'no network' },
];

describe('the pane "Updates" and the tray menu', () => {
  it('say "Check for updates" in the same words', () => {
    expect(CHECK_FOR_UPDATES).toBe(TRAY_CHECK_FOR_UPDATES);
  });

  it('say the update item in the same words for each state: restart, update, get, and nothing otherwise', () => {
    for (const state of STATES) expect(updateActionText(state), JSON.stringify(state)).toBe(updateItemText(state));
    expect(updateActionText({ kind: 'ready', version: '1.20.4' })).toBe('Restart to update to AIM 1.20.4');
    expect(updateActionText({ kind: 'available', version: '1.20.4', canInstall: true })).toBe('Update to AIM 1.20.4');
    expect(updateActionText({ kind: 'available', version: '1.20.4', canInstall: false })).toBe('Get AIM 1.20.4');
  });

  it('enable "Check for updates" for the same states: idle, available and failed', () => {
    for (const state of STATES) expect(canCheck(state), JSON.stringify(state)).toBe(canCheckForUpdates(state));
    expect(STATES.filter((state) => canCheck(state)).map((state) => state.kind)).toEqual(['idle', 'idle', 'available', 'available', 'failed']);
  });

  it('store the switch for automatic updates under a key the page may change, and keep it out of the three switches of the tray', () => {
    expect(PAGE_SETTINGS as readonly string[]).toContain('autoUpdate');
    expect(PANE_SWITCHES.map((item) => item.key as string)).not.toContain('autoUpdate');
    expect(AUTO_UPDATE_LABEL).toBe('Install updates automatically');
  });
});

describe('the pane "Desktop app" and the tray menu', () => {
  it("says the tray's words, character for character, in the tray's order", () => {
    expect(START_AT_SIGN_IN).toBe(TRAY_START_AT_SIGN_IN);
    expect(SHOW_WINDOW_AT_SIGN_IN).toBe(TRAY_SHOW_WINDOW_AT_SIGN_IN);
    expect(OPEN_ON_CARD).toBe(TRAY_OPEN_ON_CARD);
    expect(OPEN_LOG_FOLDER).toBe(TRAY_LOG_FOLDER);
    // The fourth switch, which keeps the computer awake, is the shell's setting and not a tray item.
    expect(PANE_SWITCHES.filter((item) => item.key !== 'keepAwake').map((item) => item.label)).toEqual([TRAY_START_AT_SIGN_IN, TRAY_SHOW_WINDOW_AT_SIGN_IN, TRAY_OPEN_ON_CARD]);
  });

  it("names the section the tray's \"Other devices…\" opens by the same words, without the ellipsis the menu item carries", () => {
    expect(`${OTHER_DEVICES_HEADING}…`).toBe(TRAY_OTHER_DEVICES);
  });

  it('stores each switch under a key the page may change, and the tray opens the pane by its anchor', () => {
    for (const { key } of PANE_SWITCHES) expect(PAGE_SETTINGS as readonly string[]).toContain(key);
    expect(OTHER_DEVICES_PATH).toBe(`/settings#${DESKTOP_APP_ANCHOR}`);
    expect(isAppPath(OTHER_DEVICES_PATH)).toBe(true);
  });

  it('shows the menu switch on Linux only, and names its page setting, which the page may change', () => {
    expect(menuEntrySwitch('linux', 'own')).toMatchObject({ shown: true, enabled: true });
    expect(menuEntrySwitch('win32', 'own').shown).toBe(false);
    expect(PAGE_SETTINGS as readonly string[]).toContain('menuEntry');
    expect(PAGE_SETTINGS as readonly string[]).not.toContain('menuEntryWritten');
  });

  it('greys "Show the window at sign-in" while "Start when I sign in" is off, as the tray does, and no other switch', () => {
    expect(switchEnabled('showWindowAtSignIn', { startAtSignIn: false })).toBe(false);
    expect(switchEnabled('showWindowAtSignIn', { startAtSignIn: true })).toBe(true);
    expect(switchEnabled('startAtSignIn', { startAtSignIn: false })).toBe(true);
    expect(switchEnabled('openOnCard', { startAtSignIn: false })).toBe(true);
    expect(NEEDS_START_AT_SIGN_IN).toContain(TRAY_START_AT_SIGN_IN);
  });
});
