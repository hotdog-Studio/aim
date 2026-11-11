import type { ReadableStreamReadResult } from 'node:stream/web';
import { messageOf } from '../errors.ts';
import { scrubUserinfo } from '../http-url.ts';
import { headersOf } from '../notifiers/http.ts';

/** What an exporter's request got back: the status line, the headers and the body as text. */
export interface HttpAnswer {
  status: number;
  statusText: string;
  headers: Headers;
  text: string;
}

export interface PostOptions {
  headers?: Readonly<Record<string, string>>;
  /**
   * The request is aborted after this long, headers and body read alike, and either way it throws `request timed out`: a body that
   * stalls past the limit is no answer, so no consumer is handed half of one. (The job's cancel mid-body is different: it ends the
   * read with what arrived, and the importer discards the result of a cancelled job anyway.)
   */
  timeoutMs: number;
  /** Aborts the request (the job's cancel). */
  signal?: AbortSignal;
}

/** How much of an answer's body is kept: a receiver's reason for a refusal is short, and a page is not wanted. */
const MAX_TEXT = 64 * 1024;

/**
 * How much of a successful `getJson` answer is kept (C3-07): a Jellyfin or Emby library list carries each library's whole options and
 * can pass 64 KiB. A refusal's text keeps `MAX_TEXT`.
 */
export const MAX_JSON = 4 * 1024 * 1024;

/**
 * One read of the body that also ends when `timeout` strikes. A stream the transport hands over does not always error on the abort
 * (a stalled body can sit in `read()` for good), so the timeout is raced against the read rather than waited for.
 */
function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, timeout?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (timeout === undefined) return reader.read();
  if (timeout.aborted) return Promise.reject(timeout.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(timeout.reason);
    timeout.addEventListener('abort', onAbort, { once: true });
    reader
      .read()
      .then(resolve, reject)
      .finally(() => timeout.removeEventListener('abort', onAbort));
  });
}

/**
 * The answer's body as text, at most `cap` bytes (`MAX_TEXT` unless asked): the stream is read until the cap and then cancelled, so a
 * receiver that sends a large body costs no more memory than the cap. A body that breaks off gives what arrived; the status has decided anyway. The
 * cap's own cancel is no error either. A `timeout` that strikes mid-body is: it rejects with the abort, never with half a body.
 */
export async function readCapped(res: Response, timeout?: AbortSignal, cap: number = MAX_TEXT): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < cap) {
      const { done, value } = await readUntil(reader, timeout);
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch (e) {
    // The body broke off (or the job was cancelled): keep what arrived. A timeout is the exception, the body being unfinished.
    if (timeout?.aborted === true) {
      void reader.cancel().catch(() => undefined);
      throw e;
    }
  }
  void reader.cancel().catch(() => undefined);
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, cap));
}

/** `ms` as the seconds the operator set, `30 s`. */
const secondsOf = (ms: number): string => `${ms / 1000} s`;

/** `PostOptions` plus the body: a string (so a signature over it covers the very bytes sent), absent for a GET or a bodyless POST. */
export interface RequestOptions extends PostOptions {
  body?: string;
  /** How many bytes of a 2xx answer's body are kept; a refusal's keeps 64 KiB whatever this is. */
  okMaxBytes?: number;
}

/**
 * Sends a request and answers whatever came back (R590): a 4xx or 5xx is an answer, not a throw. A redirect is not followed (it
 * would resend the body, and its signature or token, to an address nobody configured). A network failure, a timeout and an abort
 * throw a plain Error whose message names the cause and never the address or a header value, since the address may carry a secret
 * and a header is a token. No retry, and no `Retry-After`: a failure is the file's, and Retry runs it again.
 */
export async function httpRequest(method: 'GET' | 'POST', url: string, opts: RequestOptions): Promise<HttpAnswer> {
  const headers = headersOf(opts.headers ?? {});
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal === undefined ? timeout : AbortSignal.any([timeout, opts.signal]);
  try {
    const res = await fetch(url, { method, headers, body: opts.body, redirect: 'manual', signal });
    const cap = res.ok ? (opts.okMaxBytes ?? MAX_TEXT) : MAX_TEXT;
    const text = await readCapped(res, timeout, cap);
    return { status: res.status, statusText: res.statusText, headers: res.headers, text };
  } catch (e) {
    if (timeout.aborted) throw new Error(`request timed out after ${secondsOf(opts.timeoutMs)}`);
    if (opts.signal?.aborted === true) throw new Error('request aborted');
    // An address with a login never gets here (the settings refuse it), but fetch's own error would repeat it whole (C3-05).
    throw new Error(scrubUserinfo(messageOf(e)));
  }
}

/** Posts `body` (a string, so a signature over it covers the very bytes sent); see `httpRequest` for what comes back and what throws. */
export function postJson(url: string, body: string, opts: PostOptions): Promise<HttpAnswer> {
  return httpRequest('POST', url, { ...opts, body });
}

/** An answer whose body was read as JSON: `json` is undefined when the text is not JSON (an HTML error page, an empty body). */
export interface JsonAnswer extends HttpAnswer {
  json?: unknown;
}

/** Gets `url` and parses the answer's body as JSON when it is (up to 4 MiB of it, C3-07); see `httpRequest` for what comes back and what throws. */
export async function getJson(url: string, opts: PostOptions): Promise<JsonAnswer> {
  const answer = await httpRequest('GET', url, { ...opts, okMaxBytes: MAX_JSON });
  try {
    return { ...answer, json: JSON.parse(answer.text) as unknown };
  } catch {
    return answer;
  }
}
