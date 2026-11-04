import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

// Each page names itself first: "Jobs · AIM" (WCAG 2.4.2).
export const metadata: Metadata = { title: { default: 'AIM', template: '%s · AIM' } };

/** Hidden until it has the focus, then in the top left corner over the page. */
const SKIP_LINK =
  'sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-10 focus:rounded-sm focus:border ' +
  'focus:border-zinc-300 focus:bg-white focus:px-2 focus:py-1 dark:focus:border-zinc-700 dark:focus:bg-zinc-950';

// Dark mode is Tailwind's default `dark:` variant, which follows prefers-color-scheme. Every page
// starts with the skip link, the first thing Tab reaches, to its <main id="main">.
export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body className="bg-white text-[14px] text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
        <a href="#main" className={SKIP_LINK}>
          Skip to content
        </a>
        {children}
      </body>
    </html>
  );
}
