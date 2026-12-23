import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { cimMicros, createPortHolders, describeScript, lockIsHeld, parseDescription, parseListeners, portHoldersFor } from './port-holder.ts';
import type { PortHolder, RunTool } from './port-holder.ts';

const NODE = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\node\node.exe`;
const USER = String.raw`ANNA-PC\José`;
// The SID of that account: what `whoami /user` says of the token and what the holder's owner SID is compared with (no name is compared: the environment's and the console's spelling of one may differ).
const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OTHER_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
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

/** What the end by handle carries into its PowerShell: the judged identity, as JSON in base64 (nothing of it is ever spliced into the script's own text). */
function payloadOf(script: string): { pid: number; started: string; path: string; owner: string; serverNode: string } | undefined {
  const encoded = /FromBase64String\('([^']+)'\)/.exec(script)?.[1];
  return encoded === undefined ? undefined : JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
}

const psKey = (args: string[]): string => {
  const script = args.join(' ');
  const pid = payloadOf(script)?.pid;
  return pid === undefined ? `ps:${/ProcessId=(\d+)/.exec(script)?.[1]}` : `kill:${pid}`;
};

/** A fake of the system's programs: `answers` maps a key (the program's file name and its first arguments) to what it prints, or to an error. */
function system(answers: Record<string, string | Error>) {
  const calls: Array<{ file: string; args: string[]; boundMs: number }> = [];
  const run: RunTool = vi.fn((file: string, args: string[], boundMs: number) => {
    calls.push({ file, args, boundMs });
    const key = file.endsWith('powershell.exe') ? psKey(args) : `${file.split('\\').at(-1)}:${args.slice(0, 3).join(' ')}`;
    const answer = answers[key];
    if (answer === undefined) return Promise.reject(new Error(`no fake for ${key}`));
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  });
  return { run, calls };
}

const described = (name: string, file: string, started = STARTED, domain = 'ANNA-PC', user = 'José', parent: { pid?: string; path?: string; started?: string } = {}, sid = SID): string =>
  [name, file, started, domain, user, parent.pid ?? '', parent.path ?? '', parent.started ?? '', sid].join('\t');

function holders(answers: Record<string, string | Error>, over: { noUser?: boolean; lock?: boolean } = {}) {
  const fake = system(answers);
  const sidReads = vi.fn(() => Promise.resolve(over.noUser === true ? undefined : SID));
  const lockHeld = vi.fn(() => Promise.resolve(over.lock ?? false));
  const portHolders = createPortHolders({
    env: { SystemRoot: String.raw`C:\Windows` },
    run: fake.run,
    serverNode: NODE,
    userSid: sidReads,
    lockHeld,
  });
  return { portHolders, ...fake, lockHeld, sidReads };
}

const OWN: PortHolder = { pid: 4321, name: 'node.exe', path: NODE, owner: USER, ownerSid: SID, started: STARTED };

/** Judges `holder` as the module does after a `find` or an `end` has read the account: the account is read before anything is judged. */
async function judged(holder: PortHolder[], over?: Parameters<typeof holders>[1]): Promise<boolean> {
  const h = holders({}, over);
  await h.portHolders.end([]);
  return h.portHolders.looksOwn(holder);
}

describe('parseListeners (the text of netstat -ano)', () => {
  it('takes the programs that LISTEN on the port on 127.0.0.1, 0.0.0.0 or :: (which can be dual-stack and then holds 127.0.0.1 too), each once, in any language', () => {
    expect(parseListeners(TCP, 8000)).toEqual([4321]);
    expect(parseListeners(TCP6, 8000)).toEqual([888]);
  });

  it('leaves out a connection, another port that only ends in the same digits, another address and another protocol', () => {
    expect(parseListeners(TCP, 80)).toEqual([557]);
    expect(parseListeners(TCP, 50_000)).toEqual([]);
    expect(parseListeners(TCP6, 8000)).not.toContain(889);
    expect(parseListeners(TCP, 8000)).not.toContain(555);
    expect(parseListeners(TCP, 8000)).not.toContain(999);
  });

  it('does not count a listener on ::1 alone: it does not block AIM\'s bind on 127.0.0.1', () => {
    expect(parseListeners('  TCP    [::1]:8000             [::]:0                 LISTENING       4321', 8000)).toEqual([]);
    expect(parseListeners(TCP6, 8000)).not.toContain(4321);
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

  it('asks for the parent too: its program and creation date, and whether it is alive', () => {
    expect(describeScript(1234)).toContain('ParentProcessId');
  });

  it('asks for the owner\'s SID as the last part: it is what the account of the token is compared with', () => {
    expect(describeScript(1234)).toContain('GetOwnerSid()');
    expect(parseDescription(described('node.exe', NODE, STARTED, 'ANNA-PC', 'José', {}, OTHER_SID), 4321)?.ownerSid).toBe(OTHER_SID);
    expect(parseDescription(described('node.exe', NODE, STARTED, 'ANNA-PC', 'José', {}, ''), 4321)).not.toHaveProperty('ownerSid');
  });

  it('reads the parent when it is alive, and only its parts that are there; no parent part when it is gone', () => {
    const parent = { pid: '77', path: String.raw`C:\x\parent.exe`, started: '20261121030000.000000+000' };
    expect(parseDescription(described('node.exe', NODE, STARTED, 'ANNA-PC', 'José', parent), 4321)).toEqual({ ...OWN, parent: { path: parent.path, started: parent.started } });
    expect(parseDescription(described('node.exe', NODE, STARTED, 'ANNA-PC', 'José', { pid: '77' }), 4321)).toEqual({ ...OWN, parent: {} });
    expect(parseDescription(described('node.exe', NODE), 4321)?.parent).toBeUndefined();
  });

  it('reads the parts, and only the parts that are there', () => {
    expect(parseDescription(`${described('node.exe', NODE)}\r\n`, 4321)).toEqual(OWN);
    expect(parseDescription(described('svchost.exe', '', '', '', '', {}, ''), 9)).toEqual({ pid: 9, name: 'svchost.exe' });
    expect(parseDescription(described('x.exe', 'C:\\x.exe', STARTED, 'D', '', {}, ''), 9)).toEqual({ pid: 9, name: 'x.exe', path: 'C:\\x.exe', started: STARTED });
    expect(parseDescription(described('', 'C:\\x.exe', STARTED, '', '', {}, ''), 9)).toEqual({ pid: 9, path: 'C:\\x.exe', started: STARTED });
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
    expect(await h.portHolders.find(8000)).toEqual([OWN, { pid: 888, name: 'python.exe', path: String.raw`C:\Python\python.exe`, started: STARTED, owner: String.raw`ANNA-PC\Other`, ownerSid: SID }]);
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
    const make = (env: NodeJS.ProcessEnv) => createPortHolders({ env, run: fake.run, serverNode: NODE, userSid: () => Promise.resolve(SID), lockHeld: () => Promise.resolve(false) });
    await make({ SystemRoot: String.raw`D:\WinNT` }).find(1);
    await make({}).find(1);
    // An empty SystemRoot is none: the program is never a relative path.
    await make({ SystemRoot: '' }).find(1);
    expect(fake.calls.map((call) => call.file)).toEqual([
      String.raw`D:\WinNT\System32\netstat.exe`,
      String.raw`D:\WinNT\System32\netstat.exe`,
      `${SYSTEM}\\netstat.exe`,
      `${SYSTEM}\\netstat.exe`,
      `${SYSTEM}\\netstat.exe`,
      `${SYSTEM}\\netstat.exe`,
    ]);
  });

});

describe('looksOwn: a leftover is only what is this install\'s server Node, of the current user, with every part read', () => {
  const own = judged;

  it('is true for this install\'s server Node as this user, however Windows spells the path', async () => {
    expect(await own([OWN])).toBe(true);
    expect(await own([{ ...OWN, path: NODE.toUpperCase() }])).toBe(true);
    expect(await own([{ ...OWN, path: NODE.replaceAll('\\', '/') }])).toBe(true);
    expect(await own([{ ...OWN, ownerSid: SID.toLowerCase() }])).toBe(true);
  });

  it('(a) is false for any other program, another install\'s Node, or a program that only has the same name', async () => {
    expect(await own([{ ...OWN, path: String.raw`C:\Program Files\nodejs\node.exe` }])).toBe(false);
    expect(await own([{ ...OWN, path: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM2\resources\aim\node\node.exe` }])).toBe(false);
    expect(await own([{ ...OWN, path: `${NODE}.bak` }])).toBe(false);
    expect(await own([{ ...OWN, path: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\node\node.exe\..\..\node.exe` }])).toBe(false);
  });

  it('(b) is the token\'s account by its SID: another SID is a stranger, and the names are not compared at all', async () => {
    expect(await own([{ ...OWN, ownerSid: OTHER_SID }])).toBe(false);
    expect(await own([{ ...OWN, owner: String.raw`ANNA-PC\Other`, ownerSid: OTHER_SID }])).toBe(false);
    // The domain a session names (ssh: WORKGROUP) or the console's spelling of a name is no reason to refuse one's own leftover.
    expect(await own([{ ...OWN, owner: String.raw`WORKGROUP\José` }])).toBe(true);
    expect(await own([{ ...OWN, owner: String.raw`OTHER-PC\Jos?` }])).toBe(true);
  });

  it('is false when either SID is not known: the account could not be read, or the holder\'s owner could not', async () => {
    expect(await own([OWN], { noUser: true })).toBe(false);
    expect(await own([{ pid: OWN.pid, name: OWN.name, path: OWN.path, owner: OWN.owner, started: STARTED }])).toBe(false);
  });

  it('reads the account once for the run, however many times it looks and ends, and never when it is not on Windows', async () => {
    const h = holders({ 'netstat.exe:-ano -p TCP': TCP, 'netstat.exe:-ano -p TCPv6': TCP6, 'ps:4321': described('node.exe', NODE), 'ps:888': described('x.exe', 'C:\\x.exe'), 'kill:4321': 'ended' });
    await h.portHolders.find(8000);
    await h.portHolders.find(8000);
    await h.portHolders.end([OWN]);
    expect(h.sidReads).toHaveBeenCalledTimes(1);
  });

  it('a read of the account that fails leaves nothing own, and the look still names the holders', async () => {
    const fake = system({ 'netstat.exe:-ano -p TCP': TCP, 'netstat.exe:-ano -p TCPv6': TCP6, 'ps:4321': described('node.exe', NODE), 'ps:888': described('x.exe', 'C:\\x.exe') });
    const portHolders = createPortHolders({ env: {}, run: fake.run, serverNode: NODE, userSid: () => Promise.reject(new Error('whoami is missing')), lockHeld: () => Promise.resolve(false) });
    const found = await portHolders.find(8000);
    expect(found?.map((holder) => holder.pid)).toEqual([4321, 888]);
    expect(portHolders.looksOwn(found ?? [])).toBe(false);
  });

  it('is false when a part could not be read (another account\'s process hides its path and owner), and for nothing', async () => {
    expect(await own([{ pid: 1 }])).toBe(false);
    expect(await own([{ pid: 1, name: 'node.exe', started: STARTED }])).toBe(false);
    expect(await own([{ pid: OWN.pid, name: OWN.name, path: OWN.path, owner: OWN.owner, ownerSid: SID }])).toBe(false);
    expect(await own([{ pid: OWN.pid, name: OWN.name, path: OWN.path, started: STARTED, ownerSid: SID }])).toBe(false);
    expect(await own([])).toBe(false);
  });

  it('is false when ONE of the holders is a foreigner: nothing is ended then', async () => {
    expect(await own([OWN, { ...OWN, pid: 5, path: String.raw`C:\Python\python.exe` }])).toBe(false);
    expect(await own([OWN, { ...OWN, pid: 5 }])).toBe(true);
  });

  it('(c) the lock is asked of the caller\'s own check, not decided here', async () => {
    expect(await holders({}, { lock: true }).portHolders.lockHeld()).toBe(true);
    expect(await holders({}, { lock: false }).portHolders.lockHeld()).toBe(false);
  });
});

describe('cimMicros (a creation date as Windows states it, in microseconds since the epoch, UTC)', () => {
  it('reads the date, the microseconds and the offset, so two spellings of one instant are equal', async () => {
    expect(cimMicros('20261121031500.123456+000')).toBe(BigInt(Date.UTC(2026, 10, 21, 3, 15, 0)) * 1000n + 123_456n);
    expect(cimMicros('20261121001500.000000-240')).toBe(cimMicros('20261121041500.000000+000'));
    expect(cimMicros('20261121051500.000000+060')).toBe(cimMicros('20261121041500.000000+000'));
  });

  it('is undefined for anything else, and orders two dates', async () => {
    expect(cimMicros('')).toBeUndefined();
    expect(cimMicros('2026-11-21T03:15:00Z')).toBeUndefined();
    expect(cimMicros('20261121031500.123456')).toBeUndefined();
    expect((cimMicros('20261121031500.000001+000') ?? 0n) > (cimMicros('20261121031500.000000+000') ?? 1n)).toBe(true);
  });
});

describe('looksOwn: the holder must be an ORPHAN (a live supervisor of this install, older than it, is not a leftover: another config folder)', () => {
  const own = (parent: { pid?: string; path?: string; started?: string } | undefined) => {
    const holder: PortHolder = { ...OWN, ...(parent === undefined ? {} : { parent: { ...(parent.path === undefined ? {} : { path: parent.path }), ...(parent.started === undefined ? {} : { started: parent.started }) } }) };
    return judged([holder]);
  };
  const OLDER = '20261121030000.000000+000';
  const NEWER = '20261121040000.000000+000';

  it('is true when the parent is gone, or is another program (a pid that was taken by something else)', async () => {
    expect(await own(undefined)).toBe(true);
    expect(await own({ path: String.raw`C:\Windows\explorer.exe`, started: OLDER })).toBe(true);
  });

  it('is false when the parent is ALIVE but its program cannot be read: not proven not to be a supervisor of this install (fail closed)', async () => {
    expect(await own({ started: OLDER })).toBe(false);
    expect(await own({})).toBe(false);
  });

  it('reads the parent\'s program as Windows does: forward slashes, dot segments and case are the same program', async () => {
    expect(await own({ path: NODE.replaceAll('\\', '/'), started: OLDER })).toBe(false);
    expect(await own({ path: NODE.replace('\\node\\node.exe', '\\node\\..\\node\\node.exe'), started: OLDER })).toBe(false);
    expect(await own({ path: NODE.toLowerCase(), started: OLDER })).toBe(false);
  });

  it('is false when the parent is a live Node of this install that began before the holder: its supervisor, which another AIM is running', async () => {
    expect(await own({ path: NODE, started: OLDER })).toBe(false);
    expect(await own({ path: NODE.toUpperCase(), started: OLDER })).toBe(false);
  });

  it('is true when the parent is this install\'s Node but began AFTER the holder: the parent\'s pid was reused, the holder is an orphan', async () => {
    expect(await own({ path: NODE, started: NEWER })).toBe(true);
  });

  it('is false when the parent is this install\'s Node and either creation date cannot be read: it is not proven to be an orphan', async () => {
    expect(await own({ path: NODE })).toBe(false);
    const holder: PortHolder = { pid: 4321, name: 'node.exe', path: NODE, owner: USER, ownerSid: SID, started: 'unreadable', parent: { path: NODE, started: OLDER } };
    expect(await judged([holder])).toBe(false);
  });

  it('judges the dates by the instant, not by the text: the same hour under another offset', async () => {
    expect(await own({ path: NODE, started: '20261120200000.000000-240' })).toBe(false);
    expect(await own({ path: NODE, started: '20261121020000.000000+060' })).toBe(false);
    expect(await own({ path: NODE, started: '20261121000000.000000-240' })).toBe(true);
  });
});

describe('end: by HANDLE, in one PowerShell, never through taskkill and never with /T', () => {
  it('runs ONE PowerShell for a holder, by absolute path with an argument array and a bound, carrying the judged identity as JSON in base64', async () => {
    const h = holders({ 'kill:4321': 'ended' });
    expect(await h.portHolders.end([OWN])).toBe(true);
    expect(h.calls).toHaveLength(1);
    const [call] = h.calls;
    expect(call?.file).toBe(`${SYSTEM}\\WindowsPowerShell\\v1.0\\powershell.exe`);
    expect(call?.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(call?.boundMs).toBeGreaterThan(0);
    expect(payloadOf(call?.args.at(-1) ?? '')).toEqual({ pid: 4321, started: STARTED, path: NODE, owner: USER, serverNode: NODE });
  });

  it('holds the process first and reads it by that handle: Get-Process, the handle, the start time, the path, the owner, the parent, and only then Kill()', async () => {
    const h = holders({ 'kill:4321': 'ended' });
    await h.portHolders.end([OWN]);
    const script = h.calls[0]?.args.at(-1) ?? '';
    const order = ['Get-Process -Id', '.Handle', '.StartTime', '$p.Path', 'GetOwner', 'ParentProcessId', '.Kill()'].map((part) => script.indexOf(part));
    expect(order.every((at) => at >= 0), JSON.stringify(order)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
  });

  it('refuses a parent that is alive with no readable program, and compares the parent\'s program as the module does: both normalise (GetFullPath here, path.win32.normalize there)', async () => {
    const h = holders({ 'kill:4321': 'ended' });
    await h.portHolders.end([OWN]);
    const script = h.calls[0]?.args.at(-1) ?? '';
    expect(script).toContain('GetFullPath');
    const unreadable = script.indexOf('-not $q.ExecutablePath');
    expect(unreadable).toBeGreaterThan(script.indexOf('Get-WmiObject Win32_Process -Filter (\'ProcessId=\' + $w.ParentProcessId)'));
    expect(unreadable).toBeLessThan(script.indexOf('.Kill()'));
    expect(script).toMatch(/Same \$q\.ExecutablePath \$j\.serverNode/);
    expect(script).not.toMatch(/\$q\.ExecutablePath -ieq/);
  });

  it('uses no taskkill and no /T anywhere: not in a call, not in the script', async () => {
    const h = holders({ 'kill:4321': 'ended' });
    await h.portHolders.end([OWN]);
    for (const call of h.calls) {
      expect(call.file.toLowerCase()).not.toContain('taskkill');
      expect(call.args.join(' ')).not.toMatch(/taskkill|\s\/T\b|\/PID|-Recurse/i);
    }
    const source = readFileSync(new URL('./port-holder.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/taskkill\.exe|'\/T'|"\/T"/);
  });

  it('answers true for ended and for gone, false for a process that changed (another start time, path or owner), was adopted, was denied or failed', async () => {
    for (const [word, expected] of [['ended', true], ['gone', true], ['changed', false], ['adopted', false], ['denied', false], ['failed', false], ['', false], ['something else', false]] as const) {
      const h = holders({ 'kill:4321': word });
      expect(await h.portHolders.end([OWN]), word).toBe(expected);
    }
  });

  it('reads the LAST line it printed (a warning may come before), trimmed', async () => {
    expect(await holders({ 'kill:4321': 'a warning\r\nended\r\n' }).portHolders.end([OWN])).toBe(true);
    expect(await holders({ 'kill:4321': 'ended\r\nchanged\r\n' }).portHolders.end([OWN])).toBe(false);
  });

  it('is false when PowerShell fails or is cut by its bound', async () => {
    expect(await holders({ 'kill:4321': new Error('timed out') }).portHolders.end([OWN])).toBe(false);
  });

  it('ends nothing, and starts no program, for a holder that does not look like an own orphan: another program, account, no creation date, or a live older supervisor of this install as its parent', async () => {
    const adopted: PortHolder = { ...OWN, parent: { path: NODE, started: '20261121030000.000000+000' } };
    for (const holder of [{ ...OWN, path: String.raw`C:\Python\python.exe` }, { ...OWN, ownerSid: OTHER_SID }, { pid: 4321 }, adopted]) {
      const h = holders({ 'kill:4321': 'ended' });
      expect(await h.portHolders.end([holder])).toBe(false);
      expect(h.calls).toEqual([]);
    }
  });

  it('with two holders, each is judged by its own handle, and the answer is true only when both are ended or gone', async () => {
    const second: PortHolder = { ...OWN, pid: 99 };
    const both = holders({ 'kill:4321': 'ended', 'kill:99': 'gone' });
    expect(await both.portHolders.end([OWN, second])).toBe(true);
    expect(both.calls).toHaveLength(2);
    const one = holders({ 'kill:4321': 'ended', 'kill:99': 'changed' });
    expect(await one.portHolders.end([OWN, second])).toBe(false);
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
    expect(source).not.toMatch(/(?<![.\w])(?:exec|spawn|execFile|execSync|spawnSync)\(/);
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

describe('portHoldersFor: one reader for each system, chosen by the platform', () => {
  const lockHeld = (): Promise<boolean> => Promise.resolve(false);

  it('Linux is read from /proc: the IPv4 table first, and no program started', async () => {
    const reads: string[] = [];
    const proc = {
      readText: (file: string) => {
        reads.push(file);
        return Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      },
      readLink: () => Promise.reject(new Error('no link')),
      list: () => Promise.reject(new Error('no list')),
      realPath: (file: string) => Promise.resolve(file),
    };
    const holders = portHoldersFor('linux', { proc, serverNode: '/opt/AIM/resources/aim/node/bin/node', configDir: '/home/me/config', uid: 1000, lockHeld, signal: () => undefined, sleep: () => Promise.resolve() });
    await expect(holders.find(8000)).rejects.toThrow('EACCES');
    expect(reads).toEqual(['/proc/net/tcp']);
    expect(holders.lockHeld).toBe(lockHeld);
  });

  it('Windows is read from the system\'s own programs: netstat first, and no /proc', async () => {
    const asked: string[] = [];
    const run: RunTool = (file) => {
      asked.push(file);
      return Promise.reject(new Error('netstat failed'));
    };
    const holders = portHoldersFor('win32', { env: { SystemRoot: String.raw`C:\Windows` }, run, serverNode: NODE, userSid: () => Promise.resolve(SID), lockHeld });
    await expect(holders.find(8000)).rejects.toThrow('netstat failed');
    expect(asked).toEqual([String.raw`C:\Windows\System32\netstat.exe`]);
    expect(holders.lockHeld).toBe(lockHeld);
  });
});
