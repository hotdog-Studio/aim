// The page's view of the desktop app's bridge, `window.aimDesktop` (design 6.2, 6.5). In the app's own window the shell's preload puts it
// there; in a browser, and while the server renders the page, there is none and `aimDesktop()` says so.
//
// The declarations below mirror the shell's (`apps/desktop/src/bridge.ts`, `settings.ts`, `pickers.ts`): the web cannot import the
// shell's package. `apps/desktop/src/web-mirror.test.ts` compiles both and fails when they differ, so a change to one side without the
// other is caught by the desktop tests. Only what the shell offers today is declared; each wave adds its calls on both sides.

/** The operating systems the app runs on. */
export type DesktopPlatform = 'win32' | 'linux';

/** The shell's settings, `desktop.json` in its data folder. */
export interface DesktopSettings {
  webPort: number;
  workerPort: number;
  startAtSignIn: boolean;
  openOnCard: boolean;
  network: boolean;
  trayHintShown: boolean;
}

/** The settings the page may change: the shell's switches. The ports are the shell's to choose. */
export type PageSetting = 'startAtSignIn' | 'openOnCard' | 'network' | 'trayHintShown';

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

/** What the page is told at once, without a call. */
export interface AimDesktopInfo {
  version: string;
  platform: DesktopPlatform;
  /** The sentence that says the default import folder was kept out of OneDrive (D119), or `null` when it was not. */
  importFolderNote: string | null;
}

/** `window.aimDesktop`: the information, the settings calls and the system's folder and file dialogs. A picker answers with the path the user chose, or `null` on a cancel. */
export interface AimDesktop extends AimDesktopInfo {
  getSettings: () => Promise<DesktopSettings>;
  setSettings: (patch: PageSettingsPatch) => Promise<DesktopSettings>;
  pickFolder: (options: PickFolderOptions) => Promise<string | null>;
  pickFile: (options: PickFileOptions) => Promise<string | null>;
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
  return (
    typeof bridge['version'] === 'string' &&
    (bridge['platform'] === 'win32' || bridge['platform'] === 'linux') &&
    (note === null || typeof note === 'string') &&
    ['getSettings', 'setSettings', 'pickFolder', 'pickFile'].every((name) => isCallable(bridge[name]))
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
