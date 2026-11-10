import type { AimEvent } from '@aim/core/events';

/**
 * A stand-in for the browser's EventSource that the spec drives by hand: it never connects, and
 * `open()`, `emit()` and `fail()` fire the handlers the code under test installed.
 */
export class FakeEventSource {
  static readonly instances: FakeEventSource[] = [];

  /** The most recently constructed stream: after a reconnect, the live one. */
  static latest(): FakeEventSource {
    const es = FakeEventSource.instances.at(-1);
    if (!es) throw new Error('No EventSource has been opened');
    return es;
  }

  readonly url: string;
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent<string>) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.(new Event('open'));
  }

  /** One `data:` frame: an event is sent as its JSON, a string as is (to send a malformed frame). */
  emit(frame: AimEvent | string): void {
    const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  fail(): void {
    this.onerror?.(new Event('error'));
  }
}

/**
 * Puts the fake on `window` before each test of the calling spec (component tests share the
 * spec's window). It stays for the whole spec, so a mounted hook never reaches a real stream.
 */
export function installFakeEventSource(): void {
  beforeEach(() => {
    FakeEventSource.instances.length = 0;
    window.EventSource = FakeEventSource as unknown as typeof EventSource;
  });
}

/** Waits until the code under test has opened `n` streams in this test. */
export function streamsOpened(n: number): Cypress.Chainable<FakeEventSource[]> {
  return cy.wrap(FakeEventSource).its('instances').should('have.length', n);
}

/** The page's own `fetch`, taken before any spec wraps it. */
const pageFetch = window.fetch;

/**
 * Holds every case of the calling describe until the page's `/api/state` fetches are answered (R743). A case that
 * opens a stream (or mounts the top bar) without waiting for the fetch it starts can end with that request still on its
 * way to Cypress's proxy; under load it lands after the NEXT case's `cy.intercept` and is counted into ITS alias, so an
 * exact `@state.all` count reads 3 for 1, and `cy.wait('@state')` can resolve on a stranger's request. A `beforeEach`
 * counts the page's fetches of `/api/state`; an `afterEach` waits (20 s, R501: a late answer is waited for, never
 * skipped) until none is unanswered. Opt in, like `installFakeEventSource()`: a spec that holds a request on purpose
 * past its case must not.
 */
export function holdStateFetches(): void {
  let inFlight = 0;

  beforeEach(() => {
    inFlight = 0;
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const answer = Reflect.apply(pageFetch, window, [input, init]) as Promise<Response>;
      if (String(input) !== '/api/state') return answer;
      inFlight += 1;
      const done = () => {
        inFlight -= 1;
      };
      answer.then(done, done);
      return answer;
    }) as typeof window.fetch;
  });

  afterEach(() => {
    cy.wrap(null, { log: false, timeout: 20_000 }).should(() => {
      expect(inFlight, 'unanswered /api/state fetches').to.equal(0);
    });
  });
}
