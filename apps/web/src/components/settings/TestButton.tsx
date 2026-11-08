import { useState } from 'react';
import type { ReactElement } from 'react';
import type { TestResult } from '@aim/core/plugins';
import { errorMessages } from '../../lib/api.ts';
import { sameJson } from '../../lib/json.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { WARNING } from '../ui/text.ts';

/**
 * Runs a plugin's test and shows the last result inline: `ok` or `failed` with the message, and
 * a warning under it in amber. A refused or unanswered test is shown as a failure. `subject` is
 * what the test ran on (the instance's config): the result shows only while it is unchanged, so
 * an edit since never sits beside a result that is not about it. `onResult` is handed every answer as it arrives (a refused or
 * unanswered test as the failure shown), for a form that uses what the test fetched, such as `options` (R597).
 */
export function TestButton({
  run,
  label = 'Test',
  subject,
  onResult,
}: Readonly<{ run(): Promise<TestResult>; label?: string; subject?: unknown; onResult?(result: TestResult): void }>): ReactElement {
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<{ of: unknown; result: TestResult }>();

  async function test(): Promise<void> {
    const of = subject;
    setBusy(true);
    setLast(undefined);
    let result: TestResult;
    try {
      result = await run();
    } catch (err) {
      result = { ok: false, message: errorMessages(err).join(' ') };
    }
    setLast({ of, result });
    setBusy(false);
    onResult?.(result);
  }

  const result = last !== undefined && sameJson(last.of, subject) ? last.result : undefined;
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
      {result?.warning && <p className={`w-full ${WARNING}`}>{result.warning}</p>}
    </div>
  );
}
