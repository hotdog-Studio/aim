import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { fileOnlyPaths, leftOutPaths, maskConfig, secretPaths } from '@aim/core/secrets';
import { WebhookConfigSchema as WebhookExporterConfig } from '../exporters/webhook.ts';
import { NtfyConfigSchema } from '../notifiers/ntfy.ts';
import { WebhookConfigSchema as WebhookNotifierConfig } from '../notifiers/webhook.ts';

const schemaOf = (config: z.ZodType): Record<string, unknown> => z.toJSONSchema(config, { io: 'input' }) as Record<string, unknown>;

// A hook address often carries its token in the path or the query, and on a public ntfy server the topic is the only lock: a settings file
// saved without passwords and keys leaves them out. They are not secrets: the Settings page shows and stores them as any other field.
describe('the fields a settings file saved without passwords and keys leaves out besides the secret ones', () => {
  it('are the Webhook exporter\'s URL, the Webhook notifier\'s URL and the ntfy topic', () => {
    expect(fileOnlyPaths(schemaOf(WebhookExporterConfig))).toEqual([['url']]);
    expect(fileOnlyPaths(schemaOf(WebhookNotifierConfig))).toEqual([['url']]);
    expect(fileOnlyPaths(schemaOf(NtfyConfigSchema))).toEqual([['topic']]);
  });

  it('keep the secrets they had: the bearer token, the signing secret, the headers and the ntfy token', () => {
    expect(leftOutPaths(schemaOf(WebhookExporterConfig))).toEqual([['url'], ['token'], ['secret']]);
    expect(leftOutPaths(schemaOf(WebhookNotifierConfig))).toEqual([['url'], ['headers']]);
    expect(leftOutPaths(schemaOf(NtfyConfigSchema))).toEqual([['topic'], ['token']]);
  });

  it('are not masked and not secret, so the Settings page and the store treat them as before', () => {
    expect(secretPaths(schemaOf(WebhookExporterConfig))).toEqual([['token'], ['secret']]);
    expect(secretPaths(schemaOf(WebhookNotifierConfig))).toEqual([['headers']]);
    expect(secretPaths(schemaOf(NtfyConfigSchema))).toEqual([['token']]);
    const config = { url: 'https://hook.lan/h/TOKEN?token=TOKEN', token: 'abcdef1a2b' };
    expect(maskConfig(config, schemaOf(WebhookExporterConfig))).toEqual({ url: config.url, token: '••••1a2b' });
    expect(maskConfig({ topic: 'my-topic' }, schemaOf(NtfyConfigSchema))).toEqual({ topic: 'my-topic' });
  });

  it('read URL in the key box and on the Settings page, for the exporter and the notifier alike', () => {
    const titleOf = (config: z.ZodType, field: string): unknown => ((schemaOf(config)['properties'] as Record<string, { title?: string }>)[field] ?? {}).title;
    expect(titleOf(WebhookExporterConfig, 'url')).toBe('URL');
    expect(titleOf(WebhookNotifierConfig, 'url')).toBe('URL');
  });

  it('still parse a config as they did', () => {
    expect(WebhookExporterConfig.safeParse({ url: 'https://hook.lan/h/TOKEN' }).success).toBe(true);
    expect(NtfyConfigSchema.safeParse({ topic: 'my-topic' }).success).toBe(true);
    expect(NtfyConfigSchema.safeParse({}).success).toBe(false);
  });
});
