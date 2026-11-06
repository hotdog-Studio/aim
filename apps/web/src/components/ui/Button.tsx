import type { ComponentPropsWithRef, ReactElement } from 'react';

type Variant = 'primary' | 'default' | 'danger';
type Size = 'sm' | 'md';

/** A <button>'s own props, `ref` among them (to move the focus to it), and the look. */
export type ButtonProps = { variant?: Variant; size?: Size; loading?: boolean } & ComponentPropsWithRef<'button'>;

const BASE =
  'inline-flex items-center gap-1 rounded-sm border cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ' +
  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600';

const VARIANTS: Record<Variant, string> = {
  default:
    'border-zinc-300 bg-white text-zinc-900 enabled:hover:bg-zinc-100 ' +
    'dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:enabled:hover:bg-zinc-800',
  // Blue-700 hovered in both schemes: white on dark mode's blue-500 was 3.8:1.
  primary: 'border-blue-700 bg-blue-600 text-white enabled:hover:bg-blue-700 dark:border-blue-500',
  danger:
    'border-zinc-300 bg-white text-red-700 enabled:hover:bg-red-50 ' +
    'dark:border-zinc-700 dark:bg-zinc-900 dark:text-red-400 dark:enabled:hover:bg-red-950',
};

const SIZES: Record<Size, string> = {
  sm: 'px-1.5 text-xs leading-5',
  md: 'px-2.5 py-0.5',
};

/** A square of 24 px (WCAG 2.5.8), the glyph centred in it. */
const ICON_SIZE = 'size-6 justify-center p-0.5';

/** The classes of a Button, for what wears its look without being one (IconButton). */
export function buttonClasses(variant: Variant, size: Size | 'icon', className?: string): string {
  return [BASE, VARIANTS[variant], size === 'icon' ? ICON_SIZE : SIZES[size], className].filter(Boolean).join(' ');
}

/** Small and bordered; `type` defaults to "button" so only an explicit submit submits a form. */
export function Button({
  variant = 'default',
  size = 'md',
  loading = false,
  type = 'button',
  disabled,
  className,
  children,
  ...rest
}: Readonly<ButtonProps>): ReactElement {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={buttonClasses(variant, size, className)}
    >
      {children}
      {loading && <span aria-hidden="true">…</span>}
    </button>
  );
}
