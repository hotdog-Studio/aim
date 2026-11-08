import { messageOf } from '../errors.ts';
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
  /** The request, its answer's body included, is aborted after this long. */
  timeoutMs: number;
  /** Aborts the request (the job's cancel). */
  signal?: AbortSignal;
}

/** How much of an answer's body is kept: a receiver's reason for a refusal is short, and a page is not wanted. */
const MAX_TEXT = 64 * 1024;

/**
 * The answer's body as text, at most `MAX_TEXT` bytes: the stream is read until the cap and then cancelled, so a receiver that sends
 * a large body costs no more memory than the cap. A body that breaks off gives what arrived; the status has decided anyway.
 */
export async function readCapped(res: Response): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_TEXT) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // The body broke off: keep what arrived.
  }
  void reader.cancel().catch(() => undefined);
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_TEXT));
}

/** `ms` as the seconds the operator set, `30 s`. */
const secondsOf = (ms: number): string => `${ms / 1000} s`;

/**
 * Posts `body` (a string, so a signature over it covers the very bytes sent) and answers whatever came back (R590): a 4xx or 5xx is
 * an answer, not a throw. A redirect is not followed (it would resend the body, and its signature, to an address nobody configured).
 * A network failure, a timeout and an abort throw a plain Error whose message names the cause and never the address or a header
 * value, since the address may carry a secret and a header is a token. No retry, and no `Retry-After`: a failure is the file's, and
 * Retry runs it again.
 */
export async function postJson(url: string, body: string, opts: PostOptions): Promise<HttpAnswer> {
  const headers = headersOf(opts.headers ?? {});
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal === undefined ? timeout : AbortSignal.any([timeout, opts.signal]);
  try {
    const res = await fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal });
    const text = await readCapped(res);
    return { status: res.status, statusText: res.statusText, headers: res.headers, text };
  } catch (e) {
    if (timeout.aborted) throw new Error(`request timed out after ${secondsOf(opts.timeoutMs)}`);
    if (opts.signal?.aborted === true) throw new Error('request aborted');
    throw new Error(messageOf(e));
  }
}
