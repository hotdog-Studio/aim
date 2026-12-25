// The Linux port holder over the machine's real /proc and real sockets (Linux only: /proc is Linux's). Every rule of the reader runs on both machines over made-up tables in
// port-holder-linux.test.ts; this shows that the real tables read as the made-up ones do. Every process here is one this test started, and the reader signals nothing: its signal is a
// function that records.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLinuxPortHolders } from './port-holder-linux.ts';
import type { EndSignal } from './port-holder-linux.ts';
import { parseStat, realProcFs } from './proc-linux.ts';

const CONFIG = path.join(tmpdir(), 'aim-real-holder-config');
const SECRET = 'window-sign-in-secret-7d21';

/** A program that listens on a loopback port of the kernel's choosing, says which one on its first line, and runs until it is ended. */
const LISTENER = "const server = require('node:net').createServer(); server.listen(0, '127.0.0.1', () => { console.log(server.address().port); }); setInterval(() => {}, 1000);";

/** The start time (clock ticks since boot) in the text of a /proc/<pid>/stat. */
const startTicksOf = (stat: string): number | undefined => parseStat(stat)?.startTicks;

const children: ChildProcess[] = [];
/** Grandchildren that this test made (orphans), each with the start time it had when it was recorded; each is ended in the clean-up if it is still that process (a pid can be reused). */
const orphans: Array<{ pid: number; started: number | undefined }> = [];
const folders: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const { pid, started } of orphans.splice(0)) {
    try {
      if (startTicksOf(readFileSync(`/proc/${pid}/stat`, 'utf8')) === started) process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

/** The environment of the listeners: the shell's own, the config folder they were started for and a secret the reader must never keep. */
const environment = (configDir: string | null): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'AIM_CONFIG_DIR')),
  ...(configDir === null ? {} : { AIM_CONFIG_DIR: configDir }),
  AIM_WEB_SECRET: SECRET,
});

/** Starts the listener as a process of this test and resolves with it and its port. */
async function startListener(configDir: string | null = CONFIG): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ['-e', LISTENER], { stdio: ['ignore', 'pipe', 'inherit'], env: environment(configDir) });
  children.push(child);
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.stdout?.once('data', (chunk: Buffer) => resolve(Number(String(chunk).trim())));
  });
  return { child, port };
}

/** Starts the listener through an intermediate process that ends at once, so that the listener is an orphan; resolves with its port and pid. */
async function startOrphan(): Promise<{ port: number; pid: number }> {
  const parent = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(LISTENER)}], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); child.stdout.once('data', (chunk) => { console.log(String(chunk).trim()); console.log(child.pid); child.stdout.destroy(); child.unref(); process.exit(0); });`;
  const intermediate = spawn(process.execPath, ['-e', parent], { stdio: ['ignore', 'pipe', 'inherit'], env: environment(CONFIG) });
  children.push(intermediate);
  const text = await new Promise<string>((resolve, reject) => {
    let all = '';
    intermediate.once('error', reject);
    intermediate.stdout.on('data', (chunk: Buffer) => (all += String(chunk)));
    intermediate.once('close', () => resolve(all));
  });
  const [port, pid] = text.trim().split('\n').map(Number) as [number, number];
  orphans.push({ pid, started: startTicksOf(readFileSync(`/proc/${pid}/stat`, 'utf8')) });
  return { port, pid };
}

/** The reader over the real /proc whose signal records what it is asked and sends nothing. */
function holdersOf(serverNode: string, configDir: string = CONFIG) {
  const signal = vi.fn<(pid: number, sig: EndSignal) => void>();
  const portHolders = createLinuxPortHolders({ proc: realProcFs, serverNode, configDir, uid: process.getuid?.() ?? -1, lockHeld: () => Promise.resolve(false), signal, sleep: () => Promise.resolve() });
  return { portHolders, signal };
}

/** The start time of a process by its pid, or undefined when /proc has none. */
async function startOf(pid: number): Promise<string | undefined> {
  try {
    const stat = parseStat(await realProcFs.readText(`/proc/${pid}/stat`));
    return stat === undefined ? undefined : String(stat.startTicks);
  } catch {
    return undefined;
  }
}

/** A free loopback port: bound for an instant and given back. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe.skipIf(process.platform !== 'linux')('the Linux port holder over the real /proc (Linux only: /proc and its sockets)', () => {
  it('names a listener this test started on a free port, with its program, its user and its start time, and no program on another port; it signals nothing', async () => {
    const mine = await startListener();
    const other = await startListener();
    const { portHolders, signal } = holdersOf(process.execPath);
    const found = await portHolders.find(mine.port);
    const real = await realpath(process.execPath);
    expect(found).toHaveLength(1);
    expect(found?.[0]).toMatchObject({ pid: mine.child.pid, path: real, name: path.basename(real), owner: String(process.getuid?.()), started: await startOf(mine.child.pid ?? 0), configDir: CONFIG });
    expect(found?.[0]?.parent?.path).toBe(real);
    expect((await portHolders.find(other.port))?.map((holder) => holder.pid)).toEqual([other.child.pid]);
    expect(await portHolders.find(await freePort())).toEqual([]);
    expect(signal).not.toHaveBeenCalled();
    expect(mine.child.exitCode).toBeNull();
  }, 20_000);

  it('keeps no value of the listener\'s environment but its config folder: the secret is in nothing it names', async () => {
    const mine = await startListener();
    const found = await holdersOf(process.execPath).portHolders.find(mine.port);
    expect(JSON.stringify(found)).not.toContain(SECRET);
  }, 20_000);

  it('is a program of this install but not a leftover while its parent is a live Node of the same install that began before it', async () => {
    const mine = await startListener();
    const { portHolders, signal } = holdersOf(process.execPath);
    const found = (await portHolders.find(mine.port)) ?? [];
    expect(portHolders.ofThisInstall(found)).toBe(true);
    expect(portHolders.looksOwn(found)).toBe(false);
    expect(await portHolders.end(found)).toBe(false);
    expect(signal).not.toHaveBeenCalled();
    expect(mine.child.exitCode).toBeNull();
    expect(mine.child.signalCode).toBeNull();
  }, 20_000);

  it('is not this install\'s when it was started for another config folder, or for none, and when the server Node is another program', async () => {
    const elsewhere = await startListener(path.join(CONFIG, 'other'));
    const bare = await startListener(null);
    const mine = await startListener();
    const same = holdersOf(process.execPath);
    for (const port of [elsewhere.port, bare.port]) {
      const found = (await same.portHolders.find(port)) ?? [];
      expect(found).toHaveLength(1);
      expect(same.portHolders.ofThisInstall(found)).toBe(false);
      expect(same.portHolders.looksOwn(found)).toBe(false);
    }
    const another = holdersOf(path.join(path.dirname(process.execPath), 'not-this-node'));
    const found = (await another.portHolders.find(mine.port)) ?? [];
    expect(found).toHaveLength(1);
    expect(another.portHolders.ofThisInstall(found)).toBe(false);
    expect(another.portHolders.looksOwn(found)).toBe(false);
    expect(await another.portHolders.end(found)).toBe(false);
    expect(same.signal).not.toHaveBeenCalled();
    expect(another.signal).not.toHaveBeenCalled();
  }, 20_000);

  it('finds the install\'s Node by its real path when the plan names it through a link', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'aim-holder-link-'));
    folders.push(folder);
    const link = path.join(folder, 'node');
    await symlink(process.execPath, link);
    const mine = await startListener();
    const { portHolders } = holdersOf(link);
    const found = (await portHolders.find(mine.port)) ?? [];
    expect(found[0]?.path).toBe(await realpath(process.execPath));
    expect(portHolders.ofThisInstall(found)).toBe(true);
  }, 20_000);

  it('judges an orphan of this install\'s Node as one to end, and a signal is still not sent while only judging', async () => {
    const { port, pid } = await startOrphan();
    const { portHolders, signal } = holdersOf(process.execPath);
    // The kernel gives an orphan to init or a subreaper a moment after its parent ends.
    const found = await vi.waitFor(
      async () => {
        const now = (await portHolders.find(port)) ?? [];
        if (!portHolders.looksOwn(now)) throw new Error('not an orphan yet');
        return now;
      },
      { timeout: 20_000, interval: 100 },
    );
    expect(found.map((holder) => holder.pid)).toEqual([pid]);
    expect(portHolders.ofThisInstall(found)).toBe(true);
    expect(signal).not.toHaveBeenCalled();
  }, 40_000);
});
