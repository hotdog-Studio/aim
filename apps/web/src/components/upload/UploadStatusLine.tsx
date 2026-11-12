'use client';

import type { ReactElement } from 'react';
import { formatRate } from '../../lib/format.ts';
import type { EnginePhase, EngineState } from '../../lib/upload/engine.ts';
import { Link } from '../ui/Link.ts';
import { useUpload } from './UploadProvider.tsx';

/** The phases in which this browser has an upload under way. */
const UPLOADING = new Set<EnginePhase>(['queued', 'receiving', 'paused', 'finishing']);

/** `Uploading · 118/203 · 4.2 MB/s`, or `Uploading · paused`; the rate alone is marked volatile for the showcase (SH-15). */
export function UploadProgress({ state }: Readonly<{ state: EngineState }>): ReactElement {
  if (state.phase === 'paused') return <>Uploading · paused</>;
  return (
    <>
      {'Uploading · '}
      <span data-volatile>{state.filesDone}</span>
      {`/${state.check?.send.length ?? 0} · `}
      <span data-volatile>{formatRate(state.rateBps)}</span>
    </>
  );
}

/**
 * One mono line under the top bar on every page while this browser uploads (R248f), linking to the
 * Dashboard where the panel and the job's row are; nothing otherwise.
 */
export function UploadStatusLine(): ReactElement | null {
  const { state } = useUpload();
  if (state.jobId === undefined || !UPLOADING.has(state.phase)) return null;
  return (
    <p className="py-1 font-mono text-xs">
      <Link href="/">
        <UploadProgress state={state} />
      </Link>
    </p>
  );
}
