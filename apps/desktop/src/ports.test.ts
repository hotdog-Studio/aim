import { describe, expect, it } from 'vitest';
import { MAX_PORT_TRIES, choosePorts } from './ports.ts';

/** A port check over a set of busy ports; `asked` collects what it was asked about, in order. */
function check(busy: number[]) {
  const asked: number[] = [];
  const isFree = (port: number): Promise<boolean> => {
    asked.push(port);
    return Promise.resolve(!busy.includes(port));
  };
  return { isFree, asked };
}

const SAVED = { webPort: 8000, workerPort: 8001 };

describe('choosePorts', () => {
  it('keeps the saved pair when both are free, and says nothing changed', async () => {
    const { isFree } = check([]);
    expect(await choosePorts(SAVED, isFree)).toEqual({ webPort: 8000, workerPort: 8001, changed: false });
  });

  it('moves BOTH ports to the next pair up when the saved web port is busy (review focus 4)', async () => {
    const { isFree } = check([8000]);
    expect(await choosePorts(SAVED, isFree)).toEqual({ webPort: 8002, workerPort: 8003, changed: true });
  });

  it('moves both when only the worker port is busy', async () => {
    const { isFree } = check([8001]);
    expect(await choosePorts(SAVED, isFree)).toEqual({ webPort: 8002, workerPort: 8003, changed: true });
  });

  it('skips every pair with a busy port, in order, and finds the first free one', async () => {
    const { isFree } = check([8000, 8003, 8004]);
    expect(await choosePorts(SAVED, isFree)).toEqual({ webPort: 8006, workerPort: 8007, changed: true });
  });

  it('starts from a remembered pair that has moved before, and a taken one moves on from there', async () => {
    const { isFree } = check([8010]);
    expect(await choosePorts({ webPort: 8010, workerPort: 8011 }, isFree)).toEqual({ webPort: 8012, workerPort: 8013, changed: true });
    expect(await choosePorts({ webPort: 8002, workerPort: 8003 }, check([]).isFree)).toEqual({ webPort: 8002, workerPort: 8003, changed: false });
  });

  it('gives up after 50 pairs with a clear error naming the range it tried', async () => {
    const { isFree, asked } = check(Array.from({ length: 200 }, (_, i) => 8000 + i));
    await expect(choosePorts(SAVED, isFree)).rejects.toThrow(/No free pair of ports.*8000.*8099/);
    expect(MAX_PORT_TRIES).toBe(50);
    expect(asked.filter((port) => port % 2 === 0)).toHaveLength(MAX_PORT_TRIES);
  });

  it('finds a free pair on the fiftieth try, and not on the fifty-first', async () => {
    const lastTry = 8000 + 2 * (MAX_PORT_TRIES - 1);
    const busyBefore = Array.from({ length: MAX_PORT_TRIES - 1 }, (_, i) => 8000 + 2 * i);
    expect(await choosePorts(SAVED, check(busyBefore).isFree)).toEqual({ webPort: lastTry, workerPort: lastTry + 1, changed: true });
    await expect(choosePorts(SAVED, check([...busyBefore, lastTry]).isFree)).rejects.toThrow(/No free pair/);
  });

  it('stops at the end of the port range instead of asking about ports that do not exist', async () => {
    const { isFree, asked } = check([65000]);
    await expect(choosePorts({ webPort: 65000, workerPort: 65001 }, isFree)).resolves.toEqual({ webPort: 65002, workerPort: 65003, changed: true });
    const top = check(Array.from({ length: 40 }, (_, i) => 65500 + i));
    await expect(choosePorts({ webPort: 65500, workerPort: 65501 }, top.isFree)).rejects.toThrow(/No free pair of ports/);
    expect(Math.max(...asked, ...top.asked)).toBeLessThanOrEqual(65535);
  });

  it('a check that throws is an error of the caller, not a free port', async () => {
    const isFree = (): Promise<boolean> => Promise.reject(new Error('probe failed'));
    await expect(choosePorts(SAVED, isFree)).rejects.toThrow('probe failed');
  });
});
