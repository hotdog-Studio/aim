import { cloneElement, isValidElement, useId } from 'react';
import type { AriaAttributes, ReactElement, ReactNode } from 'react';
import { FIELD_ERROR, HINT, MUTED } from './text.ts';

/**
 * A label above its control, with optional help and a validation error under it. When the
 * control is a single element it is described by both (`aria-describedby`, after any
 * description of its own) and marked `aria-invalid` while there is an error (R84); several
 * children are left as they are.
 */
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
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  let control = children;
  if ((helpId || errorId) && isValidElement<AriaAttributes>(children)) {
    const describedBy = [children.props['aria-describedby'], helpId, errorId].filter(Boolean).join(' ');
    control = cloneElement(children, {
      'aria-describedby': describedBy,
      ...(errorId ? { 'aria-invalid': true } : {}),
    });
  }
  return (
    <div>
      <label className="block">
        <span className={`mb-0.5 block ${MUTED}`}>{label}</span>
        {control}
      </label>
      {help && (
        <p id={helpId} className={`mt-0.5 ${HINT}`}>
          {help}
        </p>
      )}
      {error && (
        <p id={errorId} className={FIELD_ERROR}>
          {error}
        </p>
      )}
    </div>
  );
}
