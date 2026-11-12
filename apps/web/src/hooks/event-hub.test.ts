import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyState } from './applyEvent.ts';
import { EventHub, navigation } from './event-hub.ts';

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
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/state');
    expect(headersOf(fetchMock.mock.calls[0]!)).toMatchObject({ 'x-aim-automatic': '1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(toLogin).toHaveBeenCalledTimes(1);
  });
});
