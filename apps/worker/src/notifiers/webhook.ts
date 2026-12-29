import { z } from 'zod';
import type { NotifyMessage } from '@aim/core/plugins';
import { httpUrl } from '../http-url.ts';
import { HeaderRecordSchema, httpNotifier, sendJson } from './http.ts';

export const WebhookConfigSchema = z.object({
  url: httpUrl().meta({ title: 'URL', omit_from_file: true }),
  method: z.enum(['POST', 'PUT']).default('POST'),
  headers: HeaderRecordSchema.default({}).meta({ secret: true }),
  raw_json: z.boolean().default(false),
});
export type WebhookConfig = z.infer<typeof WebhookConfigSchema>;

/** The default body: the rendered message, the event's name, the job link and the job's counts. */
function summaryOf(msg: NotifyMessage): Record<string, unknown> {
  const { job } = msg.event;
  return {
    title: msg.title,
    body: msg.body,
    event: msg.event.name,
    job_url: msg.url ?? null,
    job:
      job === undefined
        ? null
        : { id: job.id, status: job.status, files_done: job.files_done, files_failed: job.files_failed },
  };
}

/** Sends JSON to any URL: the summary, or with `raw_json` the event itself. */
async function post(cfg: WebhookConfig, msg: NotifyMessage): Promise<void> {
  // The emit points strip settings_snapshot from an event's job, so the raw body cannot leak it.
  const body = cfg.raw_json ? msg.event : summaryOf(msg);
  await sendJson(cfg.url, body, { method: cfg.method, headers: cfg.headers });
}

export const webhookNotifier = httpNotifier({
  typeId: 'webhook',
  displayName: 'Webhook',
  config: WebhookConfigSchema,
  send: post,
});
