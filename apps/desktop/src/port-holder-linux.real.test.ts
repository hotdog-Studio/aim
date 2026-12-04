import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPortHolders } from './port-holder.ts';
import type { PortHolder } from './port-holder.ts';
import { createLinuxPortHolders, parseStat } from './port-holder-linux.ts';
import { currentUid, procFs } from './port-holder-system.ts';

/** A program that listens on a loopback port of the kernel's choosing, says which one on its first line, and runs until it is ended. `ignore` makes it ignore SIGTERM. */
const listener = (ignore: boolean): string =>
  `const server = require('node:net').createServer(); ${ignore ? "process.on('SIGTERM', () => {});" : ''} server.listen(0, '127.0.0.1', () => { console.log(server.address().port); }); setInterval(() => {}, 1000);`;

/** Starts the listener as its own process (this test's child) and resolves with it and its port. */
async function startListener(options: SpawnOptions = {}, ignore = false): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ['-e', listener(ignore)], { stdio: ['ignore', 'pipe', 'inherit'], ...options });
  children.push(child);
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.stdout?.once('data', (chunk: Buffer) => resolve(Number(String(chunk).trim())));
  });
  return { child, port };
}

const children: ChildProcess[] = [];
/** Pids of grandchildren that this test made (orphans); each is ended in the clean-up unless a case has SEEN it gone (`seenGone` drops it: a pid that is gone may be anyone's by then, and is never signalled). */
const orphans: number[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const pid of orphans.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
});

const uid = String(process.getuid?.());
const noPrograms = (): Promise<string> => Promise.reject(new Error('no program is started'));
const holdersOf = (serverNode: string) => createPortHolders({ platform: 'linux', env: process.env, run: noPrograms, serverNode, userSid: () => Promise.resolve(undefined), user: currentUid(process.getuid?.bind(process)), lockHeld: () => Promise.resolve(false), proc: procFs });

/** The start time and state of a process by its pid, or undefined when /proc has none. */
async function stateOf(pid: number): Promise<{ state: string; started: string } | undefined> {
  try {
    return parseStat(await procFs.readText(`/proc/${pid}/stat`));
  } catch {
    return undefined;
  }
}

/** True when the process is gone: no /proc entry, or a zombie that nothing has reaped yet. */
const isGone = async (pid: number): Promise<boolean> => {
  const now = await stateOf(pid);
  return now === undefined || now.state === 'Z';
};

/** Whether the orphan `pid` is gone; when it is, it leaves the clean-up's list, so the clean-up never signals a pid this case has seen end. */
async function seenGone(pid: number): Promise<boolean> {
  const gone = await isGone(pid);
  if (gone && orphans.includes(pid)) orphans.splice(orphans.indexOf(pid), 1);
  return gone;
}

/** A free loopback port: bound for an instant and given back. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/**
 * The holder reader over the machine's real /proc and real sockets (Linux only: /proc is Linux's). Every rule of it runs on both machines over made-up tables in port-holder-linux.test.ts;
 * this is what shows that the real tables read as the made-up ones do. Every process here is one this test started.
 */
describe.skipIf(process.platform !== 'linux')('the Linux port holder over the real /proc (Linux only: /proc and its sockets)', () => {
  it('finds a listener started by this user, with its program and its start time, and not a program on another port', async () => {
    const mine = await startListener();
    const other = await startListener();
    const found = await holdersOf(process.execPath).find(mine.port);
    const real = await realpath(process.execPath);
    expect(found).toHaveLength(1);
    expect(found?.[0]).toMatchObject({ pid: mine.child.pid, path: real, name: path.basename(real), owner: uid, started: (await stateOf(mine.child.pid ?? 0))?.started });
    expect(found?.[0]?.parent?.path).toBe(real);
    expect((await holdersOf(process.execPath).find(other.port))?.map((holder) => holder.pid)).toEqual([other.child.pid]);
    expect(await holdersOf(process.execPath).find(await freePort())).toEqual([]);
  }, 20_000);

  it('is not a leftover while its parent is a live Node of the same install that began before it, and nothing is signalled', async () => {
    const mine = await startListener();
    const holders = holdersOf(process.execPath);
    const found = (await holders.find(mine.port)) ?? [];
    expect(holders.ofThisInstall(found)).toBe(true);
    expect(holders.looksOwn(found)).toBe(false);
    expect(await holders.end(found)).toBe(false);
    expect((await stateOf(mine.child.pid ?? 0))?.state).not.toBe('Z');
    expect(mine.child.exitCode).toBeNull();
    expect(mine.child.signalCode).toBeNull();
  });

  it('is not own when the server Node is another program', async () => {
    const mine = await startListener();
    const holders = holdersOf(path.join(path.dirname(process.execPath), 'not-this-node'));
    const found = (await holders.find(mine.port)) ?? [];
    expect(found).toHaveLength(1);
    expect(holders.looksOwn(found)).toBe(false);
    expect(holders.ofThisInstall(found)).toBe(false);
    expect(await holders.end(found)).toBe(false);
    expect(mine.child.exitCode).toBeNull();
  });

  /** Starts the listener through an intermediate process that ends at once, so that the listener is an orphan; resolves with its port and pid. */
  async function startOrphan(ignore: boolean): Promise<{ port: number; pid: number }> {
    const parent = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(listener(ignore))}], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); child.stdout.once('data', (chunk) => { console.log(String(chunk).trim()); console.log(child.pid); child.stdout.destroy(); child.unref(); process.exit(0); });`;
    const intermediate = spawn(process.execPath, ['-e', parent], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(intermediate);
    const text = await new Promise<string>((resolve, reject) => {
      let all = '';
      intermediate.once('error', reject);
      intermediate.stdout.on('data', (chunk: Buffer) => (all += String(chunk)));
      intermediate.once('close', () => resolve(all));
    });
    const [port, pid] = text.trim().split('\n').map(Number) as [number, number];
    orphans.push(pid);
    return { port, pid };
  }

  it('ends an orphan of this install\'s Node with a SIGTERM, after reading it again', async () => {
    const { port, pid } = await startOrphan(false);
    const holders = holdersOf(process.execPath);
    // The kernel gives an orphan to init or a subreaper a moment after its parent ends.
    const found = await vi.waitFor(async () => {
      const now = (await holders.find(port)) ?? [];
      if (!holders.looksOwn(now)) throw new Error('not an orphan yet');
      return now;
    }, { timeout: 20_000, interval: 100 });
    expect(found.map((holder: PortHolder) => holder.pid)).toEqual([pid]);
    expect(await holders.end(found)).toBe(true);
    expect(await seenGone(pid)).toBe(true);
    // The kernel lets go of a dead program's socket a moment after the program is gone (the shell waits for the port in the same way).
    await vi.waitFor(async () => expect(await holdersOf(process.execPath).find(port)).toEqual([]), { timeout: 10_000, interval: 50 });
  }, 40_000);

  it('ends an orphan that ignores SIGTERM with a SIGKILL after the bound, and not before', async () => {
    const { port, pid } = await startOrphan(true);
    const holders = createLinuxPortHolders({ serverNode: process.execPath, user: currentUid(process.getuid?.bind(process)), lockHeld: () => Promise.resolve(false), proc: procFs }, 1500);
    const found = await vi.waitFor(async () => {
      const now = (await holders.find(port)) ?? [];
      if (!holders.looksOwn(now)) throw new Error('not an orphan yet');
      return now;
    }, { timeout: 20_000, interval: 100 });
    const started = performance.now();
    expect(await holders.end(found)).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1400);
    expect(await seenGone(pid)).toBe(true);
  }, 40_000);
});

/**
 * The same table read as ANOTHER user's program shows in it: the listener of a user the reader cannot see into is a socket with no readable holder. Needs root, to start the programs as two
 * users (the lane runs as the node user, where it is skipped; it was run with `docker run --user root` in the local lane image, no network).
 */
describe.skipIf(process.platform !== 'linux' || process.getuid?.() !== 0)('the Linux port holder as one user, over the sockets of two (Linux, as root only: it starts programs as two users)', () => {
  it('finds the listener of its own user, cannot name the listener of another, and finds nothing on a free port', async () => {
    const mine = await startListener({ uid: 1000, gid: 1000 });
    const theirs = await startListener({ uid: 1001, gid: 1001 });
    const free = await freePort();
    const finder = [
      "Promise.all([import(process.argv[1]), import(process.argv[2])]).then(async ([holders, system]) => {",
      "  const reader = holders.createPortHolders({ platform: 'linux', env: process.env, run: () => Promise.reject(new Error('no program')), serverNode: process.execPath, userSid: () => Promise.resolve(undefined), user: system.currentUid(process.getuid.bind(process)), lockHeld: () => Promise.resolve(false), proc: system.procFs });",
      '  const answers = await Promise.all(process.argv.slice(3).map(async (port) => [port, (await reader.find(Number(port))) ?? "unnamed"]));',
      '  console.log(JSON.stringify(Object.fromEntries(answers)));',
      '});',
    ].join('\n');
    const here = (file: string): string => pathToFileURL(path.join(import.meta.dirname, file)).href;
    const finderRun = spawn(process.execPath, ['-e', finder, here('port-holder.ts'), here('port-holder-system.ts'), String(mine.port), String(theirs.port), String(free)], { uid: 1000, gid: 1000, stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(finderRun);
    const output = await new Promise<string>((resolve, reject) => {
      let all = '';
      finderRun.once('error', reject);
      finderRun.stdout.on('data', (chunk: Buffer) => (all += String(chunk)));
      finderRun.once('close', () => resolve(all));
    });
    const answers = JSON.parse(output.trim().split('\n').at(-1) ?? '{}') as Record<string, PortHolder[] | 'unnamed'>;
    const real = await realpath(process.execPath);
    expect(answers[String(mine.port)]).toEqual([expect.objectContaining({ pid: mine.child.pid, path: real, owner: '1000', started: (await stateOf(mine.child.pid ?? 0))?.started })]);
    expect(answers[String(theirs.port)]).toBe('unnamed');
    expect(answers[String(free)]).toEqual([]);
    expect(theirs.child.exitCode).toBeNull();
  }, 60_000);
});
