// The shell's reader of the config folder's lock: the worker's own evidence in the worker's own order, a lock that cannot be read held, and a test that reads the worker's
// source so the copy cannot drift from `heldBy` of apps/worker/src/config-dir.ts. The Linux rules (the boot id and the two start times) are also run through the worker's own
// lock acquisition, so the answer the shell gives for a record is the one the worker gives.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlreadyRunning, acquireInstanceLock } from '../../worker/src/config-dir.ts';
import { BOOT_SLACK_MS, PROOF_TIMEOUT_MS, lockIsHeld, lockPipeName, lockTokenOf, somethingListensOn } from './lock-reader.ts';
import type { LockEvidence } from './lock-reader.ts';

const NOW = new Date('2026-11-21T12:00:00.000Z');
const UPTIME_S = 3600;
/** The token of a lock as the worker makes it (a random UUID). */
const TOKEN = '0b9c1f64-3d7e-4a52-9c8e-6f1a2b3c4d5e';
/** A lock as the worker writes it on Windows: its pid, start, a token and `proof: "pipe"`. */
const lockOf = (over: Record<string, unknown> = {}): string => JSON.stringify({ pid: 4242, started: '2026-11-21T11:30:00.000Z', token: TOKEN, proof: 'pipe', ...over });

function held(text: string | undefined, over: Partial<LockEvidence> = {}): Promise<boolean> {
  return lockIsHeld({ read: () => Promise.resolve(text), isAlive: () => true, now: () => NOW, uptimeS: () => UPTIME_S, ...over });
}

describe('lockIsHeld: the worker\'s evidence, in the worker\'s order', () => {
  it('is false with no lock, and when the pid is gone (nothing else is asked)', async () => {
    const pipe = vi.fn(() => Promise.resolve(true));
    expect(await held(undefined, { pipeAnswers: pipe })).toBe(false);
    expect(await held(lockOf(), { isAlive: () => false, pipeAnswers: pipe })).toBe(false);
    expect(pipe).not.toHaveBeenCalled();
  });

  it('a stale lock whose pid is ALIVE (a stranger took it) reads free when its pipe does not exist: whatever the pid says', async () => {
    const asked: string[] = [];
    expect(await held(lockOf(), { isAlive: () => true, pipeAnswers: (token) => (asked.push(token), Promise.resolve(false)) })).toBe(false);
    expect(asked).toEqual([TOKEN]);
  });

  it('a live holder whose pipe answers reads held, even when its start is before the boot', async () => {
    expect(await held(lockOf({ started: '2020-01-01T00:00:00.000Z' }), { pipeAnswers: () => Promise.resolve(true) })).toBe(true);
  });

  it('the pipe is only asked for a lock that says proof "pipe" and has a token, and when the shell can ask', async () => {
    const pipe = vi.fn(() => Promise.resolve(false));
    expect(await held(lockOf({ proof: undefined }), { pipeAnswers: pipe })).toBe(true);
    expect(await held(lockOf({ token: undefined }), { pipeAnswers: pipe })).toBe(true);
    expect(await held(lockOf())).toBe(true);
    expect(pipe).not.toHaveBeenCalled();
  });

  it('a pipe lock whose token is not the shape of a random UUID is held without asking any pipe (the token goes into the pipe\'s name)', async () => {
    const pipe = vi.fn(() => Promise.resolve(false));
    for (const token of ['tok-1', '', '..\\evil', `${TOKEN}\\x`, TOKEN.slice(1)]) expect(await held(lockOf({ token }), { pipeAnswers: pipe }), token).toBe(true);
    expect(pipe).not.toHaveBeenCalled();
    // Lower case only, as the worker's rule is: an upper-case spelling is not what randomUUID makes.
    expect(await held(lockOf({ token: TOKEN.toUpperCase() }), { pipeAnswers: pipe })).toBe(true);
    expect(pipe).not.toHaveBeenCalled();
    expect(await held(lockOf({ token: TOKEN }), { pipeAnswers: pipe })).toBe(false);
    expect(pipe).toHaveBeenCalledTimes(1);
  });

  it('with no pipe proof, a lock that started before the machine booted (beyond the slack) reads free; one within the slack, or after the boot, reads held', async () => {
    const beforeBoot = new Date(NOW.getTime() - UPTIME_S * 1000 - BOOT_SLACK_MS - 1000).toISOString();
    const withinSlack = new Date(NOW.getTime() - UPTIME_S * 1000 - BOOT_SLACK_MS + 1000).toISOString();
    expect(await held(lockOf({ proof: undefined, started: beforeBoot }))).toBe(false);
    expect(await held(lockOf({ proof: undefined, started: withinSlack }))).toBe(true);
    expect(await held(lockOf({ proof: undefined }))).toBe(true);
  });

  it('with no pipe proof and no `started`, the pid alone decides: held (the worker\'s own last rule)', async () => {
    expect(await held(JSON.stringify({ pid: 4242 }))).toBe(true);
  });

  it('with no boot id and no start time to read (Windows, or a /proc that cannot be read), only the lock\'s own start decides, whatever else the lock says', async () => {
    const old = lockOf({ proof: undefined, started: '2020-01-01T00:00:00.000Z', bootId: 'boot-a', procStart: '777' });
    expect(await held(old)).toBe(false);
    const fresh = lockOf({ proof: undefined, bootId: 'boot-a', procStart: '777' });
    expect(await held(fresh)).toBe(true);
    expect(await held(old, { bootId: () => Promise.resolve(undefined), startTimeOf: () => Promise.resolve(undefined) })).toBe(false);
  });

  it('a lock that cannot be read or understood is held: nothing is proven free', async () => {
    expect(await lockIsHeld({ read: () => Promise.reject(new Error('EBUSY')), isAlive: () => false })).toBe(true);
    for (const text of ['', 'not json', 'null', '[]', '{}', JSON.stringify({ pid: '4242' }), JSON.stringify({ pid: 0 }), JSON.stringify({ pid: 1.5 })]) expect(await held(text, { isAlive: () => false }), text).toBe(true);
  });

  it('a probe that throws is held, never free', async () => {
    expect(await held(lockOf(), { pipeAnswers: () => Promise.reject(new Error('boom')) })).toBe(true);
  });
});

describe('lockIsHeld on Linux: the boot id and the two start times (the worker\'s order)', () => {
  const OLD = '2020-01-01T00:00:00.000Z';
  const boot = (id: string | undefined): Partial<LockEvidence> => ({ bootId: () => Promise.resolve(id) });
  const started = (ticks: string | undefined): Partial<LockEvidence> => ({ startTimeOf: () => Promise.resolve(ticks) });

  it('another boot id is stale, and the same boot id is held without asking the clock', async () => {
    const old = lockOf({ proof: undefined, started: OLD, bootId: 'boot-a' });
    expect(await held(old, boot('boot-b'))).toBe(false);
    expect(await held(old, boot('boot-a'))).toBe(true);
  });

  it('two start times tell the pid from one that was taken: equal is held, different is a stranger on the pid', async () => {
    const timed = lockOf({ proof: undefined, bootId: 'boot-a', procStart: '777' });
    expect(await held(timed, { ...boot('boot-a'), ...started('777') })).toBe(true);
    expect(await held(timed, { ...boot('boot-a'), ...started('888') })).toBe(false);
    expect(await held(timed, { ...boot('boot-a'), ...started(undefined) })).toBe(true);
  });

  it('the start times decide before the boot id says "the same", and a different boot id before the start times', async () => {
    const timed = lockOf({ proof: undefined, started: OLD, bootId: 'boot-a', procStart: '777' });
    expect(await held(timed, { ...boot('boot-a'), ...started('888') })).toBe(false);
    expect(await held(timed, { ...boot('boot-b'), ...started('777') })).toBe(false);
    expect(await held(timed, { ...boot(undefined), ...started('777') })).toBe(true);
    expect(await held(timed, { ...boot(undefined), ...started('888') })).toBe(false);
  });

  it('with no boot id of the lock\'s own, or none to compare, the start against the boot decides last', async () => {
    const beforeBoot = new Date(NOW.getTime() - UPTIME_S * 1000 - BOOT_SLACK_MS - 1000).toISOString();
    expect(await held(lockOf({ proof: undefined, started: beforeBoot }), { ...boot('boot-a'), ...started(undefined) })).toBe(false);
    expect(await held(lockOf({ proof: undefined, started: beforeBoot, bootId: 'boot-a' }), { ...boot(undefined), ...started(undefined) })).toBe(false);
    expect(await held(lockOf({ proof: undefined }), { ...boot('boot-a'), ...started(undefined) })).toBe(true);
  });

  it('a pipe proof is asked before the boot id, and a stale boot id does not undo an answering pipe', async () => {
    const answering = lockOf({ started: OLD, bootId: 'boot-a', procStart: '777' });
    expect(await held(answering, { ...boot('boot-b'), ...started('888'), pipeAnswers: () => Promise.resolve(true) })).toBe(true);
    expect(await held(answering, { ...boot('boot-a'), ...started('777'), pipeAnswers: () => Promise.resolve(false) })).toBe(false);
  });

  it('a lock that names a boot id and a start time is held when the boot id cannot be read, and held when the start time cannot be read, never free', async () => {
    const timed = lockOf({ proof: undefined, bootId: 'boot-a', procStart: '777' });
    expect(await held(timed, { bootId: () => Promise.reject(new Error('EACCES')) })).toBe(true);
    expect(await held(timed, { ...boot('boot-a'), startTimeOf: () => Promise.reject(new Error('EACCES')) })).toBe(true);
  });
});

describe('lockIsHeld answers what the worker\'s own lock acquisition answers for the same record (the worker is run)', () => {
  const folders: string[] = [];
  afterEach(async () => {
    await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
  });

  /** True when the worker refuses to start beside the lock (held), false when it takes the lock over (stale). */
  async function workerHolds(record: Record<string, unknown>, own: { bootId?: string; start?: string }): Promise<boolean> {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'aim-worker-lock-'));
    folders.push(folder);
    await writeFile(path.join(folder, 'aim.lock'), JSON.stringify(record));
    try {
      const release = await acquireInstanceLock(folder, {
        pid: 7,
        now: () => NOW,
        uptimeS: () => UPTIME_S,
        isAlive: () => true,
        bootIdOf: () => own.bootId,
        startTimeOf: (pid) => (pid === 4242 ? own.start : undefined),
        sleep: () => Promise.resolve(),
        log: () => undefined,
      });
      await release();
      return false;
    } catch (e) {
      if (e instanceof AlreadyRunning) return true;
      throw e;
    }
  }

  const beforeBoot = new Date(NOW.getTime() - UPTIME_S * 1000 - BOOT_SLACK_MS - 1000).toISOString();
  const cases: Array<[string, Record<string, unknown>, { bootId?: string; start?: string }, boolean]> = [
    ['another boot id', { pid: 4242, started: '2026-11-21T11:30:00.000Z', bootId: 'boot-a' }, { bootId: 'boot-b' }, false],
    ['the same boot id, a start long before this boot', { pid: 4242, started: beforeBoot, bootId: 'boot-a' }, { bootId: 'boot-a' }, true],
    ['the same start time', { pid: 4242, started: beforeBoot, bootId: 'boot-a', procStart: '777' }, { bootId: 'boot-a', start: '777' }, true],
    ['another start time (the pid was taken)', { pid: 4242, started: '2026-11-21T11:30:00.000Z', bootId: 'boot-a', procStart: '777' }, { bootId: 'boot-a', start: '888' }, false],
    ['no start time to read, the same boot id', { pid: 4242, started: beforeBoot, bootId: 'boot-a', procStart: '777' }, { bootId: 'boot-a' }, true],
    ['no boot id to read, a start long before this boot', { pid: 4242, started: beforeBoot, bootId: 'boot-a' }, {}, false],
    ['nothing to read, a recent start', { pid: 4242, started: '2026-11-21T11:30:00.000Z' }, {}, true],
    ['nothing to read, a start long before this boot', { pid: 4242, started: beforeBoot }, {}, false],
  ];

  it.each(cases)('%s', async (_title, record, own, expected) => {
    const mine = await lockIsHeld({
      read: () => Promise.resolve(JSON.stringify(record)),
      isAlive: () => true,
      bootId: () => Promise.resolve(own.bootId),
      startTimeOf: () => Promise.resolve(own.start),
      now: () => NOW,
      uptimeS: () => UPTIME_S,
    });
    expect(mine).toBe(expected);
    expect(await workerHolds(record, own)).toBe(expected);
  });
});

describe('lockTokenOf', () => {
  it('is the token a lock names, and undefined for a lock that names none or is not one', () => {
    expect(lockTokenOf(lockOf())).toBe(TOKEN);
    expect(lockTokenOf(lockOf({ token: undefined }))).toBeUndefined();
    for (const text of ['', 'not json', 'null', '{}', JSON.stringify({ pid: 0, token: 'x' })]) expect(lockTokenOf(text), text).toBeUndefined();
  });
});

describe('somethingListensOn and lockPipeName (real sockets)', () => {
  it('names the pipe the worker names on Windows, and the socket file in the temp folder it names on Linux', () => {
    expect(lockPipeName('abc', 'win32')).toBe(String.raw`\\.\pipe\aim-lock-abc`);
    expect(lockPipeName('abc', 'linux')).toBe(path.join(os.tmpdir(), 'aim-lock-abc.sock'));
  });

  it('answers true for something that listens, false for a name that does not exist', async () => {
    // A pipe on a Windows host; a socket file in the temp folder on any other.
    const unique = `lock-reader-test-${process.pid}-${Date.now()}`;
    const name = lockPipeName(unique, process.platform === 'win32' ? 'win32' : 'linux');
    expect(await somethingListensOn(name)).toBe(false);
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(name, resolve));
    try {
      expect(await somethingListensOn(name)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('the copy and the worker\'s rules cannot drift (the worker\'s source is read)', () => {
  const worker = readFileSync(new URL('../../worker/src/config-dir.ts', import.meta.url), 'utf8');
  const squash = (text: string): string => text.replaceAll(/\s+/g, ' ').trim();

  it('has the same constants and the same pipe name', () => {
    expect(worker).toContain(`export const BOOT_SLACK_MS = ${BOOT_SLACK_MS / 60_000} * 60_000;`);
    expect(worker).toContain(`const PROOF_TIMEOUT_MS = ${PROOF_TIMEOUT_MS};`);
    const name = squash("platform === 'win32' ? String.raw`\\\\.\\pipe\\aim-lock-` + token : path.join(os.tmpdir(), `aim-lock-${token}.sock`)");
    expect(squash(worker)).toContain(name);
    expect(squash(readFileSync(new URL('./lock-reader.ts', import.meta.url), 'utf8'))).toContain(name);
  });

  it('decides in the same order: the pid, the pipe, the boot id, the two start times, the same boot id, the start against the boot', () => {
    const body = /async function heldBy\([^)]*\): Promise<boolean> \{([\s\S]*?)\n\}/.exec(worker)?.[1];
    expect(body).toBeDefined();
    const rules = squash(body ?? '');
    const copy = readFileSync(new URL('./lock-reader.ts', import.meta.url), 'utf8');
    const copyBody = squash(/async function heldBy\([^)]*\): Promise<boolean> \{([\s\S]*?)\n\}/.exec(copy)?.[1] ?? '');
    // The worker's rules, each pinned as the worker writes it; the copy keeps the same tests in the same order (its probes are optional, hence the optional calls).
    const worker5 = [
      '!p.isAlive(holder.pid)) return false',
      "holder.proof === 'pipe' && holder.token !== undefined && p.proof !== undefined",
      'return await p.proof.answers(holder.token)',
      'holder.bootId !== undefined && p.bootId !== undefined && holder.bootId !== p.bootId) return false',
      'p.startTimeOf(holder.pid)',
      'holder.procStart !== undefined && now !== undefined) return now === holder.procStart',
      'holder.bootId !== undefined && holder.bootId === p.bootId) return true',
      'return !startedBeforeBoot(holder.started, p)',
    ];
    let at = -1;
    for (const rule of worker5) {
      const found = rules.indexOf(rule, at + 1);
      expect(found, `the worker's rule "${rule}" is still in its place`).toBeGreaterThan(at);
      at = found;
    }
    const copy5 = [
      'if (!e.isAlive(holder.pid)) return false',
      "holder.proof === 'pipe' && holder.token !== undefined && e.pipeAnswers !== undefined",
      'return await e.pipeAnswers(holder.token)',
      'holder.bootId !== undefined && bootId !== undefined && holder.bootId !== bootId) return false',
      'await e.startTimeOf?.(holder.pid)',
      'holder.procStart !== undefined && now !== undefined) return now === holder.procStart',
      'holder.bootId !== undefined && holder.bootId === bootId) return true',
      'return !startedBeforeBoot(holder.started, e)',
    ];
    at = -1;
    for (const rule of copy5) {
      const found = copyBody.indexOf(rule, at + 1);
      expect(found, `the copy's rule "${rule}" is in the worker's order`).toBeGreaterThan(at);
      at = found;
    }
  });

  // Batch D's rule (the worker's `heldBy`). It is not a skipped case: until batch D is merged into this branch the worker's source has no such rule and this case FAILS; after the merge a rename or removal of the rule fails it.
  it('has the same token rule: the same shape, lower case only, and held without asking a pipe, inside the pipe branch', () => {
    const shape = 'const TOKEN_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;';
    const check = 'if (!TOKEN_SHAPE.test(holder.token)) return true;';
    const copy = readFileSync(new URL('./lock-reader.ts', import.meta.url), 'utf8');
    for (const [name, source] of [['the worker', worker], ['the copy', copy]] as const) {
      const text = squash(source);
      const at = text.indexOf(check);
      expect(text, `${name} has the shape`).toContain(shape);
      expect(at, `${name} has the check`).toBeGreaterThan(-1);
      expect(at, `${name}'s check is inside the pipe branch`).toBeGreaterThan(text.indexOf("holder.proof === 'pipe' && holder.token !== undefined"));
      expect(text.indexOf('return await', at), `${name}'s check comes before the pipe is asked`).toBeGreaterThan(at);
    }
  });

  it('reads the lock\'s pid the same way: a positive whole number, or the text is no lock', () => {
    const pidTest = "typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0";
    const copy = readFileSync(new URL('./lock-reader.ts', import.meta.url), 'utf8');
    expect(squash(worker)).toContain(pidTest);
    expect(squash(copy)).toContain(pidTest);
  });

  it('reads the lock\'s start the same way: a start that is missing or not a date is not "before the boot"', () => {
    expect(squash(worker)).toContain('const at = started === undefined ? Number.NaN : Date.parse(started); return at < p.now().getTime() - p.uptimeS() * 1000 - BOOT_SLACK_MS;');
  });
});
