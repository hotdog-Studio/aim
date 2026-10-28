import type { ReactElement, ReactNode } from 'react';

/** A label above its control, with optional help and a validation error under it. */
export function Field({
  label,
  help,
  error,
  children,
}: Readonly<{
  label: string;
  help?: string;
  error?: string;
  children: ReactNode;
}>): ReactElement {
  return (
    <div>
      <label className="block">
        <span className="mb-0.5 block text-zinc-600 dark:text-zinc-400">{label}</span>
        {children}
      </label>
      {help && <p className="mt-0.5 text-xs text-zinc-500">{help}</p>}
      {error && <p className="mt-0.5 text-xs text-red-700 dark:text-red-400">{error}</p>}
    </div>
  );
}
