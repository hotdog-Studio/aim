// "Let other devices open AIM" as the shell decides it (design 6.7, D108): what the page is told, the question asked before the door opens, what
// is remembered, what is sent to the supervisor and when. The web never leaves 127.0.0.1; the door (scripts/lan-door.mjs, started by the supervisor
// on `lan on`) is what listens on the machine's private addresses, and it tells the supervisor, and the supervisor tells this module, what it holds.
// Plain logic: the pipe's lines, the question's dialog, the settings, the clock and the supervisor's input all come in as parameters, so every rule
// is tested on fakes, and nothing here loads Electron.
//
// The rules it keeps, from the design and the security reader's list:
//   - the page never opens the door by itself: `set(true)` asks a native question that only the shell can show, and what is remembered is written
//     here and only after that question (the page's `setSettings` cannot change it);
//   - nothing is sent to the supervisor but `lan on` and `lan off`, only while AIM is running (so after this start's proof), and never while the
//     login is off, by the web's own test, checked at every open, the remembered one included;
//   - what the page is told of the door is built from the supervisor's status lines only, each member checked (`status-lines.ts`), the port the
//     web's, every problem one fixed sentence of the shell, never an error's or a line's own text.
import type { QuestionDialog } from './quit-question.ts';
import { isDoorAddress } from './status-lines.ts';
import type { DoorMember, FailedMember, StatusLine } from './status-lines.ts';
import {
  OTHER_DEVICES_ALLOW,
  OTHER_DEVICES_ASKING,
  OTHER_DEVICES_BUSY,
  OTHER_DEVICES_FAILED,
  OTHER_DEVICES_HIDDEN,
  OTHER_DEVICES_KEEP_OFF,
  OTHER_DEVICES_QUESTION_DETAIL,
  OTHER_DEVICES_QUESTION_MESSAGE,
  OTHER_DEVICES_QUESTION_TITLE,
  PROBLEM_DOOR_DOWN,
  PROBLEM_LOGIN_OFF,
  PROBLEM_NOT_LISTENING,
  PROBLEM_NOT_LISTENING_ANYWHERE,
  PROBLEM_NOT_RUNNING,
  PROBLEM_NO_ADDRESS,
  PROBLEM_OFF_NOT_SAVED,
  PROBLEM_REFUSED,
  declinedSentence,
  warningAnotherProgram,
} from './texts.ts';

/** What the page is told of the switch: one shape, pinned across the two sides (`web-mirror.test.ts`, `apps/web/src/lib/desktop.ts`). */
export interface OtherDevicesState {
  /** The remembered switch. */
  on: boolean;
  /** The web's port, which every address below ends in; none while the door cannot be asked about. */
  port: number | null;
  /** The addresses to type: `http://<address>:<port>` for each address the door holds, an IPv6 one in square brackets, with its interface's name beside it. */
  addresses: { url: string; interface: string }[];
  /** `http://<this computer's name>:<port>`, given only while the door holds an address and none failed (the name then reaches all of them). */
  nameUrl: string | null;
  /** One fixed sentence for each address another program answers at already. */
  warnings: string[];
  /** One fixed sentence of the shell when something is wrong, else `null`. */
  problem: string | null;
}

/** What the window's handlers ask of the shell for the switch (`ipc.ts`). */
export interface OtherDevicesAccess {
  get: () => Promise<OtherDevicesState>;
  set: (on: boolean) => Promise<OtherDevicesState>;
}

/** A call the shell refused: `message` is the fixed sentence the page is told. Any other error is logged and the page gets `OTHER_DEVICES_FAILED`. */
export class OtherDevicesError extends Error {
  constructor(sentence: string) {
    super(sentence);
    this.name = 'OtherDevicesError';
  }
}

/** The calls of a window made for a test of something else: each fails with the general sentence. */
export const NO_OTHER_DEVICES: OtherDevicesAccess = {
  get: () => Promise.reject(new OtherDevicesError(OTHER_DEVICES_FAILED)),
  set: () => Promise.reject(new OtherDevicesError(OTHER_DEVICES_FAILED)),
};

/** The two lines the supervisor takes for the door, as a typed choice: nothing else is ever written for it. */
export type LanCommand = 'on' | 'off';

/** How long a call that opens the door waits for the supervisor to say something about it. */
export const DOOR_WAIT_MS = 10_000;

/** After a Keep off, a further ask is refused for this long; the refusal doubles after each Keep off (a minute, two, four, ...) up to `KEEP_OFF_REFUSAL_MAX_MS`, and is a minute again after an Allow or at a new start. */
export const KEEP_OFF_REFUSAL_MS = 60_000;
export const KEEP_OFF_REFUSAL_MAX_MS = 32 * 60_000;

/** The web's own test of "the login is off" (`authDisabled` in apps/web/src/server/env.ts; `network.test.ts` compares the two on a table). */
export const loginIsOff = (env: NodeJS.ProcessEnv): boolean => env.AIM_AUTH === 'off' || env.AIM_USERNAME === '';

/** The bind errors that mean another program answers at an address: only these are shown. */
const ANOTHER_PROGRAM_CODES: ReadonlySet<string> = new Set(['EADDRINUSE', 'EACCES']);

/** The longest a computer name may be, and a label of it (DNS). */
const MAX_NAME = 253;
const MAX_LABEL = 63;

/** Whether `name` is a host name a person can type after `http://`: letters, digits and hyphens in dot-separated labels, no label starting or ending with a hyphen. */
export function isHostName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_NAME) return false;
  return name.split('.').every((label) => label.length > 0 && label.length <= MAX_LABEL && /^[A-Za-z0-9-]+$/.test(label) && !label.startsWith('-') && !label.endsWith('-'));
}

/** What the shell knows of the door: nothing yet, or the last thing the supervisor said about it. */
export type DoorView =
  | { kind: 'unknown' }
  | { kind: 'on'; held: readonly DoorMember[]; failed: readonly FailedMember[] }
  | { kind: 'off' }
  | { kind: 'refused'; reason: string }
  | { kind: 'down' };

export interface StateInput {
  /** The remembered switch. */
  on: boolean;
  /** AIM is running and its window is still trusted. */
  running: boolean;
  /** The login is off, by the web's own test, in the environment the shell gave the server. */
  loginOff: boolean;
  door: DoorView;
  /** The supervisor said nothing about the door in `DOOR_WAIT_MS` after it was opened. */
  timedOut: boolean;
  /** The user turned the switch off and the settings file could not be written: it still says on. */
  pendingOff: boolean;
  /** The web's port, when there is one. */
  port: number | undefined;
  /** The computer's name (`os.hostname()`), as the system gives it. */
  hostName: string;
}

/** The address a person types: `http://<address>:<port>`, an IPv6 address in square brackets. */
const urlOf = (member: DoorMember, port: number): string => {
  const host = member.family === 6 ? `[${member.address}]` : member.address;
  return `http://${host}:${port}`;
};

/** What is wrong with a door that is on: nothing when it holds an address; no address found at all; or addresses found and none held (every bind failed). */
function listeningProblem(held: number, failed: number): string | null {
  if (held > 0) return null;
  return failed === 0 ? PROBLEM_NO_ADDRESS : PROBLEM_NOT_LISTENING_ANYWHERE;
}

/** What the page is told, from what the shell knows. Every sentence is one of `texts.ts`. */
export function describeState(input: StateInput): OtherDevicesState {
  const { on, door, port } = input;
  const bare = (problem: string | null, shownPort: number | null = null): OtherDevicesState => ({ on, port: shownPort, addresses: [], nameUrl: null, warnings: [], problem });
  if (!input.running || port === undefined) return bare(PROBLEM_NOT_RUNNING);
  if (!on) return bare(input.pendingOff ? PROBLEM_OFF_NOT_SAVED : null);
  if (input.loginOff) return bare(PROBLEM_LOGIN_OFF);
  switch (door.kind) {
    case 'unknown':
    case 'off':
      return bare(input.timedOut ? PROBLEM_NOT_LISTENING : null, port);
    case 'refused':
      return bare(door.reason === 'login-off' ? PROBLEM_LOGIN_OFF : PROBLEM_REFUSED, port);
    case 'down':
      return bare(PROBLEM_DOOR_DOWN, port);
    case 'on': {
      const held = door.held.filter((member) => isDoorAddress(member.address, member.family));
      const warnings = door.failed.filter((member) => ANOTHER_PROGRAM_CODES.has(member.code) && isDoorAddress(member.address, member.family)).map((member) => warningAnotherProgram(urlOf(member, port)));
      const named = held.length > 0 && door.failed.length === 0 && isHostName(input.hostName);
      return {
        on,
        port,
        addresses: held.map((member) => ({ url: urlOf(member, port), interface: member.interface })),
        nameUrl: named ? `http://${input.hostName}:${port}` : null,
        warnings,
        problem: listeningProblem(held.length, door.failed.length),
      };
    }
  }
}

/** The buttons, in order: Keep off is the second, the default one and the one Escape gives. */
const ALLOW_BUTTON = 0;
const KEEP_OFF_BUTTON = 1;

/** Asks whether other devices may open AIM, in a message box of the shell's own words. True only when the user chose Allow; a dialog that fails rejects. */
export async function askAllowOtherDevices(dialog: QuestionDialog): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: OTHER_DEVICES_QUESTION_TITLE,
    message: OTHER_DEVICES_QUESTION_MESSAGE,
    detail: OTHER_DEVICES_QUESTION_DETAIL,
    buttons: [OTHER_DEVICES_ALLOW, OTHER_DEVICES_KEEP_OFF],
    defaultId: KEEP_OFF_BUTTON,
    cancelId: KEEP_OFF_BUTTON,
    noLink: true,
  });
  return response === ALLOW_BUTTON;
}

export interface OtherDevicesDeps {
  /** AIM is `running` (the web proven for this start) and the window is still trusted. */
  running: () => boolean;
  /** The web's port, once the shell has chosen it. */
  port: () => number | undefined;
  /** The environment the shell gave the supervisor. */
  env: () => NodeJS.ProcessEnv | undefined;
  hostName: () => string;
  /** The remembered switch in the settings the shell last read or wrote. */
  remembered: () => boolean;
  /** Writes `otherDevices` through the settings store; rejects when it cannot. */
  remember: (on: boolean) => Promise<void>;
  /** The window is shown (not hidden by a close): the question is asked only then. */
  shown: () => boolean;
  /** Writes `lan on` or `lan off` to the supervisor. */
  lan: (command: LanCommand) => void;
  /** The native question: true for Allow. A question that cannot be shown rejects. */
  ask: () => Promise<boolean>;
  /** A clock that cannot go backwards, in milliseconds (`performance.now()`): every time bound here is measured on it, never on the wall clock. */
  now: () => number;
  /** A pause that rejects when `signal` aborts (the shell's clock). */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  log: (error: unknown) => void;
}

export interface OtherDevices {
  /** What the page is told now. */
  state: () => OtherDevicesState;
  /** The page's `setOtherDevices`. Rejects with an `OtherDevicesError` when the call is refused. */
  set: (on: boolean) => Promise<OtherDevicesState>;
  /** A status line of the supervisor about the door (any other type is not for this). */
  status: (line: StatusLine) => void;
  /** AIM has become `running`: a remembered switch opens the door, with no question, unless the login is off. */
  started: () => void;
  /** AIM is no longer `running`: the picture of the door is forgotten. */
  forget: () => void;
  /** A change of the settings file worked (`stored` is what it says of the switch): an off that was not saved is written again when the file still says on. */
  saved: (stored: boolean) => void;
  /** Writes an off that was not saved once more (when a stop is asked); never rejects. */
  retryOff: () => Promise<void>;
  /** An off is waiting to be saved. */
  offPending: () => boolean;
}

const ignore = (): void => undefined;

/** The switch: see the module's comment. */
export function createOtherDevices(deps: OtherDevicesDeps): OtherDevices {
  let door: DoorView = { kind: 'unknown' };
  /** What the user last decided in this run, which wins over the file while a write of it may have failed. */
  let decided: boolean | undefined;
  let timedOut = false;
  /** The question is open. */
  let asking = false;
  /** When the user last chose Keep off, and how many Keep offs have followed one another since the last Allow. */
  let keptOffAt: number | undefined;
  let keptOffCount = 0;
  /** A turning-on is under way, from the question until it is decided. */
  let turningOn = false;
  /** Counts the offs: a turning-on that was begun before the latest off ends without opening anything, so the last word wins in the file, in the door and in each answer. */
  let generation = 0;
  /** The user turned the switch off and the file could not be written: kept for this run, written again at every change that works and when a stop is asked. */
  let pendingOff = false;
  let retrying: Promise<void> | undefined;
  /** The wait for the supervisor's first word on the door, with the timer that ends it. */
  let waiting: { done: PromiseWithResolvers<void>; timer: AbortController } | undefined;

  const isOn = (): boolean => decided ?? deps.remembered();
  const loginOff = (): boolean => {
    const env = deps.env();
    return env !== undefined && loginIsOff(env);
  };

  const state = (): OtherDevicesState =>
    describeState({ on: isOn(), running: deps.running(), loginOff: loginOff(), door, timedOut, pendingOff, port: deps.port(), hostName: deps.hostName() });

  /** Ends the wait, whether the supervisor spoke or the time was up. */
  function release(): void {
    const current = waiting;
    waiting = undefined;
    if (current === undefined) return;
    current.timer.abort();
    current.done.resolve();
  }

  /** Waits for the supervisor's first word on the door (`on`, `refused` or `down`) or `DOOR_WAIT_MS`, whichever comes first; the wait that is running is shared. */
  function waitForDoor(): Promise<void> {
    if (waiting !== undefined) return waiting.done.promise;
    const made = { done: Promise.withResolvers<void>(), timer: new AbortController() };
    waiting = made;
    timedOut = false;
    deps.sleep(DOOR_WAIT_MS, made.timer.signal).then(() => {
      if (waiting === made) {
        timedOut = true;
        release();
      }
    }, ignore);
    return made.done.promise;
  }

  function forget(): void {
    door = { kind: 'unknown' };
    timedOut = false;
    release();
  }

  function status(line: StatusLine): void {
    if (line.type !== 'door' || !deps.running()) return;
    switch (line.state) {
      case 'on':
        door = { kind: 'on', held: line.held, failed: line.failed };
        break;
      case 'refused':
        door = { kind: 'refused', reason: line.reason };
        break;
      case 'down':
        door = { kind: 'down' };
        break;
      case 'off':
        door = { kind: 'off' };
        return;
    }
    timedOut = false;
    release();
  }

  /** The question, not again for a while after Keep off (a minute, doubling at each one up to 32 minutes). True when the user allowed. */
  async function allowed(): Promise<boolean> {
    if (keptOffAt !== undefined) {
      const left = keptOffAt + Math.min(KEEP_OFF_REFUSAL_MS * 2 ** (keptOffCount - 1), KEEP_OFF_REFUSAL_MAX_MS) - deps.now();
      if (left > 0) throw new OtherDevicesError(declinedSentence(Math.ceil(left / KEEP_OFF_REFUSAL_MS)));
    }
    asking = true;
    try {
      const answer = await deps.ask();
      if (answer) {
        keptOffCount = 0;
      } else {
        keptOffCount++;
        keptOffAt = deps.now();
      }
      return answer;
    } catch (error) {
      // A question that cannot be shown counts as Keep off, and does not start the minute: the user did not refuse.
      deps.log(error);
      return false;
    } finally {
      asking = false;
    }
  }

  const notRunning = (): OtherDevicesError => new OtherDevicesError(PROBLEM_NOT_RUNNING);

  async function turnOn(): Promise<OtherDevicesState> {
    if (isOn()) return state();
    if (loginOff()) throw new OtherDevicesError(PROBLEM_LOGIN_OFF);
    // The question is asked only while the window is shown, and only one turning-on is under way, from the question until it is decided.
    if (!deps.shown()) throw new OtherDevicesError(OTHER_DEVICES_HIDDEN);
    if (turningOn) throw new OtherDevicesError(asking ? OTHER_DEVICES_ASKING : OTHER_DEVICES_BUSY);
    turningOn = true;
    const mine = generation;
    try {
      if (!(await allowed())) return state();
      // An off came while the question was open: it is the last word, and the Allow opens nothing.
      if (generation !== mine) return state();
      // The question was open for as long as the user took: AIM may have ended meanwhile.
      if (!deps.running()) throw notRunning();
      try {
        await deps.remember(true);
      } catch (error) {
        deps.log(error);
        throw new OtherDevicesError(OTHER_DEVICES_FAILED);
      }
      // An off came while the switch was being stored: its write follows this one, and the door stays shut.
      if (generation !== mine) return state();
      if (!deps.running()) throw notRunning();
      decided = true;
      // An off that was not saved is dropped: the user has said on, and the file now says it too.
      pendingOff = false;
    } finally {
      turningOn = false;
    }
    door = { kind: 'unknown' };
    deps.lan('on');
    await waitForDoor();
    return state();
  }

  async function turnOff(): Promise<OtherDevicesState> {
    // The door is closed first: a settings file that cannot be written must not keep it open. A turning-on that is under way is cancelled.
    generation++;
    deps.lan('off');
    decided = false;
    door = { kind: 'off' };
    timedOut = false;
    release();
    try {
      await deps.remember(false);
      pendingOff = false;
    } catch (error) {
      // The door is closed, but the file still says on: the off stays pending and is written again (`saved`, `retryOff`); the state says so.
      deps.log(error);
      pendingOff = decided === false;
    }
    return state();
  }

  /** Writes the pending off once more; never rejects. One write at a time. */
  function retryOff(): Promise<void> {
    if (!pendingOff) return Promise.resolve();
    retrying ??= (async () => {
      try {
        await deps.remember(false);
        if (decided !== true) pendingOff = false;
      } catch (error) {
        deps.log(error);
      } finally {
        retrying = undefined;
      }
    })();
    return retrying;
  }

  return {
    state,
    set: (on) => {
      if (!deps.running()) return Promise.reject(notRunning());
      return on ? turnOn() : turnOff();
    },
    status,
    started: () => {
      if (!deps.running() || !deps.remembered()) return;
      // The web's own test, at every open: with the login off nothing is sent, and the state says why.
      if (loginOff()) return;
      door = { kind: 'unknown' };
      deps.lan('on');
      void waitForDoor();
    },
    forget,
    saved: (stored) => {
      // Not while the user is turning it on: the write that says on is theirs, and the off it replaces is dropped when it is decided.
      if (pendingOff && stored && !turningOn) void retryOff();
    },
    retryOff,
    offPending: () => pendingOff,
  };
}
