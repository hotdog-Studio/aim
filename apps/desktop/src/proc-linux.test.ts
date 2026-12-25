// The Linux shell's way into /proc: the parsers on made-up text, the readers on a made-up ProcFs (every path, on both machines), and one real case that only Linux runs.
import { describe, expect, it } from 'vitest';
import { bootIdOf, environOf, namespacesOf, parseStat, parseStatus, realProcFs } from './proc-linux.ts';
import type { ProcFs } from './proc-linux.ts';

/** A /proc made of a table: a path that is not in it fails the way the kernel does (ENOENT). */
function procOf(files: Record<string, string>, links: Record<string, string> = {}): ProcFs & { asked: string[] } {
  const asked: string[] = [];
  const missing = (path: string): Error => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return {
    asked,
    readText: (path) => {
      asked.push(path);
      const text = files[path];
      return text === undefined ? Promise.reject(missing(path)) : Promise.resolve(text);
    },
    readLink: (path) => {
      asked.push(path);
      const target = links[path];
      return target === undefined ? Promise.reject(missing(path)) : Promise.resolve(target);
    },
    list: (path) => {
      asked.push(path);
      return Promise.reject(missing(path));
    },
    realPath: (path) => {
      asked.push(path);
      return Promise.resolve(links[path] ?? path);
    },
  };
}

describe('parseStat and parseStatus', () => {
  const stat = (comm: string): string => `42 (${comm}) S 7 42 42 0 -1 4194560 10 0 0 0 1 1 0 0 20 0 1 0 99887766 1000 100`;

  it('reads the state, the parent and field 22 (the start time) after the LAST bracket, so a name with spaces and brackets cannot shift them', () => {
    expect(parseStat(stat('node'))).toEqual({ state: 'S', ppid: 7, startTicks: 99_887_766 });
    expect(parseStat(stat('a b) S 1 (c'))).toEqual({ state: 'S', ppid: 7, startTicks: 99_887_766 });
    expect(parseStat(stat(') ('))).toEqual({ state: 'S', ppid: 7, startTicks: 99_887_766 });
  });

  it('is undefined for text that is not a stat line', () => {
    for (const text of ['', 'no bracket here', '42 (node) S 7 42', '42 (node) S 7 42 42 0 -1 4194560 10 0 0 0 1 1 0 0 20 0 1 0 notanumber 1', '42 (node) S x 42 42 0 -1 4194560 10 0 0 0 1 1 0 0 20 0 1 0 99887766 1']) {
      expect(parseStat(text), text).toBeUndefined();
    }
  });

  it('reads the real and the effective user ids: the id when both are the same, "real:effective" when they are not', () => {
    expect(parseStatus('Name:\tnode\nPPid:\t7\nUid:\t1000\t1000\t1000\t1000\nGid:\t1\t1\t1\t1\n')).toEqual({ uid: '1000' });
    expect(parseStatus('PPid:\t0\nUid:\t1000\t0\t0\t0\n')).toEqual({ uid: '1000:0' });
  });

  it('is undefined for text with no user line, or one that is not numbers', () => {
    for (const text of ['', 'Name:\tnode\n', 'Uid:\tx\ty\n', 'Uid:\t1000\n', 'NotUid:\t1\t1\n']) expect(parseStatus(text), text).toBeUndefined();
  });
});

describe('environOf', () => {
  it('splits the file on NUL into a map, at the first "=" of each entry', async () => {
    const env = await environOf(procOf({ '/proc/42/environ': 'HOME=/home/a\0AIM_CONFIG_DIR=/x=y\0EMPTY=\0' }), 42);
    expect(env).toEqual(new Map([['HOME', '/home/a'], ['AIM_CONFIG_DIR', '/x=y'], ['EMPTY', '']]));
  });

  it('leaves out an entry with no name or no "=", and keeps the first of a name given twice', async () => {
    const env = await environOf(procOf({ '/proc/42/environ': 'noequals\0=novalue\0\0A=1\0A=2\0' }), 42);
    expect(env).toEqual(new Map([['A', '1']]));
  });

  it('is an empty map for a process with an empty environment', async () => {
    expect(await environOf(procOf({ '/proc/42/environ': '' }), 42)).toEqual(new Map());
  });

  it('is undefined when the file cannot be read (another user\'s process, a process that has gone) and for a pid that is no process id', async () => {
    const proc = procOf({});
    expect(await environOf(proc, 42)).toBeUndefined();
    expect(await environOf(procOf({ '/proc/42/environ': 'A=1' }), 42.5)).toBeUndefined();
    expect(await environOf(proc, 0)).toBeUndefined();
    expect(await environOf(proc, -1)).toBeUndefined();
    expect(await environOf(proc, Number.NaN)).toBeUndefined();
    expect(proc.asked).toEqual(['/proc/42/environ']);
  });
});

describe('bootIdOf', () => {
  it('is the kernel\'s boot id without its line end, and undefined when it cannot be read or is empty', async () => {
    const id = '0b9c1f64-3d7e-4a52-9c8e-6f1a2b3c4d5e';
    expect(await bootIdOf(procOf({ '/proc/sys/kernel/random/boot_id': `${id}\n` }))).toBe(id);
    expect(await bootIdOf(procOf({}))).toBeUndefined();
    expect(await bootIdOf(procOf({ '/proc/sys/kernel/random/boot_id': '\n' }))).toBeUndefined();
  });
});

describe('namespacesOf', () => {
  it('is the mount and the pid namespace a process is in', async () => {
    const proc = procOf({}, { '/proc/42/ns/mnt': 'mnt:[4026531841]', '/proc/42/ns/pid': 'pid:[4026531836]' });
    expect(await namespacesOf(proc, 42)).toEqual({ mnt: 'mnt:[4026531841]', pid: 'pid:[4026531836]' });
  });

  it('is undefined when either cannot be read (another user\'s process), and for a pid that is no process id', async () => {
    expect(await namespacesOf(procOf({}, { '/proc/42/ns/mnt': 'mnt:[1]' }), 42)).toBeUndefined();
    expect(await namespacesOf(procOf({}, { '/proc/42/ns/pid': 'pid:[1]' }), 42)).toBeUndefined();
    expect(await namespacesOf(procOf({}, { '/proc/0/ns/mnt': 'mnt:[1]', '/proc/0/ns/pid': 'pid:[1]' }), 0)).toBeUndefined();
  });
});

describe.skipIf(process.platform !== 'linux')('the real /proc (Linux only: this process\'s own files; Windows has no /proc)', () => {
  it('reads the stat and the status of this very process', async () => {
    const stat = parseStat(await realProcFs.readText('/proc/self/stat'));
    expect(stat?.ppid).toBe(process.ppid);
    expect(stat?.startTicks).toBeGreaterThan(0);
    expect(parseStatus(await realProcFs.readText('/proc/self/status'))?.uid).toBe(String(process.getuid?.()));
  });

  it('reads the boot id (36 characters), the environment and the namespaces', async () => {
    expect(await bootIdOf(realProcFs)).toHaveLength(36);
    // /proc/self/environ is the environment the process started with, which a change of `process.env` since then does not touch: only that it is read, not what is in it.
    expect((await environOf(realProcFs, process.pid))?.size).toBeGreaterThan(0);
    expect((await namespacesOf(realProcFs, process.pid))?.mnt).toMatch(/^mnt:\[\d+\]$/);
  });

  it('reads a link and lists a folder', async () => {
    expect((await realProcFs.readLink('/proc/self/exe')).startsWith('/')).toBe(true);
    expect(await realProcFs.list('/proc/self/fd')).toContain('0');
  });
});
