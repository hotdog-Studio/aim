import { useCallback, useEffect, useRef } from 'react';

/**
 * Runs `read` when the part appears, and again each time the window is shown or comes back to the front (its focus, or the page becoming visible): what the shell holds may have
 * changed meanwhile, which only a read finds. The window's focus and the page's visibility often come together, and one read answers both: a wake-up while a read is still in flight
 * starts none. `read` must not reject.
 */
export function useWakeRead(read: () => Promise<void>): void {
  /** The wake-up read in flight. */
  const waking = useRef(false);
  const wake = useCallback(async (): Promise<void> => {
    if (waking.current) return;
    waking.current = true;
    try {
      await read();
    } finally {
      waking.current = false;
    }
  }, [read]);

  useEffect(() => {
    void read();
    const again = (): void => {
      if (document.visibilityState === 'visible') void wake();
    };
    globalThis.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      globalThis.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [read, wake]);
}
