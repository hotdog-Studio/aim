import { useId } from 'react';
import type { ReactElement } from 'react';
import { FIELD_ERROR, HINT } from './text.ts';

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
        <p id={helpId} className={`mt-0.5 ml-5 ${HINT}`}>
          {help}
        </p>
      )}
      {error && (
        <p id={errorId} className={`ml-5 ${FIELD_ERROR}`}>
          {error}
        </p>
      )}
    </div>
  );
}
