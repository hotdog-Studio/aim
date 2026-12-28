// The page's view of the desktop app's bridge, `window.aimDesktop`. In the app's own window the shell's preload puts it
// there; in a browser, and while the server renders the page, there is none and `aimDesktop()` says so.
//
// The declarations below mirror the shell's (`apps/desktop/src/bridge.ts`, `settings.ts`, `pickers.ts`, `page-calls.ts`, `network.ts`): the web cannot import the
// shell's package. `apps/desktop/src/web-mirror.test.ts` compiles both and fails when they differ, so a change to one side without the
// other is caught by the desktop tests. Only what the shell offers today is declared; each wave adds its calls on both sides.

/** The operating system the app runs on: Windows or Linux. */
export type DesktopPlatform = 'win32' | 'linux';

/** The shell's settings, `desktop.json` in its data folder. */
export interface DesktopSettings {
  webPort: number;
  workerPort: number;
  startAtSignIn: boolean;
  showWindowAtSignIn: boolean;
  openOnCard: boolean;
  otherDevices: boolean;
  trayHintShown: boolean;
  menuEntry: boolean;
  menuEntryWritten: boolean;
  autoUpdate: boolean;
  keepAwake: boolean;
}

/** The settings the page may change: the shell's switches. The ports are the shell's to choose, and so is `otherDevices` (it is turned with `setOtherDevices`, after a question the shell asks); `menuEntryWritten` is the shell's own mark. */
export type PageSetting = 'startAtSignIn' | 'showWindowAtSignIn' | 'openOnCard' | 'trayHintShown' | 'menuEntry' | 'autoUpdate' | 'keepAwake';

/**
 * The settings document as the page gets it: every call that answers with it and the push of a change carry `revision`, a number that grows with each change of the document in the
 * shell's run (it is not stored in `desktop.json`). The page adopts a document only when its `revision` is newer than the one it holds, so an answer that is older than a push it has already
 * seen is dropped, whatever order Electron delivers them in.
 */
export interface PageSettings extends DesktopSettings {
  revision: number;
}

/** What `setSettings` takes. */
export type PageSettingsPatch = Partial<Pick<DesktopSettings, PageSetting>>;

/** The kinds of file the shell's dialog can be asked for. The page names a kind, never an extension list of its own. */
export type FileKind = 'lut';

/** What `pickFolder` takes: a folder for the dialog to start in, which need not exist. */
export interface PickFolderOptions {
  defaultPath?: string;
}

/** What `pickFile` takes: the kind of file, and a folder to start in. */
export interface PickFileOptions {
  kind: FileKind;
  defaultPath?: string;
}

/** What the page passes for a notification AIM recorded: its id, its words and the page it leads to (a path of the app itself, `isAppPath`). */
export interface PageNotice {
  id: number;
  title: string;
  body: string;
  href: string;
}

/** The most characters of a notice's parts that the shell takes (`MAX_TITLE_CHARS`, `MAX_BODY_CHARS`, `MAX_HREF_CHARS` in the shell's `page-calls.ts`; `web-mirror.test.ts` compares them). */
export const NOTICE_LIMITS = { title: 200, body: 1000, href: 500 } as const;

/**
 * The switch "Let other devices open AIM" as the shell tells it (`OtherDevicesState` in the shell's `network.ts`, which `web-mirror.test.ts` compares).
 * `on` is what the shell remembers; `addresses` are what a person types, each with its interface's name; `nameUrl` is the computer's name, when it reaches
 * every address; `warnings` and `problem` are fixed sentences of the shell, shown as text.
 */
export interface OtherDevicesState {
  on: boolean;
  port: number | null;
  addresses: { url: string; interface: string }[];
  nameUrl: string | null;
  warnings: string[];
  problem: string | null;
}

/** Who has AIM's entry in the applications menu: AIM itself, another program (an entry of its own names this AppImage), or nobody can (AIM does not run from an AppImage, or the system is Windows). */
export type MenuEntryKind = 'own' | 'elsewhere' | 'unavailable';

/**
 * How this copy of AIM was installed (`InstallKind` in the shell's `install-kind.ts`, which `web-mirror.test.ts` compares): the per-user Windows installer, the Windows zip run from where it
 * was unpacked, the Linux AppImage, or anything else (a clone's `electron .`), which has nothing to update.
 */
export type InstallKind = 'installer' | 'zip' | 'appimage' | 'unpacked';

/** What failed: the look for a release, the download of the new version, or the update itself (`FailedWhat` in the shell's `updates.ts`, which `web-mirror.test.ts` compares). */
export type FailedWhat = 'check' | 'download' | 'update';

/** Where the updater is (`UpdateState` in the shell's `updates.ts`, which `web-mirror.test.ts` compares). `lastCheck` is a time in milliseconds since 1970. */
export type UpdateState =
  | { kind: 'off' }
  | { kind: 'idle'; lastCheck?: number }
  | { kind: 'checking' }
  | { kind: 'available'; version: string; canInstall: boolean }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'preparing'; version: string }
  | { kind: 'ready'; version: string }
  | { kind: 'failed'; what: FailedWhat; message: string };

/** What the page is told at once, without a call. */
export interface AimDesktopInfo {
  version: string;
  platform: DesktopPlatform;
  /** The sentence that says the default import folder was kept out of OneDrive, or `null` when it was not. */
  importFolderNote: string | null;
  /** Chromium's sandbox is off in this run (Linux: the system does not let AIM use it). Always `false` on Windows. */
  sandboxOff: boolean;
  /** Who has AIM's entry in the applications menu. Always `'unavailable'` on Windows. */
  menuEntry: MenuEntryKind;
  /** How this copy was installed: a zip has no switch for automatic updates, and the AppImage is the one that can say its folder is read-only. */
  installKind: InstallKind;
}

/**
 * `window.aimDesktop`: the information, the settings calls, the system's folder and file dialogs, the four calls that tell the shell what
 * is going on, and the two calls of the switch for other devices. A picker answers with the path the user chose, or `null` on a cancel. The four calls answer nothing and never throw.
 */
export interface AimDesktop extends AimDesktopInfo {
  getSettings: () => Promise<PageSettings>;
  setSettings: (patch: PageSettingsPatch) => Promise<PageSettings>;
  pickFolder: (options: PickFolderOptions) => Promise<string | null>;
  pickFile: (options: PickFileOptions) => Promise<string | null>;
  /** A notification AIM recorded, new now: the shell shows it when the user cannot see the page. */
  notify: (notice: PageNotice) => void;
  /** How many notifications are unread: the tray's icon shows the unread picture while it is above zero. */
  setUnread: (count: number) => void;
  /** A device was plugged in (a card, a camera, a phone): the window opens when the switch says so. */
  deviceAttached: () => void;
  /** What AIM is doing: the tray menu's second line. The empty text means no job is running. */
  setActivity: (text: string) => void;
  /** The switch "Let other devices open AIM" as it is now. */
  getOtherDevices: () => Promise<OtherDevicesState>;
  /** Turns the switch. Turning it on asks the user in a message box of the shell, and answers when the door has reported or after 10 seconds. A refusal rejects with the shell's sentence. */
  setOtherDevices: (on: boolean) => Promise<OtherDevicesState>;
  /**
   * The settings document the shell pushes whenever it changes, whoever changed it (the tray, this page, the real start entry): `listener` gets the document. The answer is
   * the function that stops the listening. Nothing is sent to a page that has not asked, and the shell sends only to the app's own window.
   */
  onSettingsChanged: (listener: (settings: PageSettings) => void) => () => void;
  /** Opens the shell's own log folder in the file manager (the tray's "Open the log folder"); the page passes no path. A refusal rejects with a sentence. */
  openLogFolder: () => Promise<void>;
  /** Where the updater is now. */
  getUpdateState: () => Promise<UpdateState>;
  /** Starts one check for an update and answers at once, without waiting for it: the state follows over `onUpdateState`. A refusal rejects with a sentence. */
  checkForUpdates: () => Promise<void>;
  /** Does the one thing the person can do about an update now (download it, restart to install it, or open the release page) and answers at once: the state follows over `onUpdateState`. A refusal rejects with a sentence. */
  updateAction: () => Promise<void>;
  /** The state the shell pushes at every change of the updater (a download's percent too). The answer is the function that stops the listening. */
  onUpdateState: (listener: (state: UpdateState) => void) => () => void;
}

/** The extension, with its dot, that the shell's dialog filters each kind to. `web-mirror.test.ts` compares it with the shell's list. */
export const FILE_KIND_EXTENSIONS: Readonly<Record<FileKind, string>> = { lut: '.cube' };

/** The shell's kind for a field's declared extension (`.cube`, `cube` or `.CUBE`), or `undefined` when the shell has no dialog for it. */
export function fileKindOf(extension: unknown): FileKind | undefined {
  if (typeof extension !== 'string') return undefined;
  const wanted = (extension.startsWith('.') ? extension : `.${extension}`).toLowerCase();
  return (Object.keys(FILE_KIND_EXTENSIONS) as FileKind[]).find((kind) => FILE_KIND_EXTENSIONS[kind] === wanted);
}

const isCallable = (value: unknown): boolean => typeof value === 'function';

/**
 * Whether `value` is the bridge the shell's preload exposes: its strings and its calls. Anything else on `window.aimDesktop` (an element
 * that has the id `aimDesktop` is one, as the browser names an element on `window`) is not the app.
 */
function isAimDesktop(value: unknown): value is AimDesktop {
  if (typeof value !== 'object' || value === null) return false;
  const bridge = value as Record<string, unknown>;
  const note = bridge['importFolderNote'];
  const kind = bridge['menuEntry'];
  const installKind = bridge['installKind'];
  return (
    typeof bridge['version'] === 'string' &&
    (bridge['platform'] === 'win32' || bridge['platform'] === 'linux') &&
    (note === null || typeof note === 'string') &&
    typeof bridge['sandboxOff'] === 'boolean' &&
    (kind === 'own' || kind === 'elsewhere' || kind === 'unavailable') &&
    (installKind === 'installer' || installKind === 'zip' || installKind === 'appimage' || installKind === 'unpacked') &&
    ['getSettings', 'setSettings', 'pickFolder', 'pickFile', 'notify', 'setUnread', 'deviceAttached', 'setActivity', 'getOtherDevices', 'setOtherDevices', 'onSettingsChanged', 'openLogFolder', 'getUpdateState', 'checkForUpdates', 'updateAction', 'onUpdateState'].every((name) => isCallable(bridge[name]))
  );
}

/**
 * The app's bridge, or `undefined`: in a browser, on the server (there is no window there) and on a page the shell gave none (design
 * 6.2). The only place the web reads `window.aimDesktop`; a component reads it through `useDesktop`.
 */
export function aimDesktop(): AimDesktop | undefined {
  const found = (globalThis as { aimDesktop?: unknown }).aimDesktop;
  return isAimDesktop(found) ? found : undefined;
}
