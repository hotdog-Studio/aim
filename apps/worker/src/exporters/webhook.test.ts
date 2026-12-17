import { createHmac } from 'node:crypto';
import type { EarlierResult, FileResult, MediaFile } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { delay, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { PluginRegistry } from '../plugins/registry.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { idempotencyKey } from './manifest-data.ts';
import type { JobManifest } from './manifest-data.ts';
import { webhookExporter } from './webhook.ts';

const URL_ = 'https://receiver.test/hooks/aim';
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);

const files: MediaFile[] = [1, 2, 3].map((n) => ({
  path: `/card/DSC0000${n}.JPG`,
  relpath: `DCIM/100MSDCF/DSC0000${n}.JPG`,
  size: n * 100,
  mtime: MTIME,
  kind: 'photo' as const,
  fileRowId: n,
}));

interface Posted {
  body: string;
  headers: Headers;
}
let posted: Posted[] = [];
/** What the receiver answers; a function sees the request. */
let answer: () => Response | Promise<Response | void> = () => new HttpResponse(null, { status: 200 });

const server = setupServer(
  http.post(URL_, async ({ request }) => {
    posted.push({ body: await request.text(), headers: request.headers });
    return answer();
  }),
);
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
beforeEach(() => {
  posted = [];
  answer = () => new HttpResponse(null, { status: 200 });
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const contexts: TestExportContext[] = [];
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.cleanup()));
});
const contextOf = (opts: Parameters<typeof makeTestContext>[0] = {}): TestExportContext => {
  const ctx = makeTestContext(opts);
  contexts.push(ctx);
  return ctx;
};

const instance = (config: Record<string, unknown> = {}) => webhookExporter.create('hook', webhookExporter.config.parse({ url: URL_, ...config }));

async function run(config: Record<string, unknown> = {}, ctx = contextOf(), list: MediaFile[] = files): Promise<FileResult[]> {
  const results: FileResult[] = [];
  for await (const r of instance(config).export(list, ctx)) results.push(r);
  return results;
}

const manifestOf = (p: Posted | undefined): JobManifest => JSON.parse(p?.body ?? 'null') as JobManifest;

describe('the webhook exporter: what it posts', () => {
  it('posts the manifest of the job once, as JSON, with the idempotency key of the job and its files', async () => {
    await run({}, contextOf({ jobId: 12 }));

    expect(posted).toHaveLength(1);
    const [post] = posted;
    expect(post?.headers.get('content-type')).toBe('application/json');
    const manifest = manifestOf(post);
    expect(manifest.schema_version).toBe(1);
    expect(manifest.job).toMatchObject({ id: 12, card: 'TEST', volume_id: 'fake-test' });
    expect(manifest.files.map((f) => f.relpath)).toEqual(files.map((f) => f.relpath));
    expect(post?.headers.get('idempotency-key')).toBe(idempotencyKey(12, files));
    expect(post?.headers.get('idempotency-key')).toBe(manifest.job.idempotency_key);
  });

  it('sends neither a token nor a signature unless they are set', async () => {
    await run();
    expect([posted[0]?.headers.get('authorization'), posted[0]?.headers.get('x-aim-signature')]).toEqual([null, null]);
  });

  it('sends the bearer token', async () => {
    await run({ token: 'tok-123' });
    expect(posted[0]?.headers.get('authorization')).toBe('Bearer tok-123');
  });

  it('signs the exact body with HMAC-SHA256 of the secret, and a receiver can verify it', async () => {
    await run({ secret: 'shh-its-secret' });
    const [post] = posted;
    const expected = createHmac('sha256', 'shh-its-secret').update(post?.body ?? '').digest('hex');
    expect(post?.headers.get('x-aim-signature')).toBe(`sha256=${expected}`);
    // Another secret does not verify.
    expect(post?.headers.get('x-aim-signature')).not.toBe(`sha256=${createHmac('sha256', 'other').update(post?.body ?? '').digest('hex')}`);
  });

  it('lists what the instances before it reported for each file', async () => {
    const earlier: EarlierResult = { exporter_id: 'nas', status: 'done', location: '/nas/a.jpg', verified: true };
    await run({}, contextOf({ earlierResults: new Map([[1, [earlier]]]) }));
    const manifest = manifestOf(posted[0]);
    expect(manifest.files[0]?.locations).toEqual([earlier]);
    expect(manifest.files[1]?.locations).toEqual([]);
  });
});

describe('the webhook exporter: the receiver\'s answer', () => {
  it('marks every file done at the URL for a 2xx', async () => {
    answer = () => new HttpResponse('ok', { status: 201 });
    const results = await run();
    expect(results.map((r) => [r.status, r.location])).toEqual(files.map(() => ['done', URL_]));
    expect(results.map((r) => r.file)).toEqual(files);
  });

  it.each([208, 409])('marks every file skipped at the URL for a %i: the receiver has this key', async (status) => {
    answer = () => new HttpResponse(null, { status });
    const results = await run();
    expect(results.map((r) => [r.status, r.location, r.error])).toEqual(files.map(() => ['skipped', URL_, undefined]));
  });

  it('fails every file with the status for a 500', async () => {
    answer = () => new HttpResponse('boom', { status: 500, statusText: 'Internal Server Error' });
    const results = await run({ token: 'tok-secret', secret: 'sig-secret' });
    expect(results.map((r) => [r.status, r.error])).toEqual(files.map(() => ['failed', 'HTTP 500 Internal Server Error']));
    expect(JSON.stringify(results)).not.toMatch(/tok-secret|sig-secret/);
  });

  it('fails every file for a redirect rather than follow it', async () => {
    answer = () => new HttpResponse(null, { status: 302, statusText: 'Found', headers: { location: 'https://elsewhere.test/' } });
    expect((await run()).map((r) => r.error)).toEqual(files.map(() => 'HTTP 302 Found'));
  });

  it('fails every file with the error for a network failure, no address or secret in it', async () => {
    answer = () => HttpResponse.error();
    const results = await run({ token: 'tok-secret' });
    expect(results.map((r) => r.status)).toEqual(files.map(() => 'failed'));
    expect(results[0]?.error).toBeTruthy();
    expect(JSON.stringify(results)).not.toMatch(/tok-secret|receiver\.test/);
  });

  it('fails every file with the timeout when the receiver does not answer', async () => {
    answer = () => delay('infinite');
    // The schema's floor is 5 s; a short wait is set on the instance directly.
    const exporter = webhookExporter.create('hook', { url: URL_, timeout_s: 0.05 });
    const results: FileResult[] = [];
    for await (const r of exporter.export(files, contextOf())) results.push(r);
    expect(results.map((r) => r.error)).toEqual(files.map(() => 'request timed out after 0.05 s'));
  });

  it('keeps the query out of the location, since a hook URL often carries its secret there', async () => {
    server.use(http.post('https://receiver.test/in', () => new HttpResponse(null, { status: 200 })));
    const results = await run({ url: 'https://receiver.test/in?token=abc#frag' });
    expect(results.map((r) => r.location)).toEqual(files.map(() => 'https://receiver.test/in'));
  });

  it('reports each landed file\'s bytes as progress and nothing for a failure', async () => {
    const ok = contextOf();
    await run({}, ok);
    expect(ok.progressCalls).toEqual(files.map((f) => [f.size, f.relpath]));
    answer = () => new HttpResponse(null, { status: 500 });
    const failing = contextOf();
    await run({}, failing);
    expect(failing.progressCalls).toEqual([]);
  });

  it('sends nothing once cancelled, and stops yielding when cancelled between files', async () => {
    const before = contextOf();
    before.cancel();
    expect(await run({}, before)).toEqual([]);
    expect(posted).toHaveLength(0);

    const during = contextOf();
    const seen: FileResult[] = [];
    for await (const r of instance().export(files, during)) {
      seen.push(r);
      during.cancel();
    }
    expect(seen).toHaveLength(1);
  });

  it('aborts a request in flight when the job is cancelled, and yields nothing for it', async () => {
    let aborted = false;
    server.use(
      http.post(URL_, ({ request }) => {
        posted.push({ body: '', headers: request.headers });
        request.signal.addEventListener('abort', () => {
          aborted = true;
        });
        return delay('infinite');
      }),
    );
    const ctx = contextOf();
    const running = run({}, ctx);

    await vi.waitFor(() => expect(posted).toHaveLength(1));
    ctx.cancel();

    // The request ends at once (an unaborted one would wait for the 30 s timeout), and the importer owes the files a cancel, not a result.
    expect(await running).toEqual([]);
    await vi.waitFor(() => expect(aborted).toBe(true));
  });

  it('an orderly stop (soft) aborts the request made for the whole job as a cancel does: one request holds every file', async () => {
    let aborted = false;
    server.use(
      http.post(URL_, ({ request }) => {
        posted.push({ body: '', headers: request.headers });
        request.signal.addEventListener('abort', () => {
          aborted = true;
        });
        return delay('infinite');
      }),
    );
    const ctx = contextOf();
    const running = run({}, ctx);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    ctx.interrupt();
    expect(await running).toEqual([]);
    await vi.waitFor(() => expect(aborted).toBe(true));
  });

  it('sends nothing for no files', async () => {
    expect(await run({}, contextOf(), [])).toEqual([]);
    expect(posted).toHaveLength(0);
  });
});

describe('the webhook exporter: its config, validate and Test button', () => {
  it('takes photos, videos and audio, makes no local copy, and has a Test button', () => {
    expect(webhookExporter).toMatchObject({ pluginKind: 'exporter', typeId: 'webhook', displayName: 'Webhook (job manifest)', supportsTest: true, takes: ['photo', 'video', 'audio'] });
    expect(webhookExporter.producesLocalCopy).toBeUndefined();
  });

  it('marks the token and the secret as secrets, and defaults the timeout to 30 s', () => {
    const registry = new PluginRegistry();
    registry.register(webhookExporter, true);
    const properties = registry.describe()[0]?.schema.properties as Record<string, Record<string, unknown>>;
    expect([properties.token?.secret, properties.secret?.secret, properties.url?.secret]).toEqual([true, true, undefined]);
    expect(webhookExporter.config.parse({ url: URL_ })).toMatchObject({ url: URL_, timeout_s: 30 });
  });

  it.each([['ftp://receiver.test/in'], ['not a url'], ['https://user:pw@receiver.test/in'], ['']])('refuses the URL %j', (url) => {
    expect(webhookExporter.config.safeParse({ url }).success).toBe(false);
  });

  it('trims the bearer token and refuses one with a line break, which fetch would repeat in its error (C3-05)', () => {
    expect(webhookExporter.config.parse({ url: URL_, token: ' tok\n' }).token).toBe('tok');
    expect(webhookExporter.config.safeParse({ url: URL_, token: 'tok\nen' }).success).toBe(false);
  });

  it('keeps the timeout between 5 and 300 s', () => {
    expect([4, 5, 300, 301].map((timeout_s) => webhookExporter.config.safeParse({ url: URL_, timeout_s }).success)).toEqual([false, true, true, false]);
  });

  it('has a validate() with nothing to say, and no type-level hook', async () => {
    expect(await instance().validate()).toEqual([]);
    expect(webhookExporter.validate).toBeUndefined();
  });

  it('posts a sample manifest on Test, flagged as a test, with the same headers, and reports the status', async () => {
    answer = () => new HttpResponse(null, { status: 204, statusText: 'No Content' });
    const result = await instance({ token: 'tok-1', secret: 'sig-1' }).test?.();

    expect(result).toEqual({ ok: true, message: 'HTTP 204 No Content' });
    const [post] = posted;
    const manifest = manifestOf(post);
    expect(manifest).toMatchObject({ test: true, job: { id: 0 } });
    expect(manifest.files).toHaveLength(2);
    expect(post?.headers.get('authorization')).toBe('Bearer tok-1');
    expect(post?.headers.get('idempotency-key')).toBe(manifest.job.idempotency_key);
    expect(post?.headers.get('x-aim-signature')).toBe(`sha256=${createHmac('sha256', 'sig-1').update(post?.body ?? '').digest('hex')}`);
  });

  it.each([[208, 'Already Reported'], [409, 'Conflict']])('counts a %i on Test as working: the receiver is there', async (status, statusText) => {
    answer = () => new HttpResponse(null, { status, statusText });
    expect(await instance().test?.()).toEqual({ ok: true, message: `HTTP ${status} ${statusText}` });
  });

  it('reports a refusal and a network failure on Test as not ok', async () => {
    answer = () => new HttpResponse(null, { status: 401, statusText: 'Unauthorized' });
    expect(await instance().test?.()).toEqual({ ok: false, message: 'HTTP 401 Unauthorized' });
    answer = () => HttpResponse.error();
    const result = await instance({ token: 'tok-secret' }).test?.();
    expect(result?.ok).toBe(false);
    expect(result?.message).not.toMatch(/tok-secret|receiver\.test/);
  });

  it('passes the registry\'s settings check with a token and a secret, and fails it for a bad URL', async () => {
    const registry = new PluginRegistry();
    registry.register(webhookExporter, true);
    const settings = AppSettingsSchema.parse({});
    expect(await registry.validateInstanceConfig('exporter', 'webhook', { url: URL_, token: 't', secret: 's' }, settings)).toEqual([]);
    expect(await registry.validateInstanceConfig('exporter', 'webhook', { url: 'ftp://x' }, settings)).toEqual([expect.objectContaining({ path: 'url' })]);
  });
});
