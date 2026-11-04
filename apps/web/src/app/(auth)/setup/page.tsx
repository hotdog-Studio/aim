import type { Metadata } from 'next';
import { redirect } from 'next/navigation.js';
import { connection } from 'next/server.js';
import { LoginForm } from '../../../components/LoginForm.tsx';
import { authDisabled } from '../../../server/env.ts';
import { setupAvailable } from '../../../server/session-rsc.ts';

export const metadata: Metadata = { title: 'Create the first user' };

// Reachable only while no user exists; afterwards it disables itself.
export default async function SetupPage() {
  await connection(); // never prerendered: whether a user exists is a per-request read
  if (authDisabled()) redirect('/');
  if (!(await setupAvailable())) redirect('/login');
  return <LoginForm mode="setup" />;
}
