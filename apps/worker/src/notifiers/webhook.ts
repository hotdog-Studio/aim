import { z } from 'zod';
import type { Notifier, NotifierType, NotifyMessage, TestResult } from '@aim/core/plugins';
import { HeaderRecordSchema, sendJson, sendTest } from './http.ts';

export const WebhookConfigSchema = z.object({
  url: z.url({ protocol: /^https?$/ }),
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
class WebhookNotifier implements Notifier {
  private readonly cfg: WebhookConfig;

  constructor(cfg: WebhookConfig) {
    this.cfg = cfg;
  }

  validate(): Promise<string[]> {
    return Promise.resolve([]);
  }

  test(): Promise<TestResult> {
    return sendTest((msg) => this.send(msg));
  }

  async send(msg: NotifyMessage): Promise<void> {
    // The emit points strip settings_snapshot from an event's job, so the raw body cannot leak it.
    const body = this.cfg.raw_json ? msg.event : summaryOf(msg);
    await sendJson(this.cfg.url, body, { method: this.cfg.method, headers: this.cfg.headers });
  }
}

export const webhookNotifier: NotifierType<typeof WebhookConfigSchema> = {
  pluginKind: 'notifier',
  typeId: 'webhook',
  displayName: 'Webhook',
  config: WebhookConfigSchema,
  create: (_instanceId, config) => new WebhookNotifier(config),
};
