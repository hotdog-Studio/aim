import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { SkipLink } from '../components/SkipLink.tsx';
import { HEAD_SCRIPT } from '../lib/theme.ts';
import './globals.css';

// Each page names itself first: "Jobs · AIM" (WCAG 2.4.2).
export const metadata: Metadata = { title: { default: 'AIM', template: '%s · AIM' } };

// Dark mode follows the OS (prefers-color-scheme) unless the theme toggle under the top bar says
// otherwise, remembered per browser: globals.css's `dark:` variant reads <html data-theme>, which
// HEAD_SCRIPT sets from localStorage before the first paint (hence suppressHydrationWarning on
// <html>: React finds the attribute it did not render). The script opens <body> (after only Next's
// empty hidden metadata <div>) and runs as the parser reaches it, before any content exists to
// paint. Not in <head>: React hydrates a <head> child by position from <head>'s first node, and
// the text node Cypress's proxy writes there (`<head> <script…>`) failed every e2e page with React
// #418; Cypress leaves <body> alone on a page with a <head>. Then every page starts with the skip
// link, the first thing Tab reaches, to its <main id="main">.
export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="bg-white text-[14px] text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
        <script dangerouslySetInnerHTML={{ __html: HEAD_SCRIPT }} />
        <SkipLink />
        {children}
      </body>
    </html>
  );
}
