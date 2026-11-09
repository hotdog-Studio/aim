import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { ExportContext, Exporter, ExporterType, FileResult, MediaFile, TestResult } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { postJson } from './http.ts';
import type { HttpAnswer } from './http.ts';
import { buildManifest, sampleManifest } from './manifest-data.ts';
import type { JobManifest } from './manifest-data.ts';

/** The Test button answers within the web app's 30 s; the request gives up a little before it. */
const TEST_TIMEOUT_CAP_S = 25;

/** An address that does not parse is the URL check's to refuse, not this one's. */
const hasNoCredentials = (url: string): boolean => {
  if (!URL.canParse(url)) return true;
  const parsed = new URL(url);
  return parsed.username === '' && parsed.password === '';
};

export const WebhookConfigSchema = z.object({
  url: z
    .url({ protocol: /^https?$/ })
    .refine(hasNoCredentials, 'Leave the user name and password out of the address; use the bearer token')
    .meta({ title: 'URL', description: 'Where the job manifest is posted, http or https' }),
  token: z.string().optional().meta({ secret: true, title: 'Bearer token', description: 'Sent as Authorization: Bearer <token> when set' }),
  secret: z
    .string()
    .optional()
    .meta({ secret: true, title: 'Signing secret', description: 'When set, X-AIM-Signature carries the HMAC-SHA256 of the body' }),
  timeout_s: z.number().min(5).max(300).default(30).meta({ title: 'Timeout (s)' }),
});
export type WebhookConfig = z.infer<typeof WebhookConfigSchema>;

/** What a receiver's answer says about the files: `done`, `skipped` (it has this key already) or `failed` with the status line. */
interface Verdict {
  status: FileResult['status'];
  error?: string;
}

/** 208 and 409 are how a receiver says it has this idempotency key already (R593); any other 2xx is the delivery. */
function verdictOf(answer: HttpAnswer): Verdict {
  if (answer.status === 208 || answer.status === 409) return { status: 'skipped' };
  if (answer.status >= 200 && answer.status < 300) return { status: 'done' };
  return { status: 'failed', error: `HTTP ${answer.status} ${answer.statusText}`.trim() };
}

/** The address without its query and fragment: the job detail shows it, and a hook URL often carries its secret in the query. */
function locationOf(url: string): string {
  const shown = new URL(url);
  shown.search = '';
  shown.hash = '';
  return shown.href;
}

/** Posts `manifest` with the headers the config asks for; the signature covers the very bytes sent. */
function post(config: WebhookConfig, manifest: JobManifest, timeoutMs: number, signal?: AbortSignal): Promise<HttpAnswer> {
  const body = JSON.stringify(manifest);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Idempotency-Key': manifest.job.idempotency_key };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;
  if (config.secret) headers['X-AIM-Signature'] = `sha256=${createHmac('sha256', config.secret).update(body).digest('hex')}`;
  return postJson(config.url, body, { headers, timeoutMs, signal });
}

async function deliver(config: WebhookConfig, files: MediaFile[], ctx: ExportContext): Promise<Verdict> {
  try {
    return verdictOf(await post(config, buildManifest(files, ctx), config.timeout_s * 1000, ctx.signal));
  } catch (e) {
    return { status: 'failed', error: messageOf(e) };
  }
}

async function* exportAll(config: WebhookConfig, files: MediaFile[], ctx: ExportContext): AsyncGenerator<FileResult> {
  if (files.length === 0 || ctx.cancelled()) return;
  const verdict = await deliver(config, files, ctx);
  const location = locationOf(config.url);
  for (const file of files) {
    if (ctx.cancelled()) return;
    if (verdict.status === 'failed') {
      yield { file, status: 'failed', error: verdict.error };
    } else {
      ctx.progress(file.size, file.relpath);
      yield { file, status: verdict.status, location };
    }
  }
}

async function testWebhook(config: WebhookConfig): Promise<TestResult> {
  try {
    const answer = await post(config, sampleManifest(), Math.min(config.timeout_s, TEST_TIMEOUT_CAP_S) * 1000);
    const line = `HTTP ${answer.status} ${answer.statusText}`.trim();
    return { ok: verdictOf(answer).status !== 'failed', message: line };
  } catch (e) {
    return { ok: false, message: messageOf(e) };
  }
}

/**
 * Posts one JSON manifest of the job to a URL (Task 113): the job, the card and, per file, its relpath, size, times, kind, hashes
 * and what the instances before this one reported. A 2xx marks every file done; a 208 or 409 marks them skipped, which is how a
 * repeat of the same job and files (the same `Idempotency-Key`) is met. A webhook has no per-file path: it delivers all or none.
 */
export const webhookExporter: ExporterType<typeof WebhookConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'webhook',
  displayName: 'Webhook (job manifest)',
  config: WebhookConfigSchema,
  takes: ['photo', 'video', 'audio'],
  // The posted manifest lists each file's `hashes.sha1` when it has one (R657).
  wantsSha1: true,
  supportsTest: true,
  create: (_instanceId, config): Exporter => ({
    validate: () => Promise.resolve([]),
    test: () => testWebhook(config),
    export: (files, ctx) => exportAll(config, files, ctx),
  }),
};
