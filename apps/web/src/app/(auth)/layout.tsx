import type { ReactNode } from 'react';

// /login and /setup: one narrow centred card, outside the session gate (no TopBar, no CSRF meta).
export default function AuthLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <main id="main" className="mx-auto max-w-sm px-4 pt-16">
      <p className="mb-2 font-bold">AIM</p>
      {children}
    </main>
  );
}
