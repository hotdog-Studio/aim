// The Linux port holder on made-up /proc tables, on both machines: every rule of the reader is tested here, and port-holder-linux.real.test.ts shows that the real tables read the same way.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { END_BOUND_MS } from './port-holder.ts';
import type { PortHolder } from './port-holder.ts';
import { KILL_WAIT_MS, createLinuxPortHolders, listeningInodes } from './port-holder-linux.ts';
import type { EndSignal } from './port-holder-linux.ts';
import type { ProcFs } from './proc-linux.ts';

const SERVER = '/opt/AIM/resources/aim/node/bin/node';
const CONFIG = '/home/me/.local/share/AIM/config';
const MOUNT = '/tmp/.mount_AIMabc';
const MOUNT_NODE = `${MOUNT}/resources/aim/node/bin/node`;
const UID = 1000;
const ME = '1000';
const STARTED = '7000';
/** A value of the web's environment that must never be kept: the window's sign-in secret. */
const SECRET = 'window-sign-in-secret-0f3a9c';

/** One line of /proc/net/tcp (or tcp6): `host` is the kernel's hex spelling of the local address. */
const row = (host: string, port: number, state: string, inode: number): string =>
  `   0: ${host}:${port.toString(16).toUpperCase().padStart(4, '0')} ${'0'.repeat(host.length)}:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 ffff9d3e8b6a0000 100 0 0 10 0`;
const HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const table = (...rows: string[]): string => [HEADER, ...rows].join('\n') + '\n';
// The kernel's hex for the addresses of the table: 127.0.0.1, 0.0.0.0, 192.168.0.9, ::1 and ::.
const LOOPBACK = '0100007F';
const ANY = '00000000';
const LAN = '0900A8C0';
const LOOPBACK6 = '00000000000000000000000001000000';
const ANY6 = '00000000000000000000000000000000';

interface FakeProcess {
  pid: number;
  ppid?: number;
  /** The program, or `EACCES` when it cannot be read. */
  exe?: string;
  uid?: [number, number];
  started?: string;
  state?: string;
  /** Inodes of the sockets it holds; `denied`: its fd folder cannot be read (another user's process). */
  sockets?: number[];
  denied?: boolean;
  ignoresTerm?: boolean;
  comm?: string;
  /** The id of its mount and pid namespaces (the shell's own is `1`); `nsDenied`: the links cannot be read. */
  ns?: string;
  nsDenied?: boolean;
  /** Its environment; `EACCES` when it cannot be read. A server of this install has the config folder, and the web's own environment has the sign-in secret. */
  env?: Record<string, string> | 'EACCES';
}

const errno = (code: string): Error => Object.assign(new Error(code), { code });
const refused = (error: unknown): Promise<never> => Promise.reject(error instanceof Error ? error : new Error(String(error)));

/** A /proc as a table of processes: reads, links and listings are answered from it, and logged in the order they happen; the signal and the pause are the made-up system's too. */
function fakeProc(initial: FakeProcess[], tables: { tcp?: string | Error; tcp6?: string | Error } = {}, links: Record<string, string> = {}) {
  const procs = new Map(initial.map((p) => [p.pid, { ...p }]));
  const log: string[] = [];
  const signals: Array<[number, string]> = [];
  let slept = 0;
  const live = (pid: number): FakeProcess => {
    const p = procs.get(pid);
    if (p === undefined) throw errno('ENOENT');
    return p;
  };
  const statOf = (p: FakeProcess): string =>
    `${p.pid} (${p.comm ?? 'node'}) ${p.state ?? 'S'} ${p.ppid ?? 1} ${p.pid} ${p.pid} 0 -1 4194560 10 0 0 0 1 1 0 0 20 0 1 0 ${p.started ?? STARTED} 1000 100 18446744073709551615`;
  const statusOf = (p: FakeProcess): string => {
    const [real, effective] = p.uid ?? [UID, UID];
    return `Name:\tnode\nState:\t${p.state ?? 'S'} (sleeping)\nTgid:\t${p.pid}\nPid:\t${p.pid}\nPPid:\t${p.ppid ?? 1}\nUid:\t${real}\t${effective}\t${real}\t${real}\nGid:\t1000\t1000\t1000\t1000\n`;
  };
  const environOf = (p: FakeProcess): string => {
    if (p.env === 'EACCES') throw errno('EACCES');
    const env = p.env ?? { AIM_CONFIG_DIR: CONFIG, AIM_WEB_SECRET: SECRET };
    return Object.entries(env).map(([name, value]) => `${name}=${value}\0`).join('');
  };
  /** What a link of /proc says: the program, a namespace, or a descriptor; throws the error a read of it would. */
  const linkOf = (file: string): string => {
    const ns = /^\/proc\/(\d+|self)\/ns\/(mnt|pid)$/.exec(file);
    if (ns !== null) {
      if (ns[1] === 'self') return `${ns[2]}:[1]`;
      const p = live(Number(ns[1]));
      if (p.nsDenied === true) throw errno('EACCES');
      return `${ns[2]}:[${p.ns ?? '1'}]`;
    }
    const exe = /^\/proc\/(\d+)\/exe$/.exec(file);
    if (exe !== null) {
      const p = live(Number(exe[1]));
      if (p.exe === undefined || p.exe === 'EACCES') throw errno('EACCES');
      return p.exe;
    }
    const fd = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(file);
    if (fd === null) throw errno('ENOENT');
    const inode = live(Number(fd[1])).sockets?.[Number(fd[2]) - 3];
    return inode === undefined ? '/dev/null' : `socket:[${inode}]`;
  };
  const proc: ProcFs = {
    readText: (file) => {
      log.push(`read ${file}`);
      if (file === '/proc/net/tcp' || file === '/proc/net/tcp6') {
        const answer = file === '/proc/net/tcp' ? tables.tcp : tables.tcp6;
        if (answer === undefined) return Promise.reject(errno('ENOENT'));
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      }
      const match = /^\/proc\/(\d+)\/(stat|status|environ)$/.exec(file);
      if (match === null) return Promise.reject(errno('ENOENT'));
      try {
        const p = live(Number(match[1]));
        if (match[2] === 'stat') return Promise.resolve(statOf(p));
        return Promise.resolve(match[2] === 'status' ? statusOf(p) : environOf(p));
      } catch (error) {
        return refused(error);
      }
    },
    readLink: (file) => {
      log.push(`readlink ${file}`);
      try {
        return Promise.resolve(linkOf(file));
      } catch (error) {
        return refused(error);
      }
    },
    list: (dir) => {
      log.push(`list ${dir}`);
      if (dir === '/proc') return Promise.resolve(['net', 'self', ...[...procs.keys()].map(String)]);
      const match = /^\/proc\/(\d+)\/fd$/.exec(dir);
      try {
        if (match === null) throw errno('ENOENT');
        const p = live(Number(match[1]));
        if (p.denied === true) throw errno('EACCES');
        return Promise.resolve(['0', '1', '2', ...(p.sockets ?? []).map((_, index) => String(index + 3))]);
      } catch (error) {
        return refused(error);
      }
    },
    realPath: (file) => Promise.resolve(links[file] ?? file),
  };
  const signal = (pid: number, sig: EndSignal): void => {
    log.push(`signal ${sig} ${pid}`);
    signals.push([pid, sig]);
    const p = procs.get(pid);
    if (p === undefined) throw errno('ESRCH');
    if (sig === 'SIGKILL' || p.ignoresTerm !== true) procs.delete(pid);
  };
  const sleep = (ms: number): Promise<void> => {
    slept += ms;
    return Promise.resolve();
  };
  return { proc, signal, sleep, procs, log, signals, slept: () => slept };
}

function holders(initial: FakeProcess[], tables: Parameters<typeof fakeProc>[1] = { tcp: table() }, over: { uid?: number; links?: Record<string, string>; endBoundMs?: number } = {}) {
  const fake = fakeProc(initial, tables, over.links);
  const lockHeld = vi.fn(() => Promise.resolve(false));
  const deps = { proc: fake.proc, serverNode: SERVER, configDir: CONFIG, uid: over.uid ?? UID, lockHeld, signal: fake.signal, sleep: fake.sleep };
  const portHolders = createLinuxPortHolders(deps, over.endBoundMs);
  return { portHolders, deps, ...fake };
}

const LISTENING = table(row(LOOPBACK, 8000, '0A', 5001));
const ORPHAN: FakeProcess = { pid: 4321, ppid: 1, exe: SERVER, sockets: [5001] };
const OWN: PortHolder = { pid: 4321, name: 'node', path: SERVER, owner: ME, started: STARTED, configDir: CONFIG };
/** A server of an AppImage run: another mount of the same install, which says so in its own environment. */
const MOUNTED: FakeProcess = { ...ORPHAN, exe: MOUNT_NODE, env: { APPDIR: MOUNT, AIM_CONFIG_DIR: CONFIG, AIM_WEB_SECRET: SECRET } };
const MOUNTED_OWN: PortHolder = { ...OWN, path: MOUNT_NODE, appDir: MOUNT };

describe('listeningInodes (the text of /proc/net/tcp and tcp6)', () => {
  it('takes the sockets that LISTEN (state 0A) on the port on 127.0.0.1 or 0.0.0.0, each once', () => {
    const text = table(row(LOOPBACK, 8000, '0A', 11), row(ANY, 8000, '0A', 12), row(ANY, 8000, '0A', 12), row(LOOPBACK, 80, '0A', 13));
    expect(listeningInodes(text, 8000, 'tcp')).toEqual(['11', '12']);
    expect(listeningInodes(text, 80, 'tcp')).toEqual(['13']);
  });

  it('takes ::1 and :: in the IPv6 table, and reads the two tables with their own spellings of an address', () => {
    const text = table(row(LOOPBACK6, 8000, '0A', 21), row(ANY6, 8000, '0A', 22));
    expect(listeningInodes(text, 8000, 'tcp6')).toEqual(['21', '22']);
    expect(listeningInodes(text, 8000, 'tcp')).toEqual([]);
    expect(listeningInodes(table(row(LOOPBACK, 8000, '0A', 23)), 8000, 'tcp6')).toEqual([]);
  });

  it('leaves out a connection, another port that ends in the same digits, another address, and a socket with no inode', () => {
    const text = table(row(LOOPBACK, 8000, '01', 31), row(LOOPBACK, 18_000, '0A', 32), row(LAN, 8000, '0A', 33), row(LOOPBACK, 8000, '0A', 0), row(LOOPBACK, 8000, '06', 34));
    expect(listeningInodes(text, 8000, 'tcp')).toEqual([]);
  });

  it('reads nothing from text that is not a table', () => {
    for (const text of ['', 'sl local_address', '0: 0100007F:1F40 00000000:0000 0A', '  0: 0100007F:1F40 00000000:0000 0A a b c d e e notanumber 1']) expect(listeningInodes(text, 8000, 'tcp')).toEqual([]);
  });
});

describe('find on Linux: the kernel\'s own tables, and nothing sent to the holder', () => {
  it('finds the listener by the inode of its socket and describes it: base name and path of its program, its user id, its start time and the config folder it was started for', async () => {
    const h = holders([ORPHAN, { pid: 99, exe: '/usr/bin/python3', sockets: [9999] }], { tcp: LISTENING, tcp6: table() });
    expect(await h.portHolders.find(8000)).toEqual([OWN]);
  });

  it('keeps no value of the environment but APPDIR and AIM_CONFIG_DIR: the sign-in secret is in no part of what it names', async () => {
    const h = holders([MOUNTED], { tcp: LISTENING });
    const found = await h.portHolders.find(8000);
    expect(found).toEqual([MOUNTED_OWN]);
    expect(JSON.stringify(found)).not.toContain(SECRET);
    expect(h.log.filter((line) => line.includes('environ'))).toEqual(['read /proc/4321/environ']);
  });

  it('reads /proc and nothing else, and sends no signal', async () => {
    const h = holders([ORPHAN], { tcp: LISTENING, tcp6: table() });
    await h.portHolders.find(8000);
    expect(h.log.every((line) => /^(?:read|readlink|list) \/proc(?:\/|$)/.test(line))).toBe(true);
    expect(h.signals).toEqual([]);
  });

  it('describes the parent when one is alive: the parts of it that can be read; a parent that is init (or none) is no parent', async () => {
    const parent: FakeProcess = { pid: 77, ppid: 1, exe: '/usr/bin/bash', started: '6000', env: { HOME: '/home/me' } };
    const live = holders([{ ...ORPHAN, ppid: 77 }, parent], { tcp: LISTENING });
    expect((await live.portHolders.find(8000))?.[0]?.parent).toEqual({ path: '/usr/bin/bash', started: '6000' });
    const hidden = holders([{ ...ORPHAN, ppid: 77 }, { ...parent, exe: 'EACCES' }], { tcp: LISTENING });
    expect((await hidden.portHolders.find(8000))?.[0]?.parent).toEqual({ started: '6000' });
    const init = holders([{ ...ORPHAN, ppid: 1 }, { pid: 1, exe: 'EACCES', uid: [0, 0] }], { tcp: LISTENING });
    expect((await init.portHolders.find(8000))?.[0]?.parent).toBeUndefined();
    const none = holders([{ ...ORPHAN, ppid: 0 }], { tcp: LISTENING });
    expect((await none.portHolders.find(8000))?.[0]?.parent).toBeUndefined();
  });

  it('a parent that is a server names the two environment values it was started with, and nothing else of it', async () => {
    const supervisor: FakeProcess = { pid: 77, ppid: 1, exe: MOUNT_NODE, started: '6000', env: { APPDIR: MOUNT, AIM_CONFIG_DIR: CONFIG, AIM_WEB_SECRET: SECRET } };
    const h = holders([{ ...ORPHAN, ppid: 77 }, supervisor], { tcp: LISTENING });
    const found = await h.portHolders.find(8000);
    expect(found?.[0]?.parent).toEqual({ path: MOUNT_NODE, started: '6000', appDir: MOUNT, configDir: CONFIG });
    expect(JSON.stringify(found)).not.toContain(SECRET);
  });

  it('a parent that is gone by the time it is read is no parent (the holder is an orphan)', async () => {
    const h = holders([{ ...ORPHAN, ppid: 77 }], { tcp: LISTENING });
    expect((await h.portHolders.find(8000))?.[0]?.parent).toBeUndefined();
  });

  it('has nothing to name when nothing listens on the port, and tolerates a machine with no IPv6 table', async () => {
    const h = holders([ORPHAN], { tcp: LISTENING });
    expect(await h.portHolders.find(9)).toEqual([]);
    expect(await h.portHolders.find(8000)).toEqual([OWN]);
  });

  it('reads the IPv6 table too: a program on :: holds the port', async () => {
    const h = holders([ORPHAN], { tcp: table(), tcp6: table(row(ANY6, 8000, '0A', 5001)) });
    expect(await h.portHolders.find(8000)).toEqual([OWN]);
  });

  it('rejects when the IPv4 table cannot be read (nothing is known then)', async () => {
    const h = holders([ORPHAN], { tcp: errno('EIO') });
    await expect(h.portHolders.find(8000)).rejects.toThrow('EIO');
  });

  it('a socket no readable process holds (another user\'s program, or another namespace\'s) cannot be named: undefined, as for a platform that cannot say', async () => {
    const other = holders([{ pid: 55, exe: 'EACCES', uid: [1001, 1001], sockets: [5001], denied: true }, { ...ORPHAN, sockets: [5009] }], { tcp: LISTENING });
    expect(await other.portHolders.find(8000)).toBeUndefined();
    const nobody = holders([], { tcp: LISTENING });
    expect(await nobody.portHolders.find(8000)).toBeUndefined();
  });

  it('one socket whose holder cannot be read beside one that can: nothing is named, so nothing can be ended while a stranger holds the port too', async () => {
    const h = holders([ORPHAN, { pid: 55, uid: [1001, 1001], sockets: [5002], denied: true }], { tcp: table(row(LOOPBACK, 8000, '0A', 5001), row(ANY, 8000, '0A', 5002)) });
    expect(await h.portHolders.find(8000)).toBeUndefined();
  });

  it('a socket held by two processes (inherited) names both', async () => {
    const h = holders([ORPHAN, { ...ORPHAN, pid: 4322 }], { tcp: LISTENING });
    expect((await h.portHolders.find(8000))?.map((holder) => holder.pid)).toEqual([4321, 4322]);
  });

  it('a holder that ended while it was being described is dropped, and one whose program and environment cannot be read is known without a name, a path or a config folder', async () => {
    const hidden = holders([{ ...ORPHAN, exe: 'EACCES', env: 'EACCES' }], { tcp: LISTENING });
    expect(await hidden.portHolders.find(8000)).toEqual([{ pid: 4321, owner: ME, started: STARTED }]);
    const h = holders([ORPHAN], { tcp: LISTENING });
    const read = h.proc.readText;
    h.proc.readText = (file) => (file === '/proc/4321/stat' ? Promise.reject(errno('ESRCH')) : read(file));
    expect(await h.portHolders.find(8000)).toEqual([]);
  });

  it('a process that is gone while the fd folders are read is skipped, not a failure', async () => {
    const h = holders([ORPHAN, { pid: 12, sockets: [1], denied: true }], { tcp: LISTENING });
    h.procs.delete(12);
    expect(await h.portHolders.find(8000)).toEqual([OWN]);
  });
});

describe('looksOwn on Linux: this install\'s server Node, of this user, started for this config folder, an orphan, every part read', () => {
  const own = (holder: PortHolder[], over: Parameters<typeof holders>[2] = {}) => holders([], { tcp: table() }, over).portHolders.looksOwn(holder);

  it('is true for this install\'s server Node as this user, with no parent or an unrelated one', () => {
    expect(own([OWN])).toBe(true);
    expect(own([{ ...OWN, parent: { path: '/usr/lib/systemd/systemd', started: '1' } }])).toBe(true);
  });

  it('(a) is false for another program, another install\'s Node, a program that only has the same name, a replaced file, and any other spelling of the path (the file system is case sensitive)', () => {
    for (const path of ['/usr/bin/node', '/opt/AIM2/resources/aim/node/bin/node', `${SERVER}.bak`, `${SERVER} (deleted)`, SERVER.toUpperCase(), '/opt/AIM/resources/aim/node/bin/../bin/node/x']) {
      expect(own([{ ...OWN, path }]), path).toBe(false);
    }
  });

  it('reads a path as the kernel states it: equal after normalising, and the real path of the install\'s Node when it is behind a link', async () => {
    expect(own([{ ...OWN, path: '/opt/AIM/resources/aim//node/bin/./node' }])).toBe(true);
    const h = holders([{ ...ORPHAN, exe: '/usr/share/aim/node-24' }], { tcp: LISTENING }, { links: { [SERVER]: '/usr/share/aim/node-24' } });
    const found = await h.portHolders.find(8000);
    expect(found?.[0]?.path).toBe('/usr/share/aim/node-24');
    expect(h.portHolders.looksOwn(found ?? [])).toBe(true);
    expect(h.portHolders.ofThisInstall(found ?? [])).toBe(true);
  });

  it('(b) is false for another user, for a process whose real and effective users differ, and for the shell of another user id', () => {
    expect(own([{ ...OWN, owner: '1001' }])).toBe(false);
    expect(own([{ ...OWN, owner: '1000:0' }])).toBe(false);
    expect(own([{ ...OWN, owner: '0:1000' }])).toBe(false);
    expect(own([OWN], { uid: 1001 })).toBe(false);
  });

  it('is false when a part could not be read, and for nothing', () => {
    expect(own([{ pid: 1 }])).toBe(false);
    expect(own([{ pid: 1, name: 'node', started: STARTED }])).toBe(false);
    expect(own([{ pid: 1, name: 'node', path: SERVER, owner: ME, configDir: CONFIG }])).toBe(false);
    expect(own([{ pid: 1, name: 'node', path: SERVER, started: STARTED, configDir: CONFIG }])).toBe(false);
    expect(own([{ pid: 1, name: 'node', path: SERVER, owner: ME, started: STARTED }])).toBe(false);
    expect(own([])).toBe(false);
  });

  it('is false when ONE of the holders is a foreigner', () => {
    expect(own([OWN, { ...OWN, pid: 5, path: '/usr/bin/python3' }])).toBe(false);
    expect(own([OWN, { ...OWN, pid: 5 }])).toBe(true);
  });

  describe('the config folder: the program of this install started for another folder, or for none that can be read, is not own', () => {
    it('is false for another AIM_CONFIG_DIR, a relative one, and none', () => {
      expect(own([{ ...OWN, configDir: '/home/me/.local/share/AIM/other' }])).toBe(false);
      expect(own([{ ...OWN, configDir: 'config' }])).toBe(false);
      expect(own([{ pid: 4321, name: 'node', path: SERVER, owner: ME, started: STARTED }])).toBe(false);
    });

    it('is true for the same folder spelt with a trailing slash or a dot segment', () => {
      expect(own([{ ...OWN, configDir: `${CONFIG}/` }])).toBe(true);
      expect(own([{ ...OWN, configDir: '/home/me/.local/share/AIM/./config' }])).toBe(true);
    });
  });

  describe('a server of another AppImage mount: the program is under the APPDIR of its own environment', () => {
    it('is own: the program <APPDIR>/resources/aim/node/bin/node, its APPDIR absolute, started for this config folder', () => {
      expect(own([MOUNTED_OWN])).toBe(true);
    });

    it('is not own with another AIM_CONFIG_DIR', () => {
      expect(own([{ ...MOUNTED_OWN, configDir: '/home/me/.local/share/AIM/other' }])).toBe(false);
    });

    it('is not own with a relative APPDIR, whatever its program is', () => {
      expect(own([{ ...MOUNTED_OWN, path: 'tmp/.mount_AIMabc/resources/aim/node/bin/node', appDir: 'tmp/.mount_AIMabc' }])).toBe(false);
      expect(own([{ ...MOUNTED_OWN, appDir: '.' }])).toBe(false);
    });

    it('is not own with no APPDIR in its environment (a program at another install\'s path)', () => {
      expect(own([{ pid: 4321, name: 'node', path: MOUNT_NODE, owner: ME, started: STARTED, configDir: CONFIG }])).toBe(false);
    });

    it('is not own when its program is outside APPDIR, another program under it, or its replaced file', () => {
      for (const path of ['/tmp/.mount_OTHER/resources/aim/node/bin/node', `${MOUNT}/usr/bin/node`, `${MOUNT}/resources/aim/node/bin/node (deleted)`, `${MOUNT}/resources/aim/node/bin/node/x`, '/usr/bin/node']) {
        expect(own([{ ...MOUNTED_OWN, path }]), path).toBe(false);
      }
    });

    it('is not own for another user, or in another namespace', () => {
      expect(own([{ ...MOUNTED_OWN, owner: '1001' }])).toBe(false);
      expect(own([{ ...MOUNTED_OWN, sameNamespace: false }])).toBe(false);
    });

    it('is a program of this install, whoever it runs as, for the page that names it', () => {
      const h = holders([], { tcp: table() });
      expect(h.portHolders.ofThisInstall([MOUNTED_OWN])).toBe(true);
      expect(h.portHolders.ofThisInstall([{ ...MOUNTED_OWN, configDir: '/elsewhere' }])).toBe(false);
      expect(h.portHolders.ofThisInstall([{ ...MOUNTED_OWN, path: '/usr/bin/node' }])).toBe(false);
      expect(h.portHolders.ofThisInstall([{ pid: 1 }])).toBe(false);
    });
  });

  describe('(d) the holder must be an orphan', () => {
    const withParent = (parent: { path?: string; started?: string; appDir?: string; configDir?: string } | undefined) => own([{ ...OWN, ...(parent === undefined ? {} : { parent }) }]);

    it('is true when the parent is gone, or is another program', () => {
      expect(withParent(undefined)).toBe(true);
      expect(withParent({ path: '/usr/bin/bash', started: '6000' })).toBe(true);
    });

    it('is false when the parent is alive but its program cannot be read (fail closed)', () => {
      expect(withParent({ started: '6000' })).toBe(false);
      expect(withParent({})).toBe(false);
    });

    it('is false when the parent is a live Node of this install that began before the holder, true when it began after (a reused pid)', () => {
      expect(withParent({ path: SERVER, started: '6999', configDir: CONFIG })).toBe(false);
      expect(withParent({ path: SERVER, started: '7001', configDir: CONFIG })).toBe(true);
      expect(withParent({ path: SERVER, started: STARTED, configDir: CONFIG })).toBe(false);
    });

    it('is false when the parent is the server of another AppImage mount of this install that began before the holder, true when it began after', () => {
      const supervisor = { path: MOUNT_NODE, appDir: MOUNT, configDir: CONFIG };
      expect(withParent({ ...supervisor, started: '6999' })).toBe(false);
      expect(withParent({ ...supervisor, started: '7001' })).toBe(true);
    });

    it('is true when the parent is an AIM server of another config folder (not of this install: it is not a supervisor of this one)', () => {
      expect(withParent({ path: SERVER, started: '6999', configDir: '/home/me/other' })).toBe(true);
      expect(withParent({ path: MOUNT_NODE, appDir: MOUNT, started: '6999', configDir: '/home/me/other' })).toBe(true);
    });

    it('is false when the parent is a server whose environment does not say which install it belongs to (fail closed)', () => {
      expect(withParent({ path: SERVER, started: '6999' })).toBe(false);
      expect(withParent({ path: MOUNT_NODE, started: '6999' })).toBe(false);
      expect(withParent({ path: MOUNT_NODE, appDir: MOUNT, started: '6999' })).toBe(false);
    });

    it('is false when the parent looks like a server of this config folder but its program is not under its own APPDIR (a spelling or mount mismatch): it is not told apart from this install\'s, so its child is no orphan', () => {
      const other = '/tmp/.mount_OTHER/resources/aim/node/bin/node';
      expect(withParent({ path: other, appDir: MOUNT, started: '6999', configDir: CONFIG })).toBe(false);
      expect(withParent({ path: other, started: '6999', configDir: `${CONFIG}/` })).toBe(false);
      expect(withParent({ path: other, appDir: MOUNT, started: '6999', configDir: '/home/me/other' })).toBe(true);
    });

    it('is false when the parent is this install\'s Node whose file was replaced since it started (its link reads "(deleted)", as a supervisor across an upgrade): its web is not an orphan; the holder\'s own replaced file stays a foreigner', () => {
      expect(withParent({ path: `${SERVER} (deleted)`, started: '6999', configDir: CONFIG })).toBe(false);
      expect(withParent({ path: `${SERVER} (deleted)`, started: '7001', configDir: CONFIG })).toBe(true);
      expect(withParent({ path: '/usr/bin/bash (deleted)', started: '6999' })).toBe(true);
      expect(own([{ ...OWN, path: `${SERVER} (deleted)` }])).toBe(false);
    });

    it('is false when the parent is this install\'s Node and either start time cannot be read', () => {
      expect(withParent({ path: SERVER, configDir: CONFIG })).toBe(false);
      expect(own([{ ...OWN, started: 'unreadable', parent: { path: SERVER, started: '6000', configDir: CONFIG } }])).toBe(false);
    });
  });
});

describe('end on Linux: SIGTERM, a wait, a second look, SIGKILL; each signal after the process was read again', () => {
  it('re-reads the process, sends SIGTERM and returns true when it is gone', async () => {
    const h = holders([ORPHAN], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    h.log.length = 0;
    expect(await h.portHolders.end(found)).toBe(true);
    expect(h.signals).toEqual([[4321, 'SIGTERM']]);
    const firstSignal = h.log.findIndex((line) => line.startsWith('signal'));
    for (const part of ['/proc/4321/stat', '/proc/4321/status', '/proc/4321/exe', '/proc/4321/environ']) {
      expect(h.log.findIndex((line) => line.endsWith(part)), part).toBeGreaterThanOrEqual(0);
      expect(h.log.findIndex((line) => line.endsWith(part)), part).toBeLessThan(firstSignal);
    }
  });

  it('ends an orphan of another AppImage mount of this config folder (the survivor of an earlier run), which was found and judged by its own environment', async () => {
    const h = holders([MOUNTED], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    expect(h.portHolders.looksOwn(found)).toBe(true);
    expect(await h.portHolders.end(found)).toBe(true);
    expect(h.signals).toEqual([[4321, 'SIGTERM']]);
  });

  it('signals nothing for a server of another mount whose environment says another config folder, a relative APPDIR, or a program outside APPDIR', async () => {
    const cases: Array<Partial<FakeProcess>> = [
      { env: { APPDIR: MOUNT, AIM_CONFIG_DIR: '/home/me/other' } },
      { env: { APPDIR: 'tmp/.mount_AIMabc', AIM_CONFIG_DIR: CONFIG }, exe: 'tmp/.mount_AIMabc/resources/aim/node/bin/node' },
      { env: { APPDIR: MOUNT, AIM_CONFIG_DIR: CONFIG }, exe: '/tmp/.mount_OTHER/resources/aim/node/bin/node' },
      { env: { APPDIR: MOUNT, AIM_CONFIG_DIR: CONFIG }, exe: `${MOUNT}/usr/bin/python3` },
      { env: { AIM_CONFIG_DIR: CONFIG } },
      { env: { APPDIR: MOUNT } },
      { env: 'EACCES' },
    ];
    for (const change of cases) {
      const h = holders([{ ...MOUNTED, ...change }], { tcp: LISTENING });
      const found = (await h.portHolders.find(8000)) ?? [];
      expect(found.map((holder) => holder.pid), JSON.stringify(change)).toEqual([4321]);
      expect(h.portHolders.looksOwn(found), JSON.stringify(change)).toBe(false);
      expect(await h.portHolders.end(found), JSON.stringify(change)).toBe(false);
      expect(h.signals, JSON.stringify(change)).toEqual([]);
    }
  });

  it('does not end a server of another mount whose parent is a live server of this install that began before it', async () => {
    const supervisor: FakeProcess = { pid: 77, ppid: 1, exe: MOUNT_NODE, started: '6000', env: { APPDIR: MOUNT, AIM_CONFIG_DIR: CONFIG } };
    const h = holders([{ ...MOUNTED, ppid: 77 }, supervisor], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    expect(h.portHolders.looksOwn(found)).toBe(false);
    expect(h.portHolders.ofThisInstall(found)).toBe(true);
    expect(await h.portHolders.end(found)).toBe(false);
    expect(h.signals).toEqual([]);
  });

  it('does not end a server whose parent looks like a server of this config folder that its own APPDIR does not match: nothing is signalled', async () => {
    const supervisor: FakeProcess = { pid: 77, ppid: 1, exe: '/tmp/.mount_OTHER/resources/aim/node/bin/node', started: '6000', env: { APPDIR: MOUNT, AIM_CONFIG_DIR: CONFIG } };
    const h = holders([{ ...ORPHAN, ppid: 77 }, supervisor], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    expect(h.portHolders.looksOwn(found)).toBe(false);
    expect(await h.portHolders.end(found)).toBe(false);
    expect(h.signals).toEqual([]);
  });

  it('waits END_BOUND_MS for it to go, looks again, and only then sends SIGKILL', async () => {
    const h = holders([{ ...ORPHAN, ignoresTerm: true }], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    h.log.length = 0;
    expect(await h.portHolders.end(found)).toBe(true);
    expect(h.signals).toEqual([[4321, 'SIGTERM'], [4321, 'SIGKILL']]);
    expect(h.slept()).toBeGreaterThanOrEqual(END_BOUND_MS);
    const [term, kill] = [h.log.findIndex((line) => line === 'signal SIGTERM 4321'), h.log.findIndex((line) => line === 'signal SIGKILL 4321')];
    expect(h.log.slice(term + 1, kill).filter((line) => line.endsWith('/proc/4321/exe')).length).toBeGreaterThanOrEqual(1);
  });

  it('waits the bound it was given, not the default one', async () => {
    const h = holders([{ ...ORPHAN, ignoresTerm: true }], { tcp: LISTENING }, { endBoundMs: 1500 });
    const found = (await h.portHolders.find(8000)) ?? [];
    expect(await h.portHolders.end(found)).toBe(true);
    expect(h.slept()).toBeGreaterThanOrEqual(1500);
    expect(h.slept()).toBeLessThan(END_BOUND_MS);
  });

  it('does not send SIGKILL to a process that is no longer the one that was judged (its program changed: it ran another one)', async () => {
    const h = holders([{ ...ORPHAN, ignoresTerm: true }], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    const term = h.deps.signal;
    h.deps.signal = (pid, signal) => {
      term(pid, signal);
      const p = h.procs.get(pid);
      if (p !== undefined) p.exe = '/usr/bin/other';
    };
    expect(await h.portHolders.end(found)).toBe(false);
    expect(h.signals).toEqual([[4321, 'SIGTERM']]);
  });

  it('does not send SIGKILL to a process that is no longer started for this config folder', async () => {
    const h = holders([{ ...ORPHAN, ignoresTerm: true }], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    const term = h.deps.signal;
    h.deps.signal = (pid, signal) => {
      term(pid, signal);
      const p = h.procs.get(pid);
      if (p !== undefined) p.env = { AIM_CONFIG_DIR: '/home/me/other' };
    };
    expect(await h.portHolders.end(found)).toBe(false);
    expect(h.signals).toEqual([[4321, 'SIGTERM']]);
  });

  it('a process that stays after SIGKILL and its bound is not ended: false', async () => {
    const h = holders([{ ...ORPHAN, ignoresTerm: true }], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    // A process nothing can end (stuck in the kernel): the signals are recorded and change nothing.
    h.deps.signal = (pid, signal) => {
      h.signals.push([pid, signal]);
    };
    expect(await h.portHolders.end(found)).toBe(false);
    expect(h.signals).toEqual([[4321, 'SIGTERM'], [4321, 'SIGKILL']]);
    expect(h.slept()).toBeGreaterThanOrEqual(END_BOUND_MS + KILL_WAIT_MS);
  });

  it('a zombie is a process that is gone', async () => {
    const h = holders([{ ...ORPHAN, ignoresTerm: true }], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    const term = h.deps.signal;
    h.deps.signal = (pid, signal) => {
      term(pid, signal);
      const p = h.procs.get(pid);
      if (p !== undefined) p.state = 'Z';
    };
    expect(await h.portHolders.end(found)).toBe(true);
    expect(h.signals).toEqual([[4321, 'SIGTERM']]);
  });

  it('a pid that another process took meanwhile (another start time) is not signalled: it is not the process that was judged', async () => {
    const h = holders([{ ...ORPHAN, started: '8000' }], { tcp: LISTENING });
    expect(await h.portHolders.end([OWN])).toBe(false);
    expect(h.signals).toEqual([]);
  });

  it('a process that is gone is ended: true, no signal', async () => {
    const h = holders([], { tcp: LISTENING });
    expect(await h.portHolders.end([OWN])).toBe(true);
    expect(h.signals).toEqual([]);
  });

  it('signals nothing when, at the last look, the program, the user, the config folder or the parent is not what was judged', async () => {
    const changes: Array<Partial<FakeProcess>> = [
      { exe: '/usr/bin/other' },
      { uid: [1001, 1001] },
      { uid: [1000, 0] },
      { exe: 'EACCES' },
      { ppid: 77 },
      { env: { AIM_CONFIG_DIR: '/home/me/other' } },
      { env: 'EACCES' },
      { ns: '2' },
    ];
    for (const change of changes) {
      const h = holders([{ ...ORPHAN, ...change }, { pid: 77, exe: SERVER, started: '6000', env: { AIM_CONFIG_DIR: CONFIG } }], { tcp: LISTENING });
      expect(await h.portHolders.end([OWN]), JSON.stringify(change)).toBe(false);
      expect(h.signals, JSON.stringify(change)).toEqual([]);
    }
  });

  it('a signal that finds no process is the process gone; one refused for lack of rights is not an end', async () => {
    const gone = holders([ORPHAN], { tcp: LISTENING });
    gone.deps.signal = () => {
      throw errno('ESRCH');
    };
    expect(await gone.portHolders.end([OWN])).toBe(true);
    const denied = holders([ORPHAN], { tcp: LISTENING });
    denied.deps.signal = () => {
      throw errno('EPERM');
    };
    expect(await denied.portHolders.end([OWN])).toBe(false);
  });

  it('judges a holder by the real path of the install\'s Node even when it is asked to end before any find (the Node is behind a link)', async () => {
    const h = holders([{ ...ORPHAN, exe: '/usr/share/aim/node-24' }], { tcp: LISTENING }, { links: { [SERVER]: '/usr/share/aim/node-24' } });
    expect(await h.portHolders.end([{ ...OWN, path: '/usr/share/aim/node-24' }])).toBe(true);
    expect(h.signals).toEqual([[4321, 'SIGTERM']]);
  });

  it('ends nothing and reads nothing for a holder that does not look like an own orphan now', async () => {
    const adopted: PortHolder = { ...OWN, parent: { path: SERVER, started: '6000', configDir: CONFIG } };
    for (const holder of [{ ...OWN, path: '/usr/bin/python3' }, { ...OWN, owner: '1001' }, { pid: 4321 }, adopted, { ...OWN, configDir: '/home/me/other' }]) {
      const h = holders([ORPHAN], { tcp: LISTENING });
      expect(await h.portHolders.end([holder])).toBe(false);
      expect(h.log).toEqual([]);
      expect(h.signals).toEqual([]);
    }
  });

  it('with two holders, each is judged by itself, and the answer is true only when both are ended', async () => {
    const h = holders([ORPHAN, { ...ORPHAN, pid: 99 }], { tcp: LISTENING });
    expect(await h.portHolders.end([OWN, { ...OWN, pid: 99 }])).toBe(true);
    const one = holders([ORPHAN, { ...ORPHAN, pid: 99, started: '1' }], { tcp: LISTENING });
    expect(await one.portHolders.end([OWN, { ...OWN, pid: 99 }])).toBe(false);
  });

  it('sends only SIGTERM and SIGKILL, never signal 0, and never to a pid that was not judged', async () => {
    const h = holders([{ ...ORPHAN, ignoresTerm: true }, { pid: 5, exe: '/usr/bin/other' }], { tcp: LISTENING });
    await h.portHolders.end([OWN]);
    expect(h.signals.every(([pid, signal]) => pid === 4321 && (signal === 'SIGTERM' || signal === 'SIGKILL'))).toBe(true);
  });

  it('never signals a pid that is not a process id: 0 (the whole group), 1, a negative or a fractional one', async () => {
    for (const pid of [0, 1, -1, 4321.5, Number.NaN]) {
      const h = holders([{ ...ORPHAN, pid }, { ...ORPHAN, pid: 4321 }], { tcp: LISTENING });
      expect(await h.portHolders.end([{ ...OWN, pid }]), String(pid)).toBe(false);
      expect(h.signals, String(pid)).toEqual([]);
    }
  });
});

describe('the window between the last look and the signal', () => {
  it('reads the parent first and the holder\'s start time last, so that nothing is read between the last start time and the judgement', async () => {
    const h = holders([{ ...ORPHAN, ppid: 77 }, { pid: 77, exe: '/usr/bin/bash', started: '6000' }], { tcp: LISTENING });
    await h.portHolders.find(8000);
    expect(h.log.lastIndexOf('read /proc/4321/stat')).toBeGreaterThan(h.log.lastIndexOf('read /proc/77/stat'));
    expect(h.log.lastIndexOf('read /proc/4321/stat')).toBeGreaterThan(h.log.lastIndexOf('readlink /proc/4321/exe'));
    expect(h.log.lastIndexOf('read /proc/4321/stat')).toBeGreaterThan(h.log.lastIndexOf('read /proc/4321/environ'));
  });

  it('a pid taken by another process while it was being read (the start time differs between two reads) is no process judged: gone, and nothing is signalled', async () => {
    const reusedAtSecondRead = () => {
      const h = holders([ORPHAN], { tcp: LISTENING });
      const read = h.proc.readText;
      let reads = 0;
      h.proc.readText = (file) => {
        if (file === '/proc/4321/stat' && ++reads === 2) {
          const p = h.procs.get(4321);
          if (p !== undefined) p.started = '9999';
        }
        return read(file);
      };
      return h;
    };
    expect(await reusedAtSecondRead().portHolders.find(8000)).toEqual([]);
    const ending = reusedAtSecondRead();
    expect(await ending.portHolders.end([OWN])).toBe(true);
    expect(ending.signals).toEqual([]);
  });

  it('a parent that changed while it was being read makes the holder one with a parent that cannot be read, not an orphan', async () => {
    const h = holders([{ ...ORPHAN, ppid: 77 }, { pid: 77, exe: '/usr/bin/bash', started: '6000' }], { tcp: LISTENING });
    const read = h.proc.readText;
    h.proc.readText = (file) => {
      if (file === '/proc/77/stat') {
        const p = h.procs.get(4321);
        if (p !== undefined) p.ppid = 88;
      }
      return read(file);
    };
    expect((await h.portHolders.find(8000))?.[0]?.parent).toEqual({});
  });
});

describe('another namespace is a foreigner', () => {
  it('a holder in another mount or pid namespace than the shell\'s, or whose namespaces cannot be read, is not own and is not ended', async () => {
    for (const change of [{ ns: '2' }, { nsDenied: true }]) {
      const h = holders([{ ...ORPHAN, ...change }], { tcp: LISTENING });
      const found = (await h.portHolders.find(8000)) ?? [];
      expect(found.map((holder) => holder.pid), JSON.stringify(change)).toEqual([4321]);
      expect(h.portHolders.looksOwn(found), JSON.stringify(change)).toBe(false);
      expect(await h.portHolders.end(found), JSON.stringify(change)).toBe(false);
      expect(h.signals).toEqual([]);
    }
  });

  it('nothing is own when the shell\'s own namespaces cannot be read', async () => {
    const h = holders([ORPHAN], { tcp: LISTENING });
    const read = h.proc.readLink;
    h.proc.readLink = (file) => (file.startsWith('/proc/self/') ? Promise.reject(errno('EACCES')) : read(file));
    const found = (await h.portHolders.find(8000)) ?? [];
    expect(h.portHolders.looksOwn(found)).toBe(false);
  });

  it('nothing is own and nothing is ended when neither the shell\'s namespaces nor the holder\'s can be read', async () => {
    const h = holders([{ ...ORPHAN, nsDenied: true }], { tcp: LISTENING });
    const read = h.proc.readLink;
    h.proc.readLink = (file) => (file.startsWith('/proc/self/') ? Promise.reject(errno('EACCES')) : read(file));
    const found = (await h.portHolders.find(8000)) ?? [];
    expect(found.map((holder) => holder.pid)).toEqual([4321]);
    expect(h.portHolders.looksOwn(found)).toBe(false);
    expect(await h.portHolders.end(found)).toBe(false);
    expect(h.signals).toEqual([]);
  });

  it('a holder in the shell\'s own namespaces is judged as before, and the end re-reads the namespaces too', async () => {
    const h = holders([ORPHAN], { tcp: LISTENING });
    const found = (await h.portHolders.find(8000)) ?? [];
    expect(h.portHolders.looksOwn(found)).toBe(true);
    const running = h.procs.get(4321);
    if (running !== undefined) running.ns = '3';
    expect(await h.portHolders.end(found)).toBe(false);
    expect(h.signals).toEqual([]);
  });
});

describe('the real path of the install\'s Node is looked up once, and every call waits for it', () => {
  it('a call that starts while the first is still waiting for the real path judges with it', async () => {
    const h = holders([{ ...ORPHAN, exe: '/usr/share/aim/node-24' }], { tcp: LISTENING });
    let release: (path: string) => void = () => undefined;
    let asked = 0;
    h.proc.realPath = () => {
      asked += 1;
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    };
    const first = h.portHolders.find(8000);
    const second = h.portHolders.end([{ ...OWN, path: '/usr/share/aim/node-24' }]);
    await Promise.resolve();
    release('/usr/share/aim/node-24');
    expect(await second).toBe(true);
    await first;
    expect(asked).toBe(1);
  });

  it('a real path that cannot be read leaves the install\'s Node at the path the plan wrote', async () => {
    const h = holders([ORPHAN], { tcp: LISTENING });
    h.proc.realPath = () => Promise.reject(errno('ENOENT'));
    const found = (await h.portHolders.find(8000)) ?? [];
    expect(h.portHolders.looksOwn(found)).toBe(true);
  });
});

describe('what the Linux reader may do', () => {
  const source = readFileSync(new URL('./port-holder-linux.ts', import.meta.url), 'utf8');

  it('sends nothing to a holder and starts no program: no network module, request, connection, child process or file-system module of its own', () => {
    // The only module of Node it imports is the path one: no network, file-system or child-process module.
    expect([...source.matchAll(/from '(node:[^']+)'/g)].map((match) => match[1])).toEqual(['node:path']);
    for (const forbidden of ['child_process', 'fetch(', '.connect(', 'createConnection', 'process.kill']) expect(source, forbidden).not.toContain(forbidden);
  });

  it('signals only through the injected function, and only with the two signals', () => {
    expect(source).not.toMatch(/SIG(?!TERM|KILL)[A-Z]+/);
    expect(source.match(/\.signal\(/g)?.length).toBe(1);
  });

  it('keeps no environment but through `environOf` and names only the two values it keeps', () => {
    expect(source.match(/\.get\('/g)?.length).toBe(2);
    expect(source).toContain(".get('APPDIR')");
    expect(source).toContain(".get('AIM_CONFIG_DIR')");
    expect(source).not.toMatch(/console\.|log\(/);
  });

  it('says that the window between the last look and the signal is not closed', () => {
    expect(source).toMatch(/pidfd/);
  });
});
