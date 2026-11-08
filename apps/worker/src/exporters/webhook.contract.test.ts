import type { MediaFile } from '@aim/core/plugins';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { webhookExporter } from './webhook.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const URL_ = 'https://receiver.test/hooks/contract';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterAll(() => server.close());

/** The keys a receiver has seen, as an idempotent one keeps them. */
interface Receiver {
  seen: Set<string>;
  keys: string[];
}

/** A receiver per case: 200 for a new `Idempotency-Key`, 208 for one it has seen. */
function receiver(): Receiver {
  const state: Receiver = { seen: new Set(), keys: [] };
  server.resetHandlers(
    http.post(URL_, ({ request }) => {
      const key = request.headers.get('idempotency-key') ?? '';
      state.keys.push(key);
      if (state.seen.has(key)) return new HttpResponse(null, { status: 208, statusText: 'Already Reported' });
      state.seen.add(key);
      return new HttpResponse(null, { status: 200 });
    }),
  );
  return state;
}

/** No `breakFile`: a webhook delivers all of a job's files or none, so it has no per-file failure path (R593). */
async function setup(): Promise<ExporterFixture> {
  const state = receiver();
  const files: MediaFile[] = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'].map((name, i) => ({
    path: `/card/${name}`,
    relpath: `DCIM/100MSDCF/${name}`,
    size: (i + 1) * 100,
    mtime: MTIME,
    kind: 'photo' as const,
    fileRowId: i + 1,
  }));
  const ctx = makeTestContext({ bytesTotal: files.reduce((sum, f) => sum + f.size, 0) });
  return {
    type: webhookExporter,
    config: { url: URL_, token: 'contract-token', secret: 'contract-secret' },
    files,
    ctx,
    teardown: async () => {
      await ctx.cleanup();
      // However many times the case exported, it was one job and one file list: one idempotency key.
      expect(new Set(state.keys).size).toBeLessThanOrEqual(1);
    },
  };
}

describeExporter('webhook', setup);

describe('the webhook contract fixture', () => {
  it('answers a repeated key with 208, which the exporter turns into skipped for every file', async () => {
    const fixture = await setup();
    const exporter = webhookExporter.create('contract', webhookExporter.config.parse(fixture.config));
    const run = async () => {
      const out: string[] = [];
      for await (const r of exporter.export(fixture.files, fixture.ctx)) out.push(`${r.status}:${r.location}`);
      return out;
    };
    expect(await run()).toEqual(fixture.files.map(() => `done:${URL_}`));
    expect(await run()).toEqual(fixture.files.map(() => `skipped:${URL_}`));
    await fixture.teardown();
  });
});
