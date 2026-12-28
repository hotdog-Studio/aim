// Keeping the computer awake while an import runs. The shell holds one request to the system's power service while an import runs and lets it go when none does, when the
// switch is turned off, and at quit; the screen may still dim and turn off, because only the computer's own idle sleep is held off. Plain logic: the system's two calls
// (`start` and `stop`) and the log come in as parameters, so a test needs no Electron; `main.ts` passes Electron's power-save blocker of the kind that keeps the app running.

export interface KeepAwakeDeps {
  /** Asks the system to stay awake; answers the id of the request. Throws when the system refuses. */
  start: () => number;
  /** Lets the request `id` go. */
  stop: (id: number) => void;
  /** Says one line in the main process's log. */
  log: (line: string) => void;
}

export interface KeepAwake {
  /** `true` holds the computer awake (one request, however often it is asked); `false` lets the request go. Never throws. */
  set: (wanted: boolean) => void;
  /** Lets the request go, if one is held (at quit). Never throws. */
  release: () => void;
}

/** The two lines that say the request is held and let go. */
export const KEEP_AWAKE_ON_LINE = 'keep awake: on while an import runs';
export const KEEP_AWAKE_OFF_LINE = 'keep awake: off';

/** The words of an error, for a log line. */
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createKeepAwake(deps: KeepAwakeDeps): KeepAwake {
  /** The id of the request held now, if one is. */
  let held: number | undefined;
  /** The system refused a request and no request was taken since: the refusal is said once for the run of them. */
  let refused = false;

  function take(): void {
    if (held !== undefined) return;
    try {
      held = deps.start();
    } catch (error) {
      if (!refused) deps.log(`keep awake: the system refused the request (${reasonOf(error)})`);
      refused = true;
      return;
    }
    refused = false;
    deps.log(KEEP_AWAKE_ON_LINE);
  }

  function letGo(): void {
    // A new import is a new try: its refusal is said again.
    refused = false;
    const id = held;
    if (id === undefined) return;
    held = undefined;
    try {
      deps.stop(id);
    } catch (error) {
      deps.log(`keep awake: could not stop the request (${reasonOf(error)})`);
    }
    deps.log(KEEP_AWAKE_OFF_LINE);
  }

  return {
    set: (wanted) => {
      if (wanted) take();
      else letGo();
    },
    release: letGo,
  };
}
