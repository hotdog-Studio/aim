import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';

/** One request as the mock server received it; header names are lower case. */
export interface Captured {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** What the mock server answers; with `brokenBody` its body breaks off before the first byte. */
export interface MockAnswer {
  status: number;
  statusText: string;
  brokenBody?: boolean;
  headers?: Record<string, string>;
}

export interface NotifierMock {
  readonly server: ReturnType<typeof setupServer>;
  /** The requests the server got in this test, in order. */
  requests: Captured[];
  /** The answer to every request; reset to 200 before each test. */
  answer: MockAnswer;
}

/** A body whose read fails, as a connection reset after the status line would. */
const brokenBody = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error('socket reset'));
    },
  });

/**
 * A mock server for the HTTP notifiers' tests, answering every method on every path of each of `origins`. It listens for the file
 * (call it at the top of a test file), and each test starts with no requests and a 200 answer.
 */
export function notifierMock(origins: readonly string[]): NotifierMock {
  const server = setupServer();
  const mock: NotifierMock = { server, requests: [], answer: { status: 200, statusText: 'OK' } };
  beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  afterAll(() => server.close());
  beforeEach(() => {
    mock.requests = [];
    mock.answer = { status: 200, statusText: 'OK' };
    server.resetHandlers(
      ...origins.map((origin) =>
        http.all(`${origin}/*`, async ({ request }) => {
          mock.requests.push({
            method: request.method,
            url: request.url,
            headers: Object.fromEntries(request.headers),
            body: await request.text(),
          });
          const { brokenBody: broken, ...init } = mock.answer;
          return new HttpResponse(broken ? brokenBody() : '{}', init);
        }),
      ),
    );
  });
  return mock;
}
