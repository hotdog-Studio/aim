import type { JobRow, VolumeRow } from './db/schema.ts';

export const NOTIFY_EVENTS = ['job.finished', 'job.problem', 'card.removable', 'card.detected', 'system.error'] as const;
export type NotifyEventName = (typeof NOTIFY_EVENTS)[number];
export const DEFAULT_EVENTS: NotifyEventName[] = ['job.finished', 'job.problem', 'system.error'];
export const DEFAULT_TITLE = 'AIM: {card} imported';
export const DEFAULT_BODY = '{files_done} files ({size}) in {duration}. {files_failed} failed.';
export interface NotifyEvent { name: NotifyEventName; at: string; job?: JobRow; volume?: VolumeRow; message?: string }
