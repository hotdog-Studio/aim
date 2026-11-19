'use client';

import { useId, useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';
import { ApiError, api, errorMessages } from '../../lib/api.ts';
import { passwordProblems } from '../../lib/settings-form.ts';
import type { PasswordForm } from '../../lib/settings-form.ts';
import { Button } from '../ui/Button.tsx';
import { Field } from '../ui/Field.tsx';
import { ERROR, MUTED, WARNING } from '../ui/text.ts';
import { useWindow } from '../WindowContext.tsx';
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
        {changed && <output className={MUTED}>Password changed</output>}
      </div>
      {error && (
        <p role="alert" className={ERROR}>
          {error}
        </p>
      )}
    </form>
  );
}

/**
 * "Browser sign-in", the app window's only account control (design 6.4, D104): the window is signed in with no user, so a
 * browser needs a user name and password made here. The form takes the setup page's fields, rules and messages and posts
 * to the setup route, which accepts the window for that. `onCreated` runs once the user exists (default: reload, so the
 * page is told who it is). A change of the browser password is not offered from the window.
 */
function BrowserSignIn({ username, onCreated }: Readonly<{ username: string | null; onCreated: () => void }>): ReactElement {
  const [form, setForm] = useState({ username: '', password: '', confirm: '' });
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form, value: string): void => setForm((f) => ({ ...f, [key]: value }));

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setError(undefined);
    if (form.password !== form.confirm) {
      setError('Passwords do not match');
      return;
    }
    if (form.password.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }
    setBusy(true);
    try {
      await api('/api/auth/setup', { method: 'POST', json: form });
      onCreated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Cannot reach AIM. Try again.');
      setBusy(false);
    }
  }

  if (username !== null) {
    return (
      <div className="max-w-sm space-y-1">
        <h3 className={SUBHEAD}>Browser sign-in</h3>
        <p>
          Browser sign-in is set up for <span className="font-semibold">{username}</span>. This window needs no password.
        </p>
      </div>
    );
  }
  const input = (key: keyof typeof form, label: string, type: string, autoComplete: string, help?: string): ReactElement => (
    <Field label={label} help={help}>
      <input
        type={type}
        name={key}
        autoComplete={autoComplete}
        required
        className="w-full"
        value={form[key]}
        onChange={(e) => set(key, e.target.value)}
      />
    </Field>
  );
  return (
    <form onSubmit={(e) => void submit(e)} className="max-w-sm space-y-2">
      <h3 className={SUBHEAD}>Browser sign-in</h3>
      <p className={MUTED}>
        This window is signed in already. To open AIM in a browser, set the user name and password it signs in with.
      </p>
      {input('username', 'Username', 'text', 'username')}
      {input('password', 'Password', 'password', 'new-password', 'At least 8 characters.')}
      {input('confirm', 'Confirm password', 'password', 'new-password')}
      {error && (
        <p role="alert" className={ERROR}>
          {error}
        </p>
      )}
      <Button type="submit" variant="primary" loading={busy}>
        Create browser sign-in
      </Button>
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
        {cleared && <output className={MUTED}>Thumbnails cleared</output>}
      </div>
    </div>
  );
}

/** The signed-in user's part of the section (a browser, or a login that exists): who it is, change password, log out everywhere. */
function SignedInAccount({
  username,
  envUser,
  onLoggedOut,
}: Readonly<{ username: string; envUser: boolean; onLoggedOut: () => void }>): ReactElement {
  return (
    <>
      <p>
        Signed in as <span className="font-semibold">{username}</span>
      </p>
      {envUser && (
        <p className={WARNING}>
          This account comes from <span className="font-mono">AIM_USERNAME</span>. A password changed here is reset at the
          next restart.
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
  );
}

const goToLogin = (): void => window.location.assign('/login');
const reloadPage = (): void => window.location.reload();

/**
 * Account and storage (spec "Settings", group 5): who is signed in, change password, log out
 * everywhere and clear thumbnails, each destructive one behind an inline confirm. `envUser`
 * says the account is the AIM_USERNAME one, whose password the env resets at every start.
 * `onLoggedOut` runs after the sessions are gone (default: go to /login). In the app window (design 6.4, D104; the page's
 * `WindowContext`) there is no user, so "Browser sign-in" stands in for all of that, and `onCreated` runs after its first
 * user is made (default: reload). Under `AIM_AUTH=off`
 * (`authDisabled`) there is no login: one line says so in place of the account and sessions.
 */
export function AccountSection({
  username,
  envUser,
  authDisabled = false,
  onLoggedOut = goToLogin,
  onCreated = reloadPage,
}: Readonly<{
  username: string;
  envUser: boolean;
  authDisabled?: boolean;
  onLoggedOut?: () => void;
  onCreated?: () => void;
}>): ReactElement {
  const id = useId();
  const inWindow = useWindow();
  const windowSignIn = inWindow ? <BrowserSignIn username={inWindow.browserUsername} onCreated={onCreated} /> : null;
  return (
    <section aria-labelledby={id} className="space-y-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
      <h2 id={id} className="font-semibold">
        Account and storage
      </h2>
      {authDisabled ? (
        <p className={MUTED}>
          Login is disabled (<span className="font-mono">AIM_AUTH=off</span>).
        </p>
      ) : (
        (windowSignIn ?? <SignedInAccount username={username} envUser={envUser} onLoggedOut={onLoggedOut} />)
      )}
      <ClearThumbnails />
    </section>
  );
}
