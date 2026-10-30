// Output captured from @immich/cli 2.7.5 on Node 24 (stack frames trimmed, paths generalised). The
// image installs 3.3.5 (Dockerfile), whose bundle prints the same messages: `logError`'s status
// line and JSON body, `Server Info (via …)`, and the two missing-permission lines.

/** `immich server-info` with nothing listening on the port. */
export const ECONNREFUSED_STDERR = `node:internal/process/promises:394
    triggerUncaughtException(err, true /* fromPromise */);
    ^

[TypeError: fetch failed] {
  [cause]: Error: connect ECONNREFUSED 127.0.0.1:59999
      at TCPConnectWrap.afterConnect [as oncomplete] (node:net:2017:16) {
    errno: -4078,
    code: 'ECONNREFUSED',
    syscall: 'connect',
    address: '127.0.0.1',
    port: 59999
  }
}

Node.js v24.20.0
`;

/**
 * `immich server-info` against `http://localhost:2283` with nothing listening: Node dials both
 * address families, and the cause is an AggregateError naming neither. Node 24.20.0's own report
 * of that fetch failure, under the CLI's crash banner.
 */
export const DUAL_STACK_STDERR = `node:internal/process/promises:394
    triggerUncaughtException(err, true /* fromPromise */);
    ^

[TypeError: fetch failed] {
  [cause]: AggregateError [ECONNREFUSED]:
      at internalConnectMultiple (node:net:1426:18)
      at afterConnectMultiple (node:net:2095:7) {
    code: 'ECONNREFUSED',
    [errors]: [
      Error: connect ECONNREFUSED ::1:2283
          at createConnectionError (node:net:2058:14)
          at afterConnectMultiple (node:net:2088:16) {
        errno: -4078,
        code: 'ECONNREFUSED',
        syscall: 'connect',
        address: '::1',
        port: 2283
      },
      Error: connect ECONNREFUSED 127.0.0.1:2283
          at createConnectionError (node:net:2058:14)
          at afterConnectMultiple (node:net:2088:16) {
        errno: -4078,
        code: 'ECONNREFUSED',
        syscall: 'connect',
        address: '127.0.0.1',
        port: 2283
      }
    ]
  }
}

Node.js v24.20.0
`;

/** `immich server-info` against `http://127.0.0.1:9/api`, a port fetch refuses to dial. */
export const BAD_PORT_STDERR = `node:internal/process/promises:394
    triggerUncaughtException(err, true /* fromPromise */);
    ^

[TypeError: fetch failed] {
  [cause]: Error: bad port
      at makeNetworkError (node:internal/deps/undici/undici:11806:35)
      at mainFetch (node:internal/deps/undici/undici:13189:22)
      at getMyApiKey (file:///usr/lib/node_modules/@immich/cli/dist/index.js:2870:30)
}

Node.js v24.20.0
`;

/** `immich server-info` with a key the server refuses: the CLI's `logError` status line and body. */
export const BAD_KEY_STDERR = `Failed to connect to server http://immich.test/api: 401
{
  "message": "Invalid API key",
  "error": "Unauthorized",
  "statusCode": 401,
  "correlationId": "abc123"
}
`;

/** `immich upload -j` writes its hashing bars to stderr even without a terminal. */
export const PROGRESS_STDERR = '{message} | ████████████████████░░░░░░░░░░░░░░░░░░░░ | 49% | ETA: NFs | 49 B/100 B\n'.repeat(2);

/** `immich server-info` against `http://immich.test`. */
export const SERVER_INFO_STDOUT = `Server Info (via tom@example.com)
  Url: http://immich.test/api
  Version: 2.3.1
  Formats:
    Images: jpg
    Videos: mp4
`;

/** An exit-1 message the CLI prints to stdout. */
export const NO_PERMISSION_STDOUT = `Missing required permission: "asset.upload".
Please make sure your API key has the correct permissions.
`;
