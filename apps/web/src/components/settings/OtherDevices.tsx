'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useDesktop } from '../../hooks/useDesktop.ts';
import type { AimDesktop, OtherDevicesState } from '../../lib/desktop.ts';
import { ACCOUNT_ANCHOR, FIREWALL, LOGIN_OFF, NEEDS_SIGN_IN, NOT_ENCRYPTED, OTHER_DEVICES_ANCHOR, POLL_MS, sentenceOf } from '../../lib/other-devices.ts';
import { OTHER_DEVICES_HEADING } from '../../lib/desktop-pane.ts';
import { ERROR, HINT, MUTED, WARNING } from '../ui/text.ts';
import { useWindow } from '../WindowContext.tsx';

/**
 * The switch "Let other devices open AIM" (design 6.7, D108), shown only in the desktop app's window: in a browser there is no bridge and the section is
 * not there at all. The shell owns the switch: turning it on asks the user in a message box of the shell's own, the shell remembers it, and the addresses
 * to type, the warnings and the problem are what the shell tells (`getOtherDevices`); the page shows them as text and holds no rule of its own. While no
 * browser sign-in user exists the switch cannot be turned on. The state is asked for when the section appears, every `POLL_MS` while the switch is on, and
 * after each change; a call that fails shows its sentence and leaves the switch as the shell last said.
 */
export function OtherDevices({ authDisabled = false, headingLevel = 2 }: Readonly<{ authDisabled?: boolean; headingLevel?: 2 | 3 }>): ReactElement | null {
  const desktop = useDesktop();
  return desktop === undefined ? null : <OtherDevicesSection desktop={desktop} authDisabled={authDisabled} headingLevel={headingLevel} />;
}

function OtherDevicesSection({ desktop, authDisabled, headingLevel }: Readonly<{ desktop: AimDesktop; authDisabled: boolean; headingLevel: 2 | 3 }>): ReactElement {
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  const headingId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const inWindow = useWindow();
  const hasUser = typeof inWindow?.browserUsername === 'string';
  const [state, setState] = useState<OtherDevicesState>();
  /** The sentence of the last change that failed, kept until the next change. */
  const [changeError, setChangeError] = useState<string>();
  /** The sentence of the last ask that failed, gone with the next one that works. */
  const [askError, setAskError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const on = state?.on === true;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const ask = useCallback(async (): Promise<void> => {
    try {
      const next = await desktop.getOtherDevices();
      if (!alive.current) return;
      setState(next);
      setAskError(undefined);
    } catch (error) {
      if (alive.current) setAskError(sentenceOf(error));
    }
  }, [desktop]);

  // When the section appears, and every few seconds while the switch is on: what the door holds changes by itself (an address comes and goes).
  useEffect(() => {
    void ask();
  }, [ask]);
  // A sentence under an off switch (an off that could not be saved) goes when the shell has saved it, so the asking goes on while one is shown.
  const polling = on || state?.problem != null;
  useEffect(() => {
    if (!polling) return undefined;
    const timer = setInterval(() => void ask(), POLL_MS);
    return () => clearInterval(timer);
  }, [polling, ask]);

  // The tray's "Other devices…" opens the app at this section; it exists only after the bridge is known, so the browser's own scroll to a fragment missed it.
  useEffect(() => {
    if (globalThis.location.hash === `#${OTHER_DEVICES_ANCHOR}`) sectionRef.current?.scrollIntoView();
  }, []);

  async function change(next: boolean): Promise<void> {
    setBusy(true);
    setChangeError(undefined);
    try {
      const answer = await desktop.setOtherDevices(next);
      if (alive.current) setState(answer);
    } catch (error) {
      if (alive.current) setChangeError(sentenceOf(error));
    } finally {
      if (alive.current) setBusy(false);
    }
    // After each change, as the shell has it now: a refusal leaves the switch as the shell last said.
    await ask();
  }

  const refused = authDisabled && !on;
  const needsSignIn = !hasUser && !on && !authDisabled;
  const error = changeError ?? askError;
  return (
    <section id={OTHER_DEVICES_ANCHOR} ref={sectionRef} aria-labelledby={headingId} className="space-y-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
      <Heading id={headingId} className="font-semibold">
        {OTHER_DEVICES_HEADING}
      </Heading>
      <label className="flex items-center gap-1.5">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={state === undefined || busy || refused || needsSignIn}
          onChange={(event) => void change(event.target.checked)}
        />
        <span>Let other devices open AIM</span>
      </label>
      {busy && <p className={HINT}>Working…</p>}
      {refused && <p className={MUTED}>{LOGIN_OFF}</p>}
      {needsSignIn && (
        <p className={MUTED}>
          {NEEDS_SIGN_IN}{' '}
          <a href={`#${ACCOUNT_ANCHOR}`} className="text-blue-700 hover:underline dark:text-blue-400">
            Go to Account and storage
          </a>
        </p>
      )}
      <p className={HINT}>{NOT_ENCRYPTED}</p>
      {desktop.platform === 'win32' && <p className={HINT}>{FIREWALL}</p>}
      {error !== undefined && (
        <p role="alert" className={ERROR}>
          {error}
        </p>
      )}
      {on && state !== undefined && <Reach state={state} />}
      {!on && state?.problem != null && <p className={ERROR}>{state.problem}</p>}
    </section>
  );
}

/** What the shell says is reachable: the addresses to type (read out and typed, so each with the interface it belongs to), the computer's name, the warnings and the problem. */
function Reach({ state }: Readonly<{ state: OtherDevicesState }>): ReactElement {
  return (
    <div className="space-y-2">
      {state.addresses.length > 0 && (
        <div className="space-y-1">
          <p>Type one of these addresses in a browser on the other device, then sign in with the browser sign-in&apos;s name and password.</p>
          <ul className="space-y-0.5" aria-label="Addresses">
            {state.addresses.map((address) => (
              <li key={address.url} className="flex flex-wrap gap-x-2">
                <span className="font-mono">{address.url}</span>
                <span className={MUTED}>{address.interface}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {state.nameUrl !== null && (
        <p>
          This computer&apos;s name works as well: <span className="font-mono">{state.nameUrl}</span>
        </p>
      )}
      {state.warnings.map((warning) => (
        <p key={warning} className={WARNING}>
          {warning}
        </p>
      ))}
      {state.problem !== null && <p className={ERROR}>{state.problem}</p>}
    </div>
  );
}
