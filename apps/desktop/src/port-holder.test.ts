import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createPortHolders, describeScript, lockIsHeld, parseDescription, parseListeners } from './port-holder.ts';
import type { PortHolder, RunTool } from './port-holder.ts';

const NODE = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\node\node.exe`;
const USER = String.raw`ANNA-PC\José`;
const STARTED = '20261121031500.123456+000';
const SYSTEM = String.raw`C:\Windows\System32`;

/** What `netstat -ano -p TCP` prints (localised state words, a connection, another port and a listener on a private address among the rows). */
const TCP = [
  '',
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100',
  '  TCP    0.0.0.0:8000           0.0.0.0:0              ABHÖREN         4321',
  '  TCP    127.0.0.1:8000         127.0.0.1:50000        ESTABLISHED     4321',
  '  TCP    127.0.0.1:50000        127.0.0.1:8000         ESTABLISHED     77',
  '  TCP    192.168.0.9:8000       0.0.0.0:0              LISTENING       555',
  '  TCP    127.0.0.1:18000        0.0.0.0:0              LISTENING       556',
  '  TCP    127.0.0.1:80           0.0.0.0:0              LISTENING       557',
  '  TCP    127.0.0.1:8000         0.0.0.0:0              LISTENING       4321',
  '  UDP    0.0.0.0:8000           *:*                                    999',
].join('\r\n');
const TCP6 = ['  Proto  Local Address          Foreign Address        State           PID', '  TCP    [::]:8000              [::]:0                 LISTENING       888', '  TCP    [::1]:8000             [::]:0                 LISTENING       4321', '  TCP    [fe80::1]:8000         [::]:0                 LISTENING       889'].join('\n');

/** A fake of the system's programs: `answers` maps a key (the program's file name and its first arguments) to what it prints, or to an error. */
function system(answers: Record<string, string | Error>) {
  const calls: Array<{ file: string; args: string[]; boundMs: number }> = [];
  const run: RunTool = vi.fn((file: string, args: string[], boundMs: number) => {
    calls.push({ file, args, boundMs });
    const key = file.endsWith('powershell.exe') ? `ps:${/ProcessId=(\d+)/.exec(args.join(' '))?.[1]}` : `${file.split('\\').at(-1)}:${args.slice(0, 3).join(' ')}`;
    const answer = answers[key];
    if (answer === undefined) return Promise.reject(new Error(`no fake for ${key}`));
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  });
  return { run, calls };
}

const described = (name: string, file: string, started = STARTED, domain = 'ANNA-PC', user = 'José'): string => [name, file, started, domain, user].join('\t');

function holders(answers: Record<string, string | Error>, over: { noUser?: boolean; lock?: boolean; platform?: 'win32' | 'linux' } = {}) {
  const fake = system(answers);
  const lockHeld = vi.fn(() => Promise.resolve(over.lock ?? false));
  const portHolders = createPortHolders({
    platform: over.platform ?? 'win32',
    env: { SystemRoot: String.raw`C:\Windows` },
    run: fake.run,
    serverNode: NODE,
    user: over.noUser === true ? undefined : USER,
    lockHeld,
  });
  return { portHolders, ...fake, lockHeld };
}

const OWN: PortHolder = { pid: 4321, name: 'node.exe', path: NODE, owner: USER, started: STARTED };

describe('parseListeners (the text of netstat -ano)', () => {
  it('takes the programs that LISTEN on the port on 127.0.0.1, 0.0.0.0, ::1 or ::, each once, in any language', () => {
    expect(parseListeners(TCP, 8000)).toEqual([4321]);
    expect(parseListeners(TCP6, 8000)).toEqual([888, 4321]);
  });

  it('leaves out a connection, another port that only ends in the same digits, another address and another protocol', () => {
    expect(parseListeners(TCP, 80)).toEqual([557]);
    expect(parseListeners(TCP, 50_000)).toEqual([]);
    expect(parseListeners(TCP6, 8000)).not.toContain(889);
    expect(parseListeners(TCP, 8000)).not.toContain(555);
    expect(parseListeners(TCP, 8000)).not.toContain(999);
  });

  it('reads nothing from text that is not a table', () => {
    expect(parseListeners('', 8000)).toEqual([]);
    expect(parseListeners('TCP', 8000)).toEqual([]);
    expect(parseListeners('  TCP    127.0.0.1:8000   0.0.0.0:0   LISTENING   notapid', 8000)).toEqual([]);
    expect(parseListeners('  TCP    127.0.0.1:8000   0.0.0.0:0   LISTENING   0', 8000)).toEqual([]);
  });
});

describe('describeScript and parseDescription', () => {
  it('asks for one process by a whole number only, and prints UTF-8 without a mark', () => {
    expect(describeScript(1234.9)).toContain("-Filter 'ProcessId=1234'");
    expect(describeScript(1234)).toContain('UTF8Encoding $false');
  });

  it('reads the five parts, and only the parts that are there', () => {
    expect(parseDescription(`${described('node.exe', NODE)}\r\n`, 4321)).toEqual(OWN);
    expect(parseDescription(described('svchost.exe', '', '', '', ''), 9)).toEqual({ pid: 9, name: 'svchost.exe' });
    expect(parseDescription(described('x.exe', 'C:\\x.exe', STARTED, 'D', ''), 9)).toEqual({ pid: 9, name: 'x.exe', path: 'C:\\x.exe', started: STARTED });
    expect(parseDescription(described('', 'C:\\x.exe', STARTED, '', ''), 9)).toEqual({ pid: 9, path: 'C:\\x.exe', started: STARTED });
  });

  it('is undefined when the process printed nothing (it is gone), and survives a byte-order mark', () => {
    expect(parseDescription('', 5)).toBeUndefined();
    expect(parseDescription('\r\n  \r\n', 5)).toBeUndefined();
    expect(parseDescription(`\uFEFF${described('node.exe', NODE)}`, 4321)).toEqual(OWN);
  });
});

describe('find', () => {
  it('reads the IPv4 and the IPv6 table and describes each holder once, every program by its absolute path, an argument array and a bound', async () => {
    const h = holders({
      'netstat.exe:-ano -p TCP': TCP,
      'netstat.exe:-ano -p TCPv6': TCP6,
      'ps:4321': described('node.exe', NODE),
      'ps:888': described('python.exe', String.raw`C:\Python\python.exe`, STARTED, 'ANNA-PC', 'Other'),
    });
    expect(await h.portHolders.find(8000)).toEqual([OWN, { pid: 888, name: 'python.exe', path: String.raw`C:\Python\python.exe`, started: STARTED, owner: String.raw`ANNA-PC\Other` }]);
    expect(h.calls[0]).toEqual({ file: `${SYSTEM}\\netstat.exe`, args: ['-ano', '-p', 'TCP'], boundMs: expect.any(Number) });
    expect(h.calls[1]?.args).toEqual(['-ano', '-p', 'TCPv6']);
    const shells = h.calls.filter((call) => call.file.endsWith('powershell.exe'));
    expect(shells).toHaveLength(2);
    for (const call of h.calls) {
      expect(call.file).toMatch(/^C:\\Windows\\System32\\/);
      expect(call.boundMs).toBeGreaterThan(0);
      expect(Array.isArray(call.args)).toBe(true);
    }
    expect(shells[0]?.file).toBe(`${SYSTEM}\\WindowsPowerShell\\v1.0\\powershell.exe`);
  });

  it('has nothing to name when nothing listens, and tolerates a machine with no IPv6 table', async () => {
    const none = holders({ 'netstat.exe:-ano -p TCP': TCP, 'netstat.exe:-ano -p TCPv6': new Error('no ipv6') });
    expect(await none.portHolders.find(9)).toEqual([]);
    const only4 = holders({ 'netstat.exe:-ano -p TCP': TCP, 'netstat.exe:-ano -p TCPv6': new Error('no ipv6'), 'ps:4321': described('node.exe', NODE) });
    expect(await only4.portHolders.find(8000)).toEqual([OWN]);
  });

  it('rejects when the IPv4 table cannot be read (nothing is known then)', async () => {
    const h = holders({ 'netstat.exe:-ano -p TCP': new Error('netstat failed') });
    await expect(h.portHolders.find(8000)).rejects.toThrow('netstat failed');
  });

  it('keeps a holder whose description failed as known by its pid only (a foreigner), and drops one that went away', async () => {
    const h = holders({ 'netstat.exe:-ano -p TCP': TCP, 'netstat.exe:-ano -p TCPv6': TCP6, 'ps:4321': new Error('access denied'), 'ps:888': '' });
    expect(await h.portHolders.find(8000)).toEqual([{ pid: 4321 }]);
  });

  it('finds the system programs under the environment\'s SystemRoot, and under C:\\Windows when it has none', async () => {
    const fake = system({ 'netstat.exe:-ano -p TCP': '', 'netstat.exe:-ano -p TCPv6': '' });
    const make = (env: NodeJS.ProcessEnv) => createPortHolders({ platform: 'win32', env, run: fake.run, serverNode: NODE, user: USER, lockHeld: () => Promise.resolve(false) });
    await make({ SystemRoot: String.raw`D:\WinNT` }).find(1);
    await make({}).find(1);
    expect(fake.calls.map((call) => call.file)).toEqual([String.raw`D:\WinNT\System32\netstat.exe`, String.raw`D:\WinNT\System32\netstat.exe`, `${SYSTEM}\\netstat.exe`, `${SYSTEM}\\netstat.exe`]);
  });

  it('cannot name a holder off Windows: undefined, and no program is started', async () => {
    const h = holders({}, { platform: 'linux' });
    expect(await h.portHolders.find(8000)).toBeUndefined();
    expect(h.calls).toEqual([]);
    expect(h.portHolders.looksOwn([OWN])).toBe(false);
    expect(await h.portHolders.end([OWN])).toBe(false);
    expect(h.calls).toEqual([]);
  });
});

describe('looksOwn: a leftover is only what is this install\'s server Node, of the current user, with every part read', () => {
  const own = (holder: PortHolder[], over?: Parameters<typeof holders>[1]) => holders({}, over).portHolders.looksOwn(holder);

  it('is true for this install\'s server Node as this user, however Windows spells the path', () => {
    expect(own([OWN])).toBe(true);
    expect(own([{ ...OWN, path: NODE.toUpperCase() }])).toBe(true);
    expect(own([{ ...OWN, path: NODE.replaceAll('\\', '/') }])).toBe(true);
    expect(own([{ ...OWN, owner: USER.toLowerCase() }])).toBe(true);
  });

  it('(a) is false for any other program, another install\'s Node, or a program that only has the same name', () => {
    expect(own([{ ...OWN, path: String.raw`C:\Program Files\nodejs\node.exe` }])).toBe(false);
    expect(own([{ ...OWN, path: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM2\resources\aim\node\node.exe` }])).toBe(false);
    expect(own([{ ...OWN, path: `${NODE}.bak` }])).toBe(false);
    expect(own([{ ...OWN, path: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\node\node.exe\..\..\node.exe` }])).toBe(false);
  });

  it('(b) is false for another account, and when either account is not known', () => {
    expect(own([{ ...OWN, owner: String.raw`ANNA-PC\Other` }])).toBe(false);
    expect(own([{ ...OWN, owner: String.raw`OTHER-PC\José` }])).toBe(false);
    expect(own([OWN], { noUser: true })).toBe(false);
  });

  it('is false when a part could not be read (another account\'s process hides its path and owner), and for nothing', () => {
    expect(own([{ pid: 1 }])).toBe(false);
    expect(own([{ pid: 1, name: 'node.exe', started: STARTED }])).toBe(false);
    expect(own([{ pid: OWN.pid, name: OWN.name, path: OWN.path, owner: OWN.owner }])).toBe(false);
    expect(own([{ pid: OWN.pid, name: OWN.name, path: OWN.path, started: STARTED }])).toBe(false);
    expect(own([])).toBe(false);
  });

  it('is false when ONE of the holders is a foreigner: nothing is ended then', () => {
    expect(own([OWN, { ...OWN, pid: 5, path: String.raw`C:\Python\python.exe` }])).toBe(false);
    expect(own([OWN, { ...OWN, pid: 5 }])).toBe(true);
  });

  it('(c) the lock is asked of the caller\'s own check, not decided here', async () => {
    expect(await holders({}, { lock: true }).portHolders.lockHeld()).toBe(true);
    expect(await holders({}, { lock: false }).portHolders.lockHeld()).toBe(false);
  });
});

describe('end', () => {
  const taskkill = 'taskkill.exe:/PID 4321 /T';

  it('reads the process again, and ends the same one with its tree, through taskkill.exe by absolute path', async () => {
    const h = holders({ 'ps:4321': described('node.exe', NODE), [taskkill]: '' });
    expect(await h.portHolders.end([OWN])).toBe(true);
    const kill = h.calls.find((call) => call.file.endsWith('taskkill.exe'));
    expect(kill).toEqual({ file: `${SYSTEM}\\taskkill.exe`, args: ['/PID', '4321', '/T', '/F'], boundMs: expect.any(Number) });
    expect(h.calls.findIndex((call) => call.file.endsWith('powershell.exe'))).toBeLessThan(h.calls.findIndex((call) => call.file.endsWith('taskkill.exe')));
  });

  it('ends NOTHING when the pid has been reused: another creation date, program or owner', async () => {
    for (const again of [described('node.exe', NODE, '20261121040000.000000+000'), described('node.exe', String.raw`C:\Python\python.exe`), described('node.exe', NODE, STARTED, 'ANNA-PC', 'Other')]) {
      const h = holders({ 'ps:4321': again, [taskkill]: '' });
      expect(await h.portHolders.end([OWN])).toBe(false);
      expect(h.calls.some((call) => call.file.endsWith('taskkill.exe'))).toBe(false);
    }
  });

  it('ends nothing when the process cannot be read again', async () => {
    const h = holders({ 'ps:4321': new Error('access denied'), [taskkill]: '' });
    expect(await h.portHolders.end([OWN])).toBe(false);
    expect(h.calls.some((call) => call.file.endsWith('taskkill.exe'))).toBe(false);
  });

  it('counts a process that has gone since as gone, and starts no taskkill for it', async () => {
    const h = holders({ 'ps:4321': '' });
    expect(await h.portHolders.end([OWN])).toBe(true);
    expect(h.calls.some((call) => call.file.endsWith('taskkill.exe'))).toBe(false);
  });

  it('with two holders, ends neither when one of them is not the process that was judged', async () => {
    const second: PortHolder = { ...OWN, pid: 99 };
    const h = holders({ 'ps:4321': described('node.exe', NODE), 'ps:99': described('node.exe', NODE, '20261121040000.000000+000'), [taskkill]: '', 'taskkill.exe:/PID 99 /T': '' });
    expect(await h.portHolders.end([OWN, second])).toBe(false);
    expect(h.calls.some((call) => call.file.endsWith('taskkill.exe'))).toBe(false);
  });

  it('is false when taskkill fails', async () => {
    const h = holders({ 'ps:4321': described('node.exe', NODE), [taskkill]: new Error('Access is denied') });
    expect(await h.portHolders.end([OWN])).toBe(false);
  });
});

describe('what this module may do', () => {
  it('sends nothing to a holder: it holds no network module, no request and no connection', () => {
    const source = readFileSync(new URL('./port-holder.ts', import.meta.url), 'utf8');
    for (const forbidden of ['node:net', 'node:http', 'node:https', 'node:dgram', 'node:tls', 'fetch(', '.connect(', 'createConnection', 'askProof']) expect(source, forbidden).not.toContain(forbidden);
  });

  it('starts a program only through the injected runner (the one `port-holder-system.ts` makes), never itself', () => {
    const source = readFileSync(new URL('./port-holder.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('child_process');
    expect(source).not.toMatch(/\b(?:exec|spawn|execFile|execSync|spawnSync)\(/);
  });
});

describe('lockIsHeld', () => {
  const lock = (pid: unknown): string => JSON.stringify({ pid, token: 'x' });
  const held = (read: () => Promise<string | undefined>, alive: (pid: number) => boolean = () => true) => lockIsHeld({ read, isAlive: alive });

  it('is false with no lock, and with a lock whose process is gone', async () => {
    expect(await held(() => Promise.resolve(undefined))).toBe(false);
    expect(await held(() => Promise.resolve(lock(4242)), () => false)).toBe(false);
  });

  it('is true for a lock whose process is alive, asking about that pid', async () => {
    const asked: number[] = [];
    expect(await held(() => Promise.resolve(lock(4242)), (pid) => {
      asked.push(pid);
      return true;
    })).toBe(true);
    expect(asked).toEqual([4242]);
  });

  it('is true when the lock cannot be read or understood: nothing is proven free then', async () => {
    expect(await held(() => Promise.reject(new Error('EBUSY')))).toBe(true);
    expect(await held(() => Promise.resolve('not json'))).toBe(true);
    expect(await held(() => Promise.resolve('null'))).toBe(true);
    expect(await held(() => Promise.resolve(lock('4242')))).toBe(true);
    expect(await held(() => Promise.resolve(lock(-1)))).toBe(true);
    expect(await held(() => Promise.resolve(lock(1.5)))).toBe(true);
  });
});
