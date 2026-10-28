'use client';

import { useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';
import { ApiError, api } from '../lib/api.ts';
import { Button } from './ui/Button.tsx';
import { Field } from './ui/Field.tsx';

type Mode = 'login' | 'setup';

const COPY = {
  login: { title: 'Sign in', submit: 'Sign in', endpoint: '/api/auth/login' },
  setup: { title: 'Create the first user', submit: 'Create account', endpoint: '/api/auth/setup' },
} as const;

/**
 * Login, or first-run setup (a confirm field instead of "Remember me": the setup session is always short).
 * Every server error, the 429 rate-limit message included, shows inline under the form.
 */
export function LoginForm({ mode }: Readonly<{ mode: Mode }>): ReactElement {
  const setup = mode === 'setup';
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function submit(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (setup && password !== confirm) {
      setError('Passwords do not match');
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await api(COPY[mode].endpoint, {
        method: 'POST',
        json: setup ? { username, password, confirm } : { username, password, remember },
      });
      // A full load, so the next page renders with the new session's cookie and CSRF token.
      window.location.assign('/');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Cannot reach AIM. Try again.');
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        void submit(e);
      }}
      className="space-y-3 rounded-sm border border-zinc-300 p-4 dark:border-zinc-700"
    >
      <h1 className="font-semibold">{COPY[mode].title}</h1>
      <Field label="Username">
        <input
          name="username"
          autoComplete="username"
          required
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          className="w-full"
        />
      </Field>
      <Field label="Password">
        <input
          type="password"
          name="password"
          autoComplete={setup ? 'new-password' : 'current-password'}
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full"
        />
      </Field>
      {setup ? (
        <Field label="Confirm password">
          <input
            type="password"
            name="confirm"
            autoComplete="new-password"
            required
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className="w-full"
          />
        </Field>
      ) : (
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            name="remember"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          <span>Remember me</span>
        </label>
      )}
      {error && (
        <p role="alert" className="text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
      <Button type="submit" variant="primary" loading={busy}>
        {COPY[mode].submit}
      </Button>
    </form>
  );
}
