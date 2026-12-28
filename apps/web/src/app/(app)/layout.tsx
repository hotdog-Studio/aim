import { connection } from 'next/server.js';
import type { ReactNode } from 'react';
import { DesktopBridge } from '../../components/DesktopBridge.tsx';
import { PageColumn } from '../../components/PageColumn.tsx';
import { TabIcon } from '../../components/TabIcon.tsx';
import { ThemeToggle } from '../../components/ThemeToggle.tsx';
import { Toasts } from '../../components/Toasts.tsx';
import { TopBar } from '../../components/TopBar.tsx';
import { WindowProvider } from '../../components/WindowContext.tsx';
import { VersionFooter } from '../../components/VersionFooter.tsx';
import { UploadProvider } from '../../components/upload/UploadProvider.tsx';
import { UploadStatusLine } from '../../components/upload/UploadStatusLine.tsx';
import { EventsProvider } from '../../hooks/EventsProvider.tsx';
import { browserUsername } from '../../server/auth.ts';
import { getDb } from '../../server/db.ts';
import { authDisabled } from '../../server/env.ts';
import { unreadNotifications } from '../../server/queries.ts';
import { requireSessionRSC } from '../../server/session-rsc.ts';

/**
 * Every signed-in screen: the session gate (redirects to /setup or /login), the CSRF token
 * for `api()`, the top bar with the theme toggle under its line on the right. The gate covers this
 * layout only: a page that reads data still looks the session up itself, since a layout does
 * not stop its children rendering. The uploader lives here, around the top bar and the pages, so
 * moving between pages never interrupts an upload; its status line sits under the top bar.
 * The tab's one event stream lives here too: the provider gets the unread count read now, so
 * the first render has it, and every page and the bell read the same stream. The toasts and the tab
 * icon's red dot read it too, and so does the desktop app's bridge, which passes the unread count, the new notifications, a device being plugged in
 * and the activity to the app's shell (it renders nothing, and does nothing in a browser); the toast region is fixed-positioned, so it comes last. A muted
 * `v<version>` closes the page when the build carries one.
 */
export default async function AppLayout({ children }: Readonly<{ children: ReactNode }>) {
  await connection(); // never prerendered: sessions live in SQLite
  const session = await requireSessionRSC();
  const unread = unreadNotifications(getDb());
  // The app window is signed in with no user: the top bar names none, and the Account section offers
  // the browser sign-in instead, so it is told which user a browser signs in as (none yet, or the first one's name).
  const inWindow = session.desktop === true;
  return (
    <PageColumn>
      {/* React hoists this into <head>; under AIM_AUTH=off the token is 'off' and api() still sends it. */}
      <meta name="aim-csrf" content={session.csrf} />
      <EventsProvider initialUnread={unread}>
        <UploadProvider>
          <TopBar username={inWindow ? null : session.user.username} loginDisabled={authDisabled()}>
            <ThemeToggle />
          </TopBar>
          <UploadStatusLine />
          <main id="main" className="py-4">
            <WindowProvider browserUsername={inWindow ? browserUsername(getDb()) : undefined}>{children}</WindowProvider>
          </main>
          {/* Inlined at build time; "dev" or none shows no footer. */}
          <VersionFooter version={process.env.NEXT_PUBLIC_APP_VERSION} />
        </UploadProvider>
        <Toasts />
        <TabIcon />
        <DesktopBridge />
      </EventsProvider>
    </PageColumn>
  );
}
