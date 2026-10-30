import { BAD_KEY_STDERR, BAD_PORT_STDERR, DUAL_STACK_STDERR, ECONNREFUSED_STDERR, NO_PERMISSION_STDOUT } from '../../test/fixtures/immich-cli.ts';
import { cliFailure } from './cli-output.ts';

describe('cliFailure', () => {
  // R100: what the CLI said, never Node's banner, a stack frame or execFile's argv.
  it.each([
    ['the cause of a crash, not the Node banner', { stderr: ECONNREFUSED_STDERR }, 'Error: connect ECONNREFUSED 127.0.0.1:59999'],
    ['the cause of a crash on a port fetch refuses', { stderr: BAD_PORT_STDERR }, 'Error: bad port'],
    ['the last address family refused, not the AggregateError of a dual-stack host', { stderr: DUAL_STACK_STDERR }, 'Error: connect ECONNREFUSED 127.0.0.1:2283'],
    ['the status line and message of an HTTP error', { stderr: BAD_KEY_STDERR }, 'Failed to connect to server http://immich.test/api: 401: Invalid API key'],
    [
      'the last Error: line of a crash without a cause',
      { stderr: 'file:///cli/index.js:10\n    throw new Error(x);\n    ^\n\nError: Album not found\n    at main (file:///cli/index.js:10:11)\n\nNode.js v24.20.0\n' },
      'Error: Album not found',
    ],
    ['the last stderr line', { stderr: 'Something odd\nhappened here\n' }, 'happened here'],
    ['the first stdout line when stderr is silent, as a missing permission prints it', { stdout: NO_PERMISSION_STDOUT }, 'Missing required permission: "asset.upload".'],
  ])('is %s', (_what, out: { stderr?: string; stdout?: string }, message) => {
    expect(cliFailure(out.stderr ?? '', out.stdout ?? '')).toBe(message);
  });

  it('is undefined when the CLI said nothing but its banner', () => {
    expect(cliFailure('\n  \nNode.js v24.20.0\n', '\n')).toBeUndefined();
  });
});
