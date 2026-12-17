// Trust and the status lines (design 6.7): whether the window may still trust the web on its port, what the supervisor's status lines do to it, and
// the switch "Let other devices open AIM" with what it is given. Plain logic: the window, the settings store, the clock and the life cycle's calls come
// in as parameters, and nothing here loads Electron.
//
// The rule it keeps: the distrust is synchronous. From the moment a reason is known (a status line, the supervisor's exit, a stop) the window is told
// at once, with nothing awaited in between, so no page is loaded and no request carries the secret to a port that may no longer be AIM's.
import { attempt } from './attempt.ts';
import type { FinishingLine } from './finishing.ts';
import { createOtherDevices } from './network.ts';
import type { LanCommand, OtherDevices, OtherDevicesAccess } from './network.ts';
import type { SettingsStore } from './settings-store.ts';
import type { ShellState, ShellWindow } from './shell-types.ts';
import type { StatusLine } from './status-lines.ts';
import { STOPPING_HEADING, STOPPING_UNASKED_DETAIL, UNEXPECTED_EXIT_HEADING, WEB_ENDED_TEXT } from './texts.ts';

export interface WebTrustDeps {
  window: () => ShellWindow | undefined;
  state: () => ShellState;
  store: SettingsStore;
  hostName: () => string;
  /** A clock in milliseconds that cannot go backwards: the switch's refusals are measured on it. */
  monotonic: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Writes `lan on` or `lan off` to the supervisor; nothing when none lives. */
  lan: (command: LanCommand) => void;
  /** The native question for other devices, on the window and in front. */
  ask: () => Promise<boolean>;
  /** The window is shown (not hidden by a close) and no page call just brought it forward: the question is asked only then. */
  shown: () => boolean;
  /** The window is hidden by a close and has not been shown since; `reveal` shows it. */
  hidden: () => boolean;
  reveal: () => void;
  /** The state becomes `failed`, and `heading` is the failed page's heading (the tray's status line). */
  markFailed: (heading: string) => void;
  /** Shows the failed page with the log's last lines. */
  present: (heading: string, reason: string) => Promise<void>;
  /** The web ended while AIM was still starting, before any page of the app was loaded: the shell looks at who holds the port. Called after the failed page is up. */
  webEndedWhileStarting: () => void;
  refreshTray: () => void;
  /** The supervisor says it is finishing the file in flight (D154): the Stopping window and the tray follow (`stopping-side.ts`). */
  finishing: (line: FinishingLine) => void;
  log: (error: unknown) => void;
}

export interface WebTrust {
  /** The switch for other devices: the decisions are `network.ts`'s. */
  devices: OtherDevices;
  /** What the window's handlers ask of the switch: the state, and the change. */
  access: OtherDevicesAccess;
  /** The web's port and the environment the supervisor was given, once the start has chosen them: what the switch checks the login against. */
  serverIs: (port: number, env: NodeJS.ProcessEnv) => void;
  /** The window may load the app at `origin` (after the proof, once the window is secured). */
  trustOrigin: (origin: string) => void;
  /** The app's origin; none before the proof, and none again once the web is no longer trusted. */
  origin: () => string | undefined;
  /** The web is no longer trusted: the window was told, once, and there is no way back in this run. */
  distrusted: () => boolean;
  /**
   * The web is no longer trusted (design 6.7): the window attaches the secret to nothing, cancels every request to the app's origin, never loads the app again and refuses
   * every call of the bridge, and the shell forgets the door. Synchronous: nothing is awaited between the reason (a status line, the supervisor's exit, a stop) and this.
   */
  distrustWeb: () => void;
  /**
   * The supervisor says the web ended (design 6.7), or its exit code does. The window is distrusted before anything else; then, when AIM was starting or running, the
   * failed page says why at once (the log's last lines follow when they are read), a hidden window is shown, and the state is `failed`. During a stop the stopping page stays.
   * Said again, or after the failed page is up, it changes nothing.
   */
  onWebEnded: () => void;
  /** What the supervisor says on its standard output (`status-lines.ts`), already checked. */
  onStatus: (status: StatusLine) => void;
  /**
   * The window may trust a web again: a start that was made again after the web's end. Only when no origin was ever trusted in this run (the distrust protected nothing then);
   * true when it was taken back, false when it was not (an origin was trusted once, and there is no way back from that).
   */
  rearm: () => boolean;
  /** Whether `rearm` would work, asked without changing anything. */
  canRearm: () => boolean;
}

export function createWebTrust(deps: WebTrustDeps): WebTrust {
  const { store } = deps;
  /** The app's origin, once the window may load it; none again once the web is no longer trusted. */
  let appOrigin: string | undefined;
  /** The web's port and the environment the supervisor was given, once the start has chosen them: what the switch for other devices checks the login against (design 6.7). */
  let webPort: number | undefined;
  let serverEnvironment: NodeJS.ProcessEnv | undefined;
  /** The web is no longer trusted (design 6.7): the window was told, once, and there is no way back in this run. */
  let distrusted = false;
  /** An origin was trusted at some time in this run: from then on the distrust has no way back. */
  let everTrusted = false;

  /** The switch "Let other devices open AIM" (design 6.7): the decisions are `network.ts`'s; this is what it is given. */
  const devices = createOtherDevices({
    running: () => deps.state() === 'running' && !distrusted,
    port: () => webPort,
    env: () => serverEnvironment,
    hostName: deps.hostName,
    remembered: () => store.current()?.otherDevices === true,
    remember: async (on) => {
      await store.update({ otherDevices: on });
    },
    lan: deps.lan,
    ask: deps.ask,
    shown: deps.shown,
    now: deps.monotonic,
    sleep: deps.sleep,
    log: deps.log,
  });

  const access: OtherDevicesAccess = { get: () => Promise.resolve(devices.state()), set: (on) => devices.set(on) };

  function distrustWeb(): void {
    distrusted = true;
    appOrigin = undefined;
    attempt(() => deps.window()?.distrust());
    devices.forget();
  }

  function onWebEnded(): void {
    distrustWeb();
    const state = deps.state();
    if (state !== 'starting' && state !== 'running') return;
    deps.markFailed(UNEXPECTED_EXIT_HEADING);
    attempt(() => deps.window()?.showFailure({ heading: UNEXPECTED_EXIT_HEADING, reason: WEB_ENDED_TEXT, log: [] }));
    if (deps.hidden()) deps.reveal();
    void deps.present(UNEXPECTED_EXIT_HEADING, WEB_ENDED_TEXT);
    if (state === 'starting') deps.webEndedWhileStarting();
  }

  /** The supervisor says a stop began that the shell did not ask for (a signal, the worker's end): distrusted at once, the stopping page shown; the exit then says how it ended. */
  function onStoppingUnasked(): void {
    distrustWeb();
    if (deps.state() === 'running') attempt(() => deps.window()?.showStatus(STOPPING_HEADING, STOPPING_UNASKED_DETAIL));
    deps.refreshTray();
  }

  function onStatus(status: StatusLine): void {
    switch (status.type) {
      case 'web':
        onWebEnded();
        return;
      case 'stopping':
        onStoppingUnasked();
        return;
      case 'finishing':
        deps.finishing(status);
        return;
      case 'door':
        devices.status(status);
    }
  }

  return {
    devices,
    access,
    serverIs: (port, env) => {
      webPort = port;
      serverEnvironment = env;
    },
    trustOrigin: (origin) => {
      everTrusted = true;
      appOrigin = origin;
    },
    canRearm: () => !everTrusted,
    rearm: () => {
      if (everTrusted) return false;
      distrusted = false;
      return true;
    },
    origin: () => appOrigin,
    distrusted: () => distrusted,
    distrustWeb,
    onWebEnded,
    onStatus,
  };
}
