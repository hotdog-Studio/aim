'use client';

import { useId, useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';
import { api, errorMessages } from '../../lib/api.ts';
import { passwordProblems } from '../../lib/settings-form.ts';
import type { PasswordForm } from '../../lib/settings-form.ts';
import { Button } from '../ui/Button.tsx';
import { Field } from '../ui/Field.tsx';
import { ConfirmAction } from './ConfirmAction.tsx';

const EMPTY: PasswordForm = { current: '', next: '', confirm: '' };
const SUBHEAD = 'font-semibold';

/** Change password: checked here first (8 characters, confirmed), then by `POST /api/auth/password`. */
function ChangePassword(): ReactElement {
  const [form, setForm] = useState(EMPTY);
  const [problems, setProblems] = useState<ReturnType<typeof passwordProblems>>({});
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);

  const set = (key: keyof PasswordForm, value: string): void => {
    setForm((f) => ({ ...f, [key]: value }));
    setChanged(false);
  };

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setChanged(false);
    setError(undefined);
    const found = passwordProblems(form);
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    try {
      await api('/api/auth/password', { method: 'POST', json: { current: form.current, new: form.next } });
      setForm(EMPTY);
      setChanged(true);
    } catch (err) {
      setError(errorMessages(err).join(' '));
    } finally {
      setBusy(false);
    }
  }

  const input = (key: keyof PasswordForm, autoComplete: string): ReactElement => (
    <input
      type="password"
      autoComplete={autoComplete}
      className="w-full"
      value={form[key]}
      onChange={(e) => set(key, e.target.value)}
    />
  );
  return (
    <form noValidate onSubmit={(e) => void submit(e)} className="max-w-sm space-y-2">
      <h3 className={SUBHEAD}>Change password</h3>
      <Field label="Current password" error={problems.current}>
        {input('current', 'current-password')}
      </Field>
      <Field label="New password" help="At least 8 characters." error={problems.next}>
        {input('next', 'new-password')}
      </Field>
      <Field label="Confirm new password" error={problems.confirm}>
        {input('confirm', 'new-password')}
      </Field>
      <div className="flex items-center gap-2">
        <Button type="submit" variant="primary" loading={busy}>
          Change password
        </Button>
        {changed && <output className="text-zinc-600 dark:text-zinc-400">Password changed</output>}
      </div>
      {error && (
        <p role="alert" className="text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
    </form>
  );
}

function ClearThumbnails(): ReactElement {
  const [cleared, setCleared] = useState(false);
  return (
    <div className="space-y-1">
      <h3 className={SUBHEAD}>Thumbnails</h3>
      <div className="flex flex-wrap items-center gap-2">
        <ConfirmAction
          label="Clear thumbnails"
          prompt="Delete every stored thumbnail? Past jobs show none afterwards."
          confirm="Yes, clear"
          onConfirm={async () => {
            setCleared(false);
            await api('/api/thumbs/clear', { method: 'POST' });
            setCleared(true);
          }}
        />
        {cleared && <output className="text-zinc-600 dark:text-zinc-400">Thumbnails cleared</output>}
      </div>
    </div>
  );
}

const goToLogin = (): void => window.location.assign('/login');

/**
 * Account and storage (spec "Settings", group 5): who is signed in, change password, log out
 * everywhere and clear thumbnails, each destructive one behind an inline confirm. `envUser`
 * says the account is the AIM_USERNAME one, whose password the env resets at every start.
 * `onLoggedOut` runs after the sessions are gone (default: go to /login). Under `AIM_AUTH=off`
 * (`authDisabled`) there is no login: one line says so in place of the account and sessions.
 */
export function AccountSection({
  username,
  envUser,
  authDisabled = false,
  onLoggedOut = goToLogin,
}: Readonly<{ username: string; envUser: boolean; authDisabled?: boolean; onLoggedOut?: () => void }>): ReactElement {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
      <h2 id={id} className="font-semibold">
        Account and storage
      </h2>
      {authDisabled ? (
        <p className="text-zinc-600 dark:text-zinc-400">
          Login is disabled (<span className="font-mono">AIM_AUTH=off</span>).
        </p>
      ) : (
        <>
          <p>
            Signed in as <span className="font-semibold">{username}</span>
          </p>
          {envUser && (
            <p className="text-amber-700 dark:text-amber-400">
              This account comes from <span className="font-mono">AIM_USERNAME</span>. A password changed here is reset at
              the next restart.
            </p>
          )}
          <ChangePassword />
          <div className="space-y-1">
            <h3 className={SUBHEAD}>Sessions</h3>
            <ConfirmAction
              label="Log out everywhere"
              prompt="Log out on every device, this one too?"
              confirm="Yes, log out everywhere"
              onConfirm={async () => {
                await api('/api/auth/logout?all=1', { method: 'POST' });
                onLoggedOut();
              }}
            />
          </div>
        </>
      )}
      <ClearThumbnails />
    </section>
  );
}
