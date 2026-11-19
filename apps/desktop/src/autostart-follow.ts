// The start entry's follower (design 6.6, D109): what keeps the system's start entry and the `startAtSignIn` setting saying the same thing.
// Plain logic: the entry's control, the settings store and the log come in as parameters, and nothing here loads Electron.
//
// Two things drive it: the start's read of the real entry (`reconcile`: the real state wins, the setting is made to say what the entry is), and
// every saved change of the switch (`follow`: the entry follows the setting, one step at a time, and a refusal stores the real state back).
import type { AutostartControl } from './autostart.ts';
import type { DesktopSettings } from './settings.ts';
import type { SettingsStore } from './settings-store.ts';

export interface AutostartFollowDeps {
  /** The system's start entry. Absent: the switch is only stored, and the follower does nothing. */
  autostart: AutostartControl | undefined;
  /** The one chain every change of the settings file goes through. */
  store: SettingsStore;
  log: (error: unknown) => void;
}

export interface AutostartFollow {
  /**
   * The start's read of the system's start entry (design 6.6): the real state wins, so the setting is made to say what the entry is (an entry
   * removed by hand reads as off). A state that cannot be read changes nothing and is logged. `read` is the settings file as the start read it.
   */
  reconcile: (read: DesktopSettings) => Promise<void>;
  /**
   * A write of the settings worked: when `startAtSignIn` changed, the system's start entry follows. When it cannot (the system refuses), the
   * failure is logged and the setting is stored back as what is real, so neither the menu nor the page shows a switch that is not true; that
   * write finds the entry already as it says and asks nothing more of it, so it cannot loop.
   */
  follow: (next: DesktopSettings, previous: DesktopSettings | undefined) => void;
}

export function createAutostartFollow(deps: AutostartFollowDeps): AutostartFollow {
  const { store } = deps;
  /** What the start entry was last made, or found, to be: a change of the switch acts only when it differs from this. */
  let entryIs: boolean | undefined;
  /** How many changes of the switch have been saved: a refused change is stored back only when no later one has been asked, which has its own step. */
  let switchChanges = 0;
  /** The end of the steps asked of the start entry so far (never rejects): the system's entry is changed one step at a time. */
  let entrySteps: Promise<unknown> = Promise.resolve();

  /** Runs `step` after every step asked of the start entry before it; whatever it does wrong is logged. */
  function inEntryOrder(step: () => Promise<void>): Promise<void> {
    const run = entrySteps.then(step).catch((error: unknown) => deps.log(error));
    entrySteps = run;
    return run;
  }

  function reconcile(read: DesktopSettings): Promise<void> {
    const control = deps.autostart;
    if (control === undefined) return Promise.resolve();
    return inEntryOrder(async () => {
      let real: boolean | undefined;
      try {
        real = await control.sync();
      } catch (error) {
        deps.log(error);
        return;
      }
      if (real === undefined) return;
      entryIs = real;
      // A switch changed since the file was read is the user's later word: the change below follows it, and is not undone here.
      if (real !== read.startAtSignIn && (store.current()?.startAtSignIn ?? read.startAtSignIn) === read.startAtSignIn) {
        await store.update({ startAtSignIn: real });
      }
    });
  }

  function follow(next: DesktopSettings, previous: DesktopSettings | undefined): void {
    const control = deps.autostart;
    if (control === undefined || previous?.startAtSignIn === next.startAtSignIn) return;
    const wanted = next.startAtSignIn;
    const mine = ++switchChanges;
    void inEntryOrder(async () => {
      if (wanted === entryIs) return;
      try {
        await control.apply(wanted);
        entryIs = wanted;
        return;
      } catch (error) {
        deps.log(error);
      }
      let real: boolean;
      try {
        // What is there, read and changing nothing: the replacing read of a start could write a new entry for a refused off.
        real = (await control.read()) ?? entryIs ?? !wanted;
      } catch {
        real = entryIs ?? !wanted;
      }
      entryIs = real;
      // A later change of the switch is the user's later word and is followed by its own step; this one stores back only when it is the last.
      if (real !== wanted && mine === switchChanges && store.current()?.startAtSignIn === wanted) await store.update({ startAtSignIn: real });
    });
  }

  return { reconcile, follow };
}
