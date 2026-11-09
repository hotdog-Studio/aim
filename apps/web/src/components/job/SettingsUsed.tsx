import type { ReactElement } from 'react';
import { Table } from '../ui/Table.tsx';
import { MUTED } from '../ui/text.ts';

/** A string this short can sit in a comma-separated line; a longer one would make the line read like a paragraph. */
const SHORT_ITEM = 40;

/** A non-empty list of short strings (extensions, inbox events): one wrapped, comma-separated line. */
function shortStrings(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.every((item) => typeof item === 'string' && item.length <= SHORT_ITEM) ? value.join(', ') : undefined;
}

/**
 * A setting's value as stored: text as is, a list of short strings as a line, an object or any other
 * list as an indented block that wraps (so a long path or URL never widens the table), and a number,
 * a boolean or null as they are.
 */
function Value({ value }: Readonly<{ value: unknown }>): ReactElement {
  if (typeof value === 'string') return <>{value}</>;
  const line = shortStrings(value);
  if (line !== undefined) return <>{line}</>;
  if (typeof value === 'object' && value !== null) {
    return <pre className="m-0 font-mono break-words whitespace-pre-wrap [word-break:normal]">{JSON.stringify(value, null, 2)}</pre>;
  }
  return <>{JSON.stringify(value) ?? ''}</>;
}

/**
 * The settings the job ran with, from its snapshot: one row per top-level key. The worker
 * masked the secrets when it stored the snapshot, so it is shown exactly as stored.
 */
export function SettingsUsed({ snapshot }: Readonly<{ snapshot: Record<string, unknown> | null }>): ReactElement {
  return (
    <section className="mb-4">
      <h2 className="mb-1 font-semibold">Settings used</h2>
      {snapshot === null ? (
        <p className={MUTED}>No settings snapshot</p>
      ) : (
        <Table label="Settings used">
          <thead>
            <tr>
              <th>Setting</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(snapshot).map(([key, value]) => (
              <tr key={key} className="align-top">
                <td className="font-mono whitespace-nowrap">{key}</td>
                <td className="font-mono break-all"><Value value={value} /></td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}
