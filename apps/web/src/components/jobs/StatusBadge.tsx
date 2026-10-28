import type { ReactElement } from 'react';
import type { JobStatus } from '@aim/core/events';
import { Badge } from '../ui/Badge.tsx';
import type { Tone } from '../ui/Badge.tsx';

const TONES: Record<JobStatus, Tone> = {
  success: 'ok',
  partial: 'warn',
  failed: 'fail',
  cancelled: 'muted',
  running: 'info',
  queued: 'info',
};

const isJobStatus = (s: string): s is JobStatus => Object.hasOwn(TONES, s);

/**
 * A job's status as a badge: success ok · partial warn · failed fail · cancelled muted ·
 * running and queued info. Takes a `JobStatus` or the raw `jobs.status` column (nullable
 * text); an unknown value shows as is, muted.
 */
export function StatusBadge({ status }: Readonly<{ status: string | null }>): ReactElement {
  const text = status ?? 'unknown';
  return <Badge tone={isJobStatus(text) ? TONES[text] : 'muted'}>{text}</Badge>;
}
