'use client';

import { useId, useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';
import { useDesktop } from '../../hooks/useDesktop.ts';
import { api, errorMessages } from '../../lib/api.ts';
import { downloadJson } from '../../lib/download.ts';
import { passwordProblems } from '../../lib/settings-form.ts';
import { Button } from '../ui/Button.tsx';
import { Field } from '../ui/Field.tsx';
import { ERROR, HINT, MUTED } from '../ui/text.ts';
import { FocusedLine, FocusedStatus } from './FocusedLine.tsx';
import { SettingsDialog } from './SettingsDialog.tsx';

/** What `POST /api/settings/file` answers: the file as an object, the name to save it under, and what it left out. */
interface SavedFile {
  name: string;
  file: unknown;
  /** Instances left out because this AIM cannot describe their type. */
  left_out: string[];
  /** Links and names left out because they can work as a password, as "name (type): field". */
  left_out_fields: string[];
}

/** A list of what the file left out, under the reason; nothing when nothing was. */
function LeftOut({ lines, why }: Readonly<{ lines: readonly string[]; why: string }>): ReactElement | null {
  if (lines.length === 0) return null;
  return (
    <div>
      <p>{why}</p>
      <ul className="list-disc pl-5">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

function SaveBody({ onClose, busy, onBusy }: Readonly<{ onClose(): void; busy: boolean; onBusy(busy: boolean): void }>): ReactElement {
  const [locked, setLocked] = useState(false);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [problems, setProblems] = useState<ReturnType<typeof passwordProblems>>({});
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<SavedFile>();
  const plainHelp = useId();
  // In the desktop app the system's Save dialog opens now, and cancelling it saves nothing; a browser starts its download at once.
  const desktop = useDesktop();

  async function save(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setError(undefined);
    const found = locked ? passwordProblems({ current: '', next: password, confirm: again }, false) : {};
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    onBusy(true);
    try {
      const answer = await api<SavedFile>('/api/settings/file', { method: 'POST', json: locked ? { secrets: true, password } : { secrets: false } });
      downloadJson(answer.name, answer.file);
      setPassword('');
      setAgain('');
      setSaved(answer);
    } catch (err) {
      setError(errorMessages(err).join(' '));
    } finally {
      onBusy(false);
    }
  }

  if (saved !== undefined) {
    return (
      <div className="space-y-3">
        <FocusedStatus>{desktop === undefined ? `Saved as ${saved.name}` : `Choose where to save ${saved.name} in the window that opens.`}</FocusedStatus>
        <LeftOut lines={saved.left_out_fields} why="These were left out of the file, because a link or a name can work as a password. Loading the file asks for them:" />
        <LeftOut lines={saved.left_out} why="These were left out of the file, because this AIM cannot describe their type:" />
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form noValidate onSubmit={(e) => void save(e)} className="space-y-3">
      <fieldset className="space-y-2">
        <legend className="sr-only">What the file holds</legend>
        <div>
          <label className="flex items-center gap-1.5">
            <input type="radio" name="settings-file-kind" checked={!locked} aria-describedby={plainHelp} onChange={() => setLocked(false)} />
            <span>Without passwords and keys</span>
          </label>
          <p id={plainHelp} className={`ml-5 ${HINT}`}>
            The file still names your servers and folders.
          </p>
        </div>
        <label className="flex items-center gap-1.5">
          <input type="radio" name="settings-file-kind" checked={locked} onChange={() => setLocked(true)} />
          <span>With passwords and keys, locked with a password</span>
        </label>
      </fieldset>
      {locked && (
        <div className="ml-5 max-w-sm space-y-2">
          <Field label="Password" help="At least 8 characters." error={problems.next}>
            <input type="password" autoComplete="new-password" className="w-full" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <Field label="Password again" error={problems.confirm}>
            <input type="password" autoComplete="new-password" className="w-full" value={again} onChange={(e) => setAgain(e.target.value)} />
          </Field>
          <p className={MUTED}>AIM does not keep this password. You will need it to load the file.</p>
        </div>
      )}
      {error !== undefined && (
        <FocusedLine role="alert" className={ERROR}>
          {error}
        </FocusedLine>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}

/**
 * The "Save settings to a file" window: with or without passwords and keys; the file is downloaded as soon as it is made. It cannot be closed
 * while the file is being made, so a person who closed it never gets a file they did not wait for.
 */
export function SaveSettingsFile({ open, onClose }: Readonly<{ open: boolean; onClose(): void }>): ReactElement {
  const [busy, setBusy] = useState(false);
  return (
    <SettingsDialog title="Save settings to a file" open={open} onClose={onClose} locked={busy}>
      <SaveBody onClose={onClose} busy={busy} onBusy={setBusy} />
    </SettingsDialog>
  );
}
