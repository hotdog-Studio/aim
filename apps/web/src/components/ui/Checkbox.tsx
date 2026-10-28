import { useId } from 'react';
import type { ReactElement } from 'react';

/**
 * A checkbox with its label beside it, and optional help and a validation error under it,
 * both describing the box (as Field does for its control).
 */
export function Checkbox({
  label,
  checked,
  onChange,
  help,
  error,
}: Readonly<{
  label: string;
  checked: boolean;
  onChange(checked: boolean): void;
  help?: string;
  error?: string;
}>): ReactElement {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div>
      <label className="flex items-center gap-1.5">
        <input
          type="checkbox"
          checked={checked}
          aria-describedby={describedBy}
          aria-invalid={errorId ? true : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{label}</span>
      </label>
      {help && (
        <p id={helpId} className="mt-0.5 ml-5 text-xs text-zinc-500">
          {help}
        </p>
      )}
      {error && (
        <p id={errorId} className="mt-0.5 ml-5 text-xs text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
