import type { ReactNode } from 'react';

// A whole string of its own: Tailwind reads class names out of the source text, and one written
// against a `${…}` would be read together with it.
const COLUMN = 'px-4 2xl:mx-auto 2xl:max-w-5xl';

/**
 * The column every signed-in page sits in. Below Tailwind's `2xl` breakpoint (1536 px) it fills
 * the window with 16 px either side, so a 1280 px screen has no wide margins; from 1536 px it is
 * a centred column of at most 1024 px (992 px for the content).
 */
export function PageColumn({ children, className }: Readonly<{ children: ReactNode; className?: string }>) {
  const classes = className ? `${COLUMN} ${className}` : COLUMN;
  return <div className={classes}>{children}</div>;
}
