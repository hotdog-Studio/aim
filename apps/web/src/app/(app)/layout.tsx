import { connection } from 'next/server.js';
import type { ReactNode } from 'react';
import { ThemeToggle } from '../../components/ThemeToggle.tsx';
import { TopBar } from '../../components/TopBar.tsx';
import { UploadProvider } from '../../components/upload/UploadProvider.tsx';
import { UploadStatusLine } from '../../components/upload/UploadStatusLine.tsx';
import { authDisabled } from '../../server/env.ts';
import { requireSessionRSC } from '../../server/session-rsc.ts';

/**
 * Every signed-in screen: the session gate (redirects to /setup or /login), the CSRF token
 * for `api()`, the top bar with the theme toggle under its line on the right. The gate covers this
 * layout only: a page that reads data still looks the session up itself, since a layout does
 * not stop its children rendering. The uploader lives here, around the top bar and the pages, so
 * moving between pages never interrupts an upload (R237); its status line sits under the top bar.
 */
export default async function AppLayout({ children }: Readonly<{ children: ReactNode }>) {
  await connection(); // never prerendered: sessions live in SQLite
  const session = await requireSessionRSC();
  return (
    <div className="mx-auto max-w-5xl px-4">
      {/* React hoists this into <head>; under AIM_AUTH=off the token is 'off' and api() still sends it. */}
      <meta name="aim-csrf" content={session.csrf} />
      <UploadProvider>
        <TopBar username={session.user.username} loginDisabled={authDisabled()}>
          <ThemeToggle />
        </TopBar>
        <UploadStatusLine />
        <main id="main" className="py-4">
          {children}
        </main>
      </UploadProvider>
    </div>
  );
}
