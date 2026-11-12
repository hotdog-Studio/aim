/**
 * The event stream's session guard (C5-01). `/api/events` checks the session once, at connect; a
 * stream then lives as long as the tab, so logout, "Log out everywhere" and expiry would leave it
 * delivering device names, paths and notification text to a signed-out browser. The guard re-checks
 * the session on a timer, no longer than the worker's 15 s `ping` event apart, and closes the stream when
 * the session is gone. The browser's EventSource then errors, probes `/api/state`, gets 401 and goes
 * to /login.
 */

/** How often the session is re-checked: the worker's ping interval, so a revoked session loses its stream within one ping. */
export const SESSION_CHECK_MS = 15_000;

/** Calls `fn` every `ms` until the returned function is called. */
export interface Ticker {
  every(ms: number, fn: () => void): () => void;
}

const realTicker: Ticker = {
  every(ms, fn) {
    const timer = setInterval(fn, ms);
    return () => clearInterval(timer);
  },
};

let ticker: Ticker = realTicker;

/** Tests drive the check by hand (R501); call with nothing to restore the real timer. */
export function setTickerForTests(replacement?: Ticker): void {
  ticker = replacement ?? realTicker;
}

/** Whether the session is still good; a lookup that throws counts as gone (fail closed), never as an uncaught error in the timer. */
function stillAlive(alive: () => boolean): boolean {
  try {
    return alive();
  } catch (err) {
    console.error('event stream: session check failed; closing the stream', err);
    return false;
  }
}

/**
 * `upstream` relayed byte for byte, until `alive()` answers false at a check: then the upstream is
 * cancelled and the relayed stream ends cleanly. A cancelled relay (the client went away) cancels the
 * upstream and stops the checks too.
 */
export function guardStream(upstream: ReadableStream<Uint8Array>, alive: () => boolean): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  let stopChecks: (() => void) | undefined;
  let closed = false;

  const finish = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (closed) return;
    closed = true;
    stopChecks?.();
    controller.close();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      stopChecks = ticker.every(SESSION_CHECK_MS, () => {
        if (closed || stillAlive(alive)) return;
        reader.cancel().catch(() => undefined);
        finish(controller);
      });
    },
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (closed) return;
        if (chunk.done) finish(controller);
        else controller.enqueue(chunk.value);
      } catch (err) {
        if (closed) return;
        closed = true;
        stopChecks?.();
        controller.error(err);
      }
    },
    cancel(reason) {
      closed = true;
      stopChecks?.();
      return reader.cancel(reason);
    },
  });
}
