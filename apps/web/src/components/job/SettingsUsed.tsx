import type { ReactElement } from 'react';
import { Table } from '../ui/Table.tsx';
import { MUTED } from '../ui/text.ts';

/** A setting's value as stored: text as is, anything else as compact JSON. */
function valueText(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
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
                <td className="font-mono break-all">{valueText(value)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}
