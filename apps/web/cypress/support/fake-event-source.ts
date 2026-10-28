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
