import type { ComponentPropsWithRef, ReactElement, ReactNode } from 'react';
import { buttonClasses } from './Button.tsx';

/** A <button>'s own props bar the ones this sets; `label` is the name. */
export type IconButtonProps = {
  /** The accessible name, as text: it is read by a screen reader and found by `cy.contains`. */
  label: string;
  /** The tooltip; the label when left out. */
  title?: string;
  loading?: boolean;
  /** The glyph: an `aria-hidden` <svg>. */
  children: ReactNode;
} & Omit<ComponentPropsWithRef<'button'>, 'title' | 'children' | 'aria-label'>;

/**
 * A Button's look as a 24 px square around a glyph. Its name is visually hidden text beside the
 * glyph (never an `aria-label` alone) and also its `title`; `loading` disables it and marks it busy,
 * as Button does.
 */
export function IconButton({
  label,
  title,
  loading = false,
  type = 'button',
  disabled,
  className,
  children,
  ...rest
}: Readonly<IconButtonProps>): ReactElement {
  return (
    <button
      {...rest}
      type={type}
      title={title ?? label}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={buttonClasses('default', 'icon', className)}
    >
      {children}
      <span className="sr-only">{label}</span>
    </button>
  );
}
