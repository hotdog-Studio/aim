'use client';

import { useEffect, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';

/**
 * A block that takes the focus when it appears. A step of a window replaces the control that had the focus (the button that was
 * pressed goes with the step it belonged to), and a line that says what came of it takes the focus instead, as a deleted card's line
 * does; `role="alert"` has a screen reader read it out.
 */
export function FocusedLine({ role, className, children }: Readonly<{ role?: 'alert'; className?: string; children: ReactNode }>): ReactElement {
  const line = useRef<HTMLDivElement>(null);
  useEffect(() => line.current?.focus(), []);
  return (
    <div ref={line} tabIndex={-1} role={role} className={className}>
      {children}
    </div>
  );
}

/** The same for a short status line, which an `<output>` announces. */
export function FocusedStatus({ className, children }: Readonly<{ className?: string; children: ReactNode }>): ReactElement {
  const line = useRef<HTMLOutputElement>(null);
  useEffect(() => line.current?.focus(), []);
  return (
    <output ref={line} tabIndex={-1} className={className}>
      {children}
    </output>
  );
}
