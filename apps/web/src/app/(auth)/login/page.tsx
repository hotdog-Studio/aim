import type { Metadata } from 'next';
import { redirect } from 'next/navigation.js';
import { connection } from 'next/server.js';
import { LoginForm } from '../../../components/LoginForm.tsx';
import { authDisabled } from '../../../server/env.ts';
import { isWindowRequest, setupAvailable } from '../../../server/session-rsc.ts';

export const metadata: Metadata = { title: 'Sign in' };

export default async function LoginPage() {
  await connection(); // never prerendered: whether a user exists is a per-request read
  if (authDisabled() || (await isWindowRequest())) redirect('/');
  if (await setupAvailable()) redirect('/setup');
  return <LoginForm mode="login" />;
}
