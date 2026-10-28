import { useState } from 'react';
import type { ReactElement } from 'react';
import type { TestResult } from '@aim/core/plugins';
import { errorMessages } from '../../lib/api.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';

/**
 * Runs a plugin's test and shows the last result inline: `ok` or `failed` with the message, and
 * a warning under it in amber. A refused or unanswered test is shown as a failure.
 */
export function TestButton({ run, label = 'Test' }: Readonly<{ run(): Promise<TestResult>; label?: string }>): ReactElement {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult>();

  async function test(): Promise<void> {
    setBusy(true);
    setResult(undefined);
    try {
      setResult(await run());
    } catch (err) {
      setResult({ ok: false, message: errorMessages(err).join(' ') });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <Button size="sm" loading={busy} onClick={() => void test()}>
        {label}
      </Button>
      {result && (
        <output className="flex items-center gap-1">
          <Badge tone={result.ok ? 'ok' : 'fail'}>{result.ok ? 'ok' : 'failed'}</Badge>
          <span>{result.message}</span>
        </output>
      )}
      {result?.warning && <p className="w-full text-amber-700 dark:text-amber-400">{result.warning}</p>}
    </div>
  );
}
