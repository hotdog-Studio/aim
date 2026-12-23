'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { AimDesktop, PageSettings, UpdateState } from '../../lib/desktop.ts';
import { AUTO_UPDATE_LABEL, CHECK_FOR_UPDATES, UPDATES_HEADING, canCheck, hasAutoUpdateSwitch, updateActionText, updateLine, updateNote } from '../../lib/desktop-pane.ts';
import { sentenceOf } from '../../lib/other-devices.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR, HINT, MUTED } from '../ui/text.ts';

export interface DesktopUpdatesProps {
  desktop: AimDesktop;
  /** The shell's settings document, once read: the switch shows its `autoUpdate`. */
  settings: PageSettings | undefined;
  /** The switch is being saved. */
  changing: boolean;
  /** The sentence of the last change of the switch that was refused. */
  sentence: string | undefined;
  /** The person turned the switch. */
  onSwitch: (value: boolean) => void;
  /** The zone the time of the last check is shown in. */
  tz: string;
}

/**
 * The part "Updates" of the pane "Desktop app": the switch that lets AIM install an update by itself, a button that checks, a button for the one thing to do about an update
 * (download it, restart to install it, or open the release page), and the line that says where the updater is. It holds no rule of its own: the state is the shell's, read when the part
 * appears and when the window is shown again, and followed over the shell's push. A shell with no updater (an unpacked run, the smoke test) says `off`, and the part is not there.
 */
export function DesktopUpdates({ desktop, settings, changing, sentence, onSwitch, tz }: Readonly<DesktopUpdatesProps>): ReactElement | null {
  const headingId = useId();
  const noteId = useId();
  const [update, setUpdate] = useState<UpdateState>();
  /** The sentence of the last button the shell refused. */
  const [refused, setRefused] = useState<string>();
  const alive = useRef(true);
  /** How many states the shell has pushed: a read that began before the last push ends with an older state, and is dropped. */
  const pushed = useRef(0);

  const read = useCallback(async (): Promise<void> => {
    const before = pushed.current;
    try {
      const next = await desktop.getUpdateState();
      if (alive.current && pushed.current === before) setUpdate(next);
    } catch {
      // A shell that cannot say where its updater is has nothing to show: the part stays as it was.
    }
  }, [desktop]);

  /** The wake-up read in flight: the window's focus and the page's visibility often come together, and one read answers both. */
  const waking = useRef(false);
  const wake = useCallback(async (): Promise<void> => {
    if (waking.current) return;
    waking.current = true;
    try {
      await read();
    } finally {
      waking.current = false;
    }
  }, [read]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    void read();
    const again = (): void => {
      if (document.visibilityState === 'visible') void wake();
    };
    globalThis.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      globalThis.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [read, wake]);

  useEffect(
    () =>
      desktop.onUpdateState((next) => {
        if (!alive.current) return;
        pushed.current += 1;
        setUpdate(next);
      }),
    [desktop],
  );

  async function press(call: () => Promise<void>): Promise<void> {
    setRefused(undefined);
    try {
      await call();
    } catch (error) {
      if (alive.current) setRefused(sentenceOf(error));
    }
  }

  if (update === undefined || update.kind === 'off') return null;

  const line = updateLine(update, tz);
  const note = updateNote(update, desktop.installKind);
  const action = updateActionText(update);
  const switchEnabled = settings !== undefined && !changing;

  return (
    <section aria-labelledby={headingId} className="space-y-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
      <h3 id={headingId} className="font-semibold">
        {UPDATES_HEADING}
      </h3>
      {hasAutoUpdateSwitch(desktop.installKind) && (
        <div className="space-y-0.5">
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              role="switch"
              checked={settings?.autoUpdate === true}
              disabled={!switchEnabled}
              aria-describedby={sentence === undefined ? undefined : noteId}
              onChange={(event) => onSwitch(event.target.checked)}
            />
            <span className={switchEnabled ? undefined : MUTED}>{AUTO_UPDATE_LABEL}</span>
          </label>
          {/* Always there, so the text put into it is spoken: a live region that is mounted already holding its text may not be. */}
          <p role="status" aria-live="polite" className={HINT}>
            {changing ? 'Working…' : ''}
          </p>
          {sentence !== undefined && (
            <p id={noteId} role="alert" className={ERROR}>
              {sentence}
            </p>
          )}
        </div>
      )}
      <p role="status" aria-live="polite" className={HINT}>
        {line ?? ''}
      </p>
      {note !== undefined && <p className={HINT}>{note}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={!canCheck(update)} onClick={() => void press(() => desktop.checkForUpdates())}>
          {CHECK_FOR_UPDATES}
        </Button>
        {action !== undefined && <Button onClick={() => void press(() => desktop.updateAction())}>{action}</Button>}
      </div>
      {refused !== undefined && (
        <p role="alert" className={ERROR}>
          {refused}
        </p>
      )}
    </section>
  );
}
