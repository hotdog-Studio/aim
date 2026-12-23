'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useDesktop } from '../../hooks/useDesktop.ts';
import type { AimDesktop, PageSettings } from '../../lib/desktop.ts';
import { DESKTOP_APP_ANCHOR, DESKTOP_APP_TITLE, MENU_ENTRY_LABEL, NEEDS_START_AT_SIGN_IN, OPEN_LOG_FOLDER, PANE_SWITCHES, SANDBOX_LINK_TEXT, SANDBOX_LINK_URL, SANDBOX_OFF_TEXT, menuEntrySwitch, switchEnabled } from '../../lib/desktop-pane.ts';
import type { PaneSwitch } from '../../lib/desktop-pane.ts';
import { sentenceOf } from '../../lib/other-devices.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR, HINT, LINK_BUTTON, MUTED } from '../ui/text.ts';
import { DesktopUpdates } from './DesktopUpdates.tsx';
import { OtherDevices } from './OtherDevices.tsx';

/**
 * The Settings pane "Desktop app", shown only in the desktop app's window: in a browser there is no bridge and the pane is not there at all. It mirrors the tray menu's
 * settings, in the tray's order and with its words, each in step both ways: a change here is stored by the shell and shows in the tray, and a change in the tray (or in Task Manager,
 * for the start entry) shows here, because the shell pushes every change of its settings (`onSettingsChanged`) and the pane reads them again when the window is shown again.
 * The page holds no rule of its own beyond what the shell says: a refusal of the system comes back as a sentence under its switch, and the switch shows what the shell has.
 */
export function DesktopAppSection({ authDisabled = false, tz }: Readonly<{ authDisabled?: boolean; tz: string }>): ReactElement | null {
  const desktop = useDesktop();
  return desktop === undefined ? null : <Pane desktop={desktop} authDisabled={authDisabled} tz={tz} />;
}

/** What a switch of the pane changes: the tray's items, the menu switch that only the Linux app has, and the switch for automatic updates in the part "Updates". */
type Changing = PaneSwitch | 'menuEntry' | 'autoUpdate';

type Sentences = Partial<Record<Changing | 'read' | 'folder', string>>;

function Pane({ desktop, authDisabled, tz }: Readonly<{ desktop: AimDesktop; authDisabled: boolean; tz: string }>): ReactElement {
  const headingId = useId();
  const rows = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const [settings, setSettings] = useState<PageSettings>();
  /** The sentence of the last call that failed, by what it was for; kept until the next call for the same. */
  const [sentences, setSentences] = useState<Sentences>({});
  const [changing, setChanging] = useState<Changing>();
  const alive = useRef(true);
  /** The sequence number of the document the pane shows: a document is adopted only when it is newer, so an answer that is older than a push already seen is dropped whatever order they arrive in. */
  const held = useRef(0);

  const say = useCallback((key: keyof Sentences, sentence: string | undefined): void => {
    setSentences((before) => ({ ...before, [key]: sentence }));
  }, []);

  /** What the shell says is the document now (a push, or the answer of a read or a change): shown when it is newer than the one held. */
  const adopt = useCallback(
    (next: PageSettings): void => {
      // A document whose sequence number is not a finite number cannot be put in order (a NaN would make every later comparison false, so every later document would count as newer): it is no document.
      if (!Number.isFinite(next.revision)) return;
      // Any document the shell gave proves the settings can be read now, newer than the one held or not.
      say('read', undefined);
      if (next.revision <= held.current) return;
      held.current = next.revision;
      setSettings(next);
    },
    [say],
  );

  const read = useCallback(async (): Promise<void> => {
    try {
      const next = await desktop.getSettings();
      if (!alive.current) return;
      adopt(next);
    } catch (error) {
      if (alive.current) say('read', sentenceOf(error));
    }
  }, [desktop, say, adopt]);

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

  // When the pane appears, and again when the window is shown or comes back to the front: the start entry may have been changed in Task Manager meanwhile, which only a read finds.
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

  // A change in the tray shows at once: the shell pushes the document.
  useEffect(() => desktop.onSettingsChanged((next) => alive.current && adopt(next)), [desktop, adopt]);

  // The tray's "Other devices…" opens the app at this pane; it exists only after the bridge is known, so the browser's own scroll to a fragment missed it.
  useEffect(() => {
    if (globalThis.location.hash === `#${DESKTOP_APP_ANCHOR}`) sectionRef.current?.scrollIntoView();
  }, []);

  async function change(key: Changing, value: boolean): Promise<void> {
    setChanging(key);
    say(key, undefined);
    try {
      const next = await desktop.setSettings({ [key]: value });
      if (alive.current) adopt(next);
    } catch (error) {
      if (alive.current) say(key, sentenceOf(error));
      // A refusal leaves the switch as the shell has it now.
      await read();
    } finally {
      if (alive.current) setChanging(undefined);
    }
  }

  async function openLogFolder(): Promise<void> {
    say('folder', undefined);
    try {
      await desktop.openLogFolder();
    } catch (error) {
      if (alive.current) say('folder', sentenceOf(error));
    }
  }

  const menu = menuEntrySwitch(desktop.platform, desktop.menuEntry);
  const menuEnabled = settings !== undefined && changing !== 'menuEntry' && menu.enabled;
  const menuNoteId = `${rows}-menuEntry-note`;
  const menuErrorId = `${rows}-menuEntry-error`;
  const menuDescribedBy = [menu.note === undefined ? undefined : menuNoteId, sentences.menuEntry === undefined ? undefined : menuErrorId].filter(Boolean).join(' ') || undefined;

  return (
    <section id={DESKTOP_APP_ANCHOR} ref={sectionRef} aria-labelledby={headingId} className="space-y-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
      <h2 id={headingId} className="font-semibold">
        {DESKTOP_APP_TITLE}
      </h2>
      {sentences.read !== undefined && (
        <p role="alert" className={ERROR}>
          {sentences.read}
        </p>
      )}
      <ul className="space-y-2">
        {PANE_SWITCHES.map(({ key, label }) => {
          const enabled = settings !== undefined && changing !== key && switchEnabled(key, settings);
          const hinted = settings !== undefined && !switchEnabled(key, settings);
          const hintId = `${rows}-${key}-hint`;
          const errorId = `${rows}-${key}-error`;
          // The hint and the refusal are read with the switch they are about.
          const describedBy = [hinted ? hintId : undefined, sentences[key] === undefined ? undefined : errorId].filter(Boolean).join(' ') || undefined;
          return (
            <li key={key} className="space-y-0.5">
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings?.[key] === true}
                  disabled={!enabled}
                  aria-describedby={describedBy}
                  onChange={(event) => void change(key, event.target.checked)}
                />
                <span className={enabled ? undefined : MUTED}>{label}</span>
              </label>
              {hinted && (
                <p id={hintId} className={HINT}>
                  {NEEDS_START_AT_SIGN_IN}
                </p>
              )}
              {/* Always there, so the text put into it is spoken: a live region that is mounted already holding its text may not be. */}
              <p role="status" aria-live="polite" className={HINT}>
                {changing === key ? 'Working…' : ''}
              </p>
              {sentences[key] !== undefined && (
                <p id={errorId} role="alert" className={ERROR}>
                  {sentences[key]}
                </p>
              )}
            </li>
          );
        })}
        {menu.shown && (
          <li className="space-y-0.5">
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                role="switch"
                // The switch shows what the system has: an entry that another program manages, or that cannot be made, is not AIM's, whatever the setting says.
                checked={menu.enabled && settings?.menuEntry === true}
                disabled={!menuEnabled}
                aria-describedby={menuDescribedBy}
                onChange={(event) => void change('menuEntry', event.target.checked)}
              />
              <span className={menuEnabled ? undefined : MUTED}>{MENU_ENTRY_LABEL}</span>
            </label>
            {menu.note !== undefined && (
              <p id={menuNoteId} className={HINT}>
                {menu.note}
              </p>
            )}
            <p role="status" aria-live="polite" className={HINT}>
              {changing === 'menuEntry' ? 'Working…' : ''}
            </p>
            {sentences.menuEntry !== undefined && (
              <p id={menuErrorId} role="alert" className={ERROR}>
                {sentences.menuEntry}
              </p>
            )}
          </li>
        )}
      </ul>
      {desktop.platform === 'linux' && desktop.sandboxOff && (
        <p className={HINT}>
          {SANDBOX_OFF_TEXT}{' '}
          <a href={SANDBOX_LINK_URL} target="_blank" rel="noreferrer" className={LINK_BUTTON}>
            {SANDBOX_LINK_TEXT}
          </a>
        </p>
      )}
      <DesktopUpdates desktop={desktop} settings={settings} changing={changing === 'autoUpdate'} sentence={sentences.autoUpdate} onSwitch={(value) => void change('autoUpdate', value)} tz={tz} />
      <OtherDevices authDisabled={authDisabled} headingLevel={3} />
      <div className="space-y-1 border-t border-zinc-200 pt-3 dark:border-zinc-800">
        <Button onClick={() => void openLogFolder()}>{OPEN_LOG_FOLDER}</Button>
        {sentences.folder !== undefined && (
          <p role="alert" className={ERROR}>
            {sentences.folder}
          </p>
        )}
      </div>
    </section>
  );
}
