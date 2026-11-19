import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyState } from './applyEvent.ts';
import { EventHub, SESSION_CHECK_DELAY_MS, navigation } from './event-hub.ts';

/** Just enough of EventSource for the hub: the test fires `onopen` and `onerror` itself. */
class FakeEventSource {
  static last: FakeEventSource | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((m: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }
}

const fetchMock = vi.fn();
/** The headers a fetch call was given, as a plain object. */
const headersOf = (call: unknown[]): Record<string, string> =>
  Object.fromEntries(new Headers((call[1] as RequestInit).headers).entries());

let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.last = undefined;
  fetchMock.mockReset();
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The owner's D60: no automatic traffic slides the session. The hub's two /api/state probes are automatic.
describe('EventHub /api/state probes', () => {
  it('marks the open-time snapshot fetch as automatic', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(emptyState), { status: 200 }));
    const hub = new EventHub();
    stop = hub.start();
    FakeEventSource.last!.onopen!();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/state');
    expect(headersOf(fetchMock.mock.calls[0]!)).toMatchObject({ 'x-aim-automatic': '1' });
    await vi.advanceTimersByTimeAsync(0); // the answer is taken in, so the marked probe was a working one
    expect(hub.peek().snapshot).toEqual(emptyState);
  });

  it('marks the error-time session probe as automatic, and still goes to /login on a 401', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }));
    const toLogin = vi.spyOn(navigation, 'toLogin').mockImplementation(() => undefined);
    stop = new EventHub().start();
    FakeEventSource.last!.onerror!();
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/state');
    expect(headersOf(fetchMock.mock.calls[0]!)).toMatchObject({ 'x-aim-automatic': '1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(toLogin).toHaveBeenCalledTimes(1);
  });
});

// Design 6.7: in the desktop app a second after the stream drops is what the shell is given to stop trusting a port that may have changed hands.
describe('EventHub after the stream drops', () => {
  it('waits one second before it asks whether the session is gone, and sends nothing to the server before then', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    stop = new EventHub().start();
    FakeEventSource.last!.onerror!();
    expect(SESSION_CHECK_DELAY_MS).toBe(1000);
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_DELAY_MS - 1);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reconnects after the check, which is a second after the drop plus the backoff', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    stop = new EventHub().start();
    const first = FakeEventSource.last;
    first!.onerror!();
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_DELAY_MS);
    expect(FakeEventSource.last).toBe(first);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeEventSource.last).not.toBe(first);
  });

  it('does not go to /login, or reconnect, when the hub was stopped during the second', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }));
    const toLogin = vi.spyOn(navigation, 'toLogin').mockImplementation(() => undefined);
    const first = FakeEventSource.last;
    stop = new EventHub().start();
    const source = FakeEventSource.last;
    source!.onerror!();
    stop();
    stop = undefined;
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_DELAY_MS + 20_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toLogin).not.toHaveBeenCalled();
    expect(FakeEventSource.last).toBe(source);
    expect(first).toBeUndefined();
  });

  it('asks once for two errors that come together (a lost stream and its watchdog)', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    stop = new EventHub().start();
    FakeEventSource.last!.onerror!();
    FakeEventSource.last!.onerror!();
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
