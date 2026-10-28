import { redirect } from 'next/navigation.js';
import { connection } from 'next/server.js';
import { LoginForm } from '../../../components/LoginForm.tsx';
import { authDisabled } from '../../../server/env.ts';
import { setupAvailable } from '../../../server/session-rsc.ts';

export default async function LoginPage() {
  await connection(); // never prerendered: whether a user exists is a per-request read
  if (authDisabled()) redirect('/');
  if (await setupAvailable()) redirect('/setup');
  return <LoginForm mode="login" />;
}
