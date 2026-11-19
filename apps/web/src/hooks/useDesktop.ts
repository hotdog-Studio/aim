import { useSyncExternalStore } from 'react';
import { aimDesktop } from '../lib/desktop.ts';
import type { AimDesktop } from '../lib/desktop.ts';

const never = (): (() => void) => () => undefined;
const onServer = (): undefined => undefined;

/**
 * The app's bridge, or `undefined` in a browser (design 6.5). The server renders, and the first render in the browser hydrates, as
 * though there were none; the window's own page then renders again with the bridge. So the markup the server sent always matches
 * the first one, and a field that differs in the app never causes a hydration mismatch.
 */
export function useDesktop(): AimDesktop | undefined {
  return useSyncExternalStore(never, aimDesktop, onServer);
}
