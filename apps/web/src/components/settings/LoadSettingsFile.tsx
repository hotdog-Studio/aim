'use client';

import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ReactElement, SubmitEvent } from 'react';
import { ApiError, api, errorMessages } from '../../lib/api.ts';
import type { HereIds } from '../../lib/settings-file-client.ts';
import type { ApplyAnswer } from '../../server/settings-file-apply.ts';
import type { FileList } from '../../server/settings-file-list.ts';
import { Button } from '../ui/Button.tsx';
import { Field } from '../ui/Field.tsx';
import { ERROR } from '../ui/text.ts';
import { FocusedLine, FocusedStatus } from './FocusedLine.tsx';
import { LoadSettingsResult } from './LoadSettingsResult.tsx';
import { LoadSettingsReview } from './LoadSettingsReview.tsx';
import type { Loaded } from './LoadSettingsReview.tsx';
import { SettingsDialog } from './SettingsDialog.tsx';

/** The file as the server is sent it: the JSON the text holds, or the text itself when it is not JSON (the server words that refusal). */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** What a refused read comes to: the file is locked and wants its password, or this is what to tell the person. */
type ReadFailure = { locked: true } | { locked: false; line: string };

/** The server's words for a refused file or password sit in the answer's `message`; anything else is worded from the error. */
function readFailure(err: unknown): ReadFailure {
  if (err instanceof ApiError && err.status === 400 && err.message === 'password') return { locked: true };
  const message = err instanceof ApiError ? err.details?.['message'] : undefined;
  return { locked: false, line: typeof message === 'string' ? message : errorMessages(err).join(' ') };
}

/** What the window says when the file the person chose could not be read at all (the server words every other refusal). */
const UNREADABLE = 'This file could not be read';

/** The first step: "Choose a file…" opens a hidden file input, and the file chosen goes to `onFile`. */
function ChooseFile({ onFile }: Readonly<{ onFile(file: File): void }>): ReactElement {
  const input = useRef<HTMLInputElement>(null);
  function picked(e: ChangeEvent<HTMLInputElement>): void {
    const file = e.target.files?.[0];
    e.target.value = ''; // so picking the same file again is a change again
    if (file !== undefined) onFile(file);
  }
  return (
    <div>
      <Button onClick={() => input.current?.click()}>Choose a file…</Button>
      <input ref={input} type="file" accept=".json,application/json" hidden aria-label="Settings file" onChange={picked} />
    </div>
  );
}

/** A locked file asks for its password here. */
function AskPassword({ busy, onPassword }: Readonly<{ busy: boolean; onPassword(password: string): void }>): ReactElement {
  const [typed, setTyped] = useState('');
  const field = useRef<HTMLInputElement>(null);
  // The button that chose the file is gone: the question takes the focus.
  useEffect(() => field.current?.focus(), []);
  return (
    <form
      noValidate
      className="max-w-sm space-y-2"
      onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
        e.preventDefault();
        onPassword(typed);
      }}
    >
      <p>This file is locked with a password.</p>
      <Field label="Password">
        <input ref={field} type="password" autoComplete="off" className="w-full" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </Field>
      <Button type="submit" variant="primary" loading={busy} disabled={typed === ''}>
        Read the file
      </Button>
    </form>
  );
}

/** Choosing the file and, for a locked one, its password: the server reads it into a list, which goes to `onRead`. */
function ReadFile({ onRead, onClose }: Readonly<{ onRead(loaded: Loaded): void; onClose(): void }>): ReactElement {
  /** The file that is waiting for its password. */
  const [waiting, setWaiting] = useState<unknown>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function read(file: unknown, password: string | undefined): Promise<void> {
    setBusy(true);
    setProblem(undefined);
    try {
      const list = await api<FileList>('/api/settings/file/read', { method: 'POST', json: password === undefined ? { file } : { file, password } });
      onRead({ file, password, list });
    } catch (err) {
      const failure = readFailure(err);
      if (failure.locked) {
        setWaiting(file);
      } else {
        setProblem(failure.line);
        // A first read that failed goes back to choosing a file; a wrong password stays on its question.
        if (password === undefined) setWaiting(undefined);
      }
    } finally {
      setBusy(false);
    }
  }

  /** The text of the file the person chose is what is read; a file that cannot be read at all says so, as a refused one does. */
  async function readChosen(file: File): Promise<void> {
    setProblem(undefined);
    let text: string;
    try {
      text = await file.text();
    } catch {
      setProblem(UNREADABLE);
      return;
    }
    await read(parsed(text), undefined);
  }

  return (
    <div className="space-y-3">
      {waiting === undefined ? (
        <ChooseFile onFile={(file) => void readChosen(file)} />
      ) : (
        <AskPassword busy={busy} onPassword={(password) => void read(waiting, password)} />
      )}
      {problem !== undefined && (
        <FocusedLine role="alert" className={ERROR}>
          {problem}
        </FocusedLine>
      )}
      <div className="flex justify-end">
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </div>
  );
}

function LoadBody({
  tz,
  here,
  onClose,
  onLoaded,
  onBusy,
}: Readonly<{ tz: string; here: HereIds; onClose(): void; onLoaded(): void | Promise<void>; onBusy(busy: boolean): void }>): ReactElement {
  const [loaded, setLoaded] = useState<Loaded>();
  const [done, setDone] = useState<{ answer: ApplyAnswer; list: FileList }>();
  if (done !== undefined) {
    return (
      <div className="space-y-3">
        <FocusedStatus>Settings loaded.</FocusedStatus>
        <LoadSettingsResult answer={done.answer} list={done.list} />
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    );
  }
  if (loaded === undefined) return <ReadFile onRead={setLoaded} onClose={onClose} />;
  return (
    <LoadSettingsReview
      loaded={loaded}
      tz={tz}
      here={here}
      onClose={onClose}
      onBusy={onBusy}
      onStale={onLoaded}
      onApplied={(answer, list) => {
        void onLoaded();
        // What the window held is let go: the file, the password and every key typed.
        setLoaded(undefined);
        setDone({ answer, list });
      }}
    />
  );
}

/**
 * The "Load settings from a file" window: choose a file (a locked one asks for its password), see what it would bring in as a list with a
 * tick box per item and per card, then load what is ticked. The window holds the file, the password and every key typed only while it is
 * open. `onLoaded` runs when the stored settings changed under the window, once a load put its items in and when a load found they had
 * changed meanwhile, so the page reads them again.
 */
export function LoadSettingsFile({
  open,
  onClose,
  tz,
  here,
  onLoaded,
}: Readonly<{ open: boolean; onClose(): void; tz: string; here: HereIds; onLoaded(): void | Promise<void> }>): ReactElement {
  /** A load is running: the window stays open until the result is in, so it is always shown. */
  const [loading, setLoading] = useState(false);
  return (
    <SettingsDialog title="Load settings from a file" open={open} onClose={onClose} locked={loading}>
      <LoadBody tz={tz} here={here} onClose={onClose} onLoaded={onLoaded} onBusy={setLoading} />
    </SettingsDialog>
  );
}
