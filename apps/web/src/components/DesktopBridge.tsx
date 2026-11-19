'use client';

import { useEffect } from 'react';
import { useEventHub } from '../hooks/EventsProvider.tsx';
import { useDesktop } from '../hooks/useDesktop.ts';
import { connectDesktop } from '../lib/desktop-feed.ts';

/**
 * Tells the desktop app's shell what is going on (design 6.6, D109): the unread count (what the tab's icon reads), each new notification, a device
 * being plugged in, and what AIM is doing. The shell turns them into a system notification while the window is hidden or not in front, the tray's
 * unread icon, the window opening on a card, and the tray menu's status line. It reads only the tab's one event stream, which the layout's
 * `EventsProvider` already has, and renders nothing. In a browser, and on a page the shell gave no bridge, there is no `window.aimDesktop`: it
 * subscribes to nothing and does nothing at all.
 */
export function DesktopBridge(): null {
  const bridge = useDesktop();
  const hub = useEventHub();
  useEffect(() => connectDesktop(hub, bridge), [bridge, hub]);
  return null;
}
