import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { SysError } from '../../src/sys.ts';
import { freeAddr, freePort, isPortTaken, startOnFreePort, startOrStop } from './net.ts';

/** What `rclone rcd` says when its port was taken between `freePort()` and its bind. */
const bindError = (port: number): SysError =>
  new SysError(
    'rclone',
    ['rcd'],
    1,
    `Failed to start remote control: start server failed: listen tcp 127.0.0.1:${port}: bind: address already in use`,
    'rclone rcd exited with code 1 before answering',
  );

describe('isPortTaken', () => {
  it.each([
    ['rclone on Linux', bindError(5572)],
    ['a Node listen error', Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1:5572'), { code: 'EADDRINUSE' })],
    ['rclone on Windows', new Error('listen tcp 127.0.0.1:5572: bind: Only one usage of each socket address (protocol/network address/port) is normally permitted.')],
  ])('takes %s for a taken port', (_name, err) => {
    expect(isPortTaken(err)).toBe(true);
  });

  it.each([
    ['another failure', new Error('rclone rcd did not answer on 127.0.0.1:5572 within 10 s')],
    ['a non-error', 'address already in use'],
  ])('does not take %s for a taken port', (_name, err) => {
    expect(isPortTaken(err)).toBe(false);
  });
});

describe('startOnFreePort', () => {
  it('starts on the first port when it is free', async () => {
    const tried: string[] = [];
    const result = await startOnFreePort((addr) => {
      tried.push(addr);
      return Promise.resolve('up');
    });

    expect(result).toBe('up');
    expect(tried).toHaveLength(1);
    expect(tried[0]).toMatch(/^127\.0\.0\.1:\d+$/);
  });

  it('retries once on a new port when the first was taken before the server bound it', async () => {
    const ports = [41001, 41002];
    const tried: string[] = [];
    const result = await startOnFreePort(
      (addr) => {
        tried.push(addr);
        return tried.length === 1 ? Promise.reject(bindError(41001)) : Promise.resolve(addr);
      },
      () => Promise.resolve(ports.shift()!),
    );

    expect(tried).toEqual(['127.0.0.1:41001', '127.0.0.1:41002']);
    expect(result).toBe('127.0.0.1:41002');
  });

  it('retries only once: a second taken port is the caller’s error', async () => {
    const ports = [41001, 41002, 41003];
    const tried: string[] = [];
    await expect(
      startOnFreePort(
        (addr) => {
          tried.push(addr);
          return Promise.reject(bindError(41000));
        },
        () => Promise.resolve(ports.shift()!),
      ),
    ).rejects.toThrow(/address already in use/);

    expect(tried).toHaveLength(2);
  });

  it('does not retry a failure that is not a taken port', async () => {
    let calls = 0;
    await expect(
      startOnFreePort(() => {
        calls += 1;
        return Promise.reject(new Error('rclone rcd did not answer'));
      }),
    ).rejects.toThrow('did not answer');

    expect(calls).toBe(1);
  });
});

describe('freeAddr', () => {
  it('gives a loopback host:port on a free port', async () => {
    expect(await freeAddr()).toMatch(/^127\.0\.0\.1:\d+$/);
  });
});

describe('startOrStop', () => {
  it('gives back the candidate once its start has succeeded, and does not stop it', async () => {
    const candidate = { stopped: 0, stop: () => Promise.resolve(void (candidate.stopped += 1)) };
    const started = await startOrStop(candidate, () => Promise.resolve());

    expect(started).toBe(candidate);
    expect(candidate.stopped).toBe(0);
  });

  it('stops the candidate and throws the start error when the start fails', async () => {
    const candidate = { stopped: 0, stop: () => Promise.resolve(void (candidate.stopped += 1)) };
    await expect(startOrStop(candidate, () => Promise.reject(bindError(41001)))).rejects.toThrow(/address already in use/);

    expect(candidate.stopped).toBe(1);
  });

  it('throws the start error, not the stop error, when stopping the candidate fails too (88)', async () => {
    const candidate = { stop: () => Promise.reject(new Error('kill EPERM')) };
    const started = startOrStop(candidate, () => Promise.reject(new Error('rclone rcd did not answer')));

    await expect(started).rejects.toThrow('rclone rcd did not answer');
  });
});

describe('freePort', () => {
  it('gives a port a server can then bind', async () => {
    const port = await freePort();
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    expect(server.listening).toBe(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
