'use client';

import { useEffect } from 'react';
import { useEventHub } from '../hooks/EventsProvider.tsx';
import { useDesktop } from '../hooks/useDesktop.ts';
import { api } from '../lib/api.ts';
import { connectDesktop } from '../lib/desktop-feed.ts';
import { clickedEntry, withoutClickedEntry } from '../lib/desktop-read.ts';

/**
 * Tells the desktop app's shell what is going on (design 6.6, D109): the unread count (what the tab's icon reads), each new notification, a device
 * being plugged in, and what AIM is doing. The shell turns them into a system notification while the window is hidden or not in front, the tray's
 * unread icon, the window opening on a card, and the tray menu's status line. It reads only the tab's one event stream, which the layout's
 * `EventsProvider` already has, and renders nothing. In a browser, and on a page the shell gave no bridge, there is no `window.aimDesktop`: it
 * subscribes to nothing and does nothing at all.
 *
 * A click on a notification opens the page with the entry's id in the address (`desktop-read.ts`): in the app's window, where there is a bridge,
 * this marks that one entry read and takes the word out of the address, so a reload or a copied address carries nothing. Without the bridge (a browser,
 * a link from another site) the address is left alone and nothing is marked. A refused mark changes nothing the person sees.
 */
export function DesktopBridge(): null {
  const bridge = useDesktop();
  const hub = useEventHub();
  useEffect(() => connectDesktop(hub, bridge), [bridge, hub]);
  useEffect(() => {
    if (bridge === undefined) return;
    const { pathname, search, hash } = window.location;
    const cleaned = withoutClickedEntry({ pathname, search, hash });
    if (cleaned === undefined) return;
    // No state is passed: Next's patched `replaceState` copies its own into the entry and tells the router the new address. A call that carries
    // the router's state (`window.history.state` has `__NA`) goes straight to the browser, so the router keeps `?aim_read` and writes it back at the next refresh.
    window.history.replaceState(null, '', cleaned);
    const id = clickedEntry(search);
    if (id !== undefined) {
      api('/api/notifications/read', { method: 'POST', json: { ids: [id] }, keepalive: true }).catch(() => undefined);
    }
  }, [bridge]);
  return null;
}
