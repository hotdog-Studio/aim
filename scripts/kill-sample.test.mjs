// The part of the kill run's samples that does not depend on the run (scripts/kill-sample.mjs): the words of the one line, what is asked of Windows, the sampler, and Defender's line.
// The run-level cases (the kill run on a fake world) are in scripts/preflight-app.test.mjs.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defenderLine, parseDefender, parseSampleRows, reasonOf, sampleCommand, sampleProcesses, sampleWords, startSampler } from './kill-sample.mjs';

const { AbortController } = globalThis;
const SYSTEM_ROOT = String.raw`C:\Windows`;

describe('the samples of the killed AIM.exe (kill-sample.mjs): the words of the one line, and what is asked of Windows', () => {
  const row = (threads, handles, kernel, user) => ({ pid: 110, started: '110', threads, handles, kernel, user, workingSet: 4096, name: 'AIM.exe' });
  const members = [{ name: 'node.exe', pid: 112 }, { name: 'ffmpeg.exe', pid: 116 }];
  const HEAD = 'samples of the killed AIM.exe (pid 110), every 2 s from the kill: ';
  /** The times are in 100 ns units, as Windows keeps them: 10 000 of them are one millisecond. */
  const first = { at: 20, row: row(40, 900, 5_000_000, 7_000_000), members };
  const second = { at: 4020, row: row(12, 310, 5_400_000, 7_800_000), members };

  it('says that the CPU time advanced, by how much, and which processes of the tree outlived the exit and when each was last seen', () => {
    const result = { answered: [first, second], failed: [], pending: undefined, last: { at: 4100, members, listing: true, exited: true } };
    assert.equal(sampleWords(110, 2000, result), `${HEAD}2 answered (the first at 20 ms and the last at 4020 ms after the kill); threads 40 then 12; handles 900 then 310; CPU time advanced by 120 ms between the first and the last sample (kernel 40 ms, user 80 ms); outlived by node.exe(112) (listed when the listing answered, 4100 ms after the kill), ffmpeg.exe(116) (listed when the listing answered, 4100 ms after the kill)`);
  });

  it('says that the CPU time did not advance, and that nothing of the tree outlived the exit', () => {
    const still = { ...second, row: row(40, 900, 5_000_000, 7_000_000) };
    const result = { answered: [first, still], failed: [], pending: undefined, last: { at: 4100, members: [], listing: true, exited: true } };
    assert.equal(sampleWords(110, 2000, result), `${HEAD}2 answered (the first at 20 ms and the last at 4020 ms after the kill); threads 40 then 40; handles 900 then 900; CPU time did not advance between the first and the last sample (it had used 1200 ms); nothing else of the tree outlived it`);
  });

  it('says when the CPU time moved by less than a millisecond, and not that it stood still', () => {
    const tick = { ...second, row: row(40, 900, 5_000_100, 7_000_000) };
    assert.match(sampleWords(110, 2000, { answered: [first, tick], failed: [], pending: undefined, last: undefined }), /CPU time advanced by less than 1 ms between the first and the last sample \(kernel less than 1 ms, user 0 ms\)/);
  });

  it('names what was last seen of the tree at the last sample when the listing after the exit could not be read, or the wait ended without an exit', () => {
    const result = { answered: [first, second], failed: [], pending: undefined, last: { at: 4020, members: [members[0]], listing: false, exited: true } };
    assert.match(sampleWords(110, 2000, result), /; still listed at the last look: node\.exe\(112\) \(last seen 4020 ms after the kill\)$/);
    const none = { answered: [first], failed: [], pending: undefined, last: { at: 20, members: [], listing: false, exited: false } };
    assert.match(sampleWords(110, 2000, none), /; nothing else of the tree was listed at the last look$/);
    const bound = { answered: [first, second], failed: [], pending: undefined, last: { at: 60_000, members, listing: true, exited: false } };
    assert.match(sampleWords(110, 2000, bound), /; still listed at the last look: node\.exe\(112\) \(listed when the listing answered, 60000 ms after the kill\), ffmpeg\.exe\(116\) \(listed when the listing answered, 60000 ms after the kill\)$/);
  });

  it('says one sample in the words of one, with its counts and no CPU comparison', () => {
    const result = { answered: [first], failed: [], pending: undefined, last: undefined };
    assert.equal(sampleWords(110, 2000, result), `${HEAD}1 answered (at 20 ms after the kill); threads 40, handles 900 (it was listed in one sample only)`);
  });

  it('says that the killed AIM.exe was listed in none of the samples', () => {
    const gone = { at: 20, row: undefined, members: [] };
    assert.equal(sampleWords(110, 2000, { answered: [gone, { ...gone, at: 2100 }], failed: [], pending: undefined, last: undefined }), `${HEAD}2 answered (the first at 20 ms and the last at 2100 ms after the kill); it was listed in none of them`);
  });

  it('counts the samples that failed and names why, once for each reason', () => {
    const result = { answered: [first, second], failed: ['PowerShell did not answer', 'PowerShell did not answer', 'access denied'], pending: undefined, last: undefined };
    assert.match(sampleWords(110, 2000, result), /; 3 samples failed \(PowerShell did not answer, access denied\)$/);
    assert.match(sampleWords(110, 2000, { ...result, failed: ['PowerShell did not answer'] }), /; 1 sample failed \(PowerShell did not answer\)$/);
  });

  it('says that no sample had answered when the exit was seen first, and that one was still waiting for its answer', () => {
    const result = { answered: [], failed: [], pending: { at: 0 }, last: { at: 0, members, listing: true, exited: true } };
    assert.equal(sampleWords(110, 2000, result), `${HEAD}none answered before the wait ended; outlived by node.exe(112) (listed when the listing answered, 0 ms after the kill), ffmpeg.exe(116) (listed when the listing answered, 0 ms after the kill); 1 sample asked at 0 ms had not answered`);
  });

  it('asks Windows for the rows of the tree\'s own pids only, by pid and creation time in the same UTC ticks as the listing, and drops anything that is not a pid', () => {
    const command = sampleCommand([110, 112, -1, 3.5, Number.NaN, 116]);
    assert.match(command, /^Get-WmiObject Win32_Process -Filter 'ProcessId=110 OR ProcessId=112 OR ProcessId=116' \| ForEach-Object \{/);
    for (const name of ['ThreadCount', 'HandleCount', 'KernelModeTime', 'UserModeTime', 'WorkingSetSize']) assert.ok(command.includes(`$_.${name}`), name);
    assert.ok(command.includes('$_.CreationDate') && command.includes('$d.AddMinutes(-[int]$s.Substring(21)).Ticks'), 'the creation time is the listing\'s UTC ticks');
    assert.ok(!command.includes('.CreationDate.Ticks'), 'no local-time ticks');
  });

  it('reads the rows it printed, with a name that holds a comma, and leaves out a line that is not one', () => {
    const text = '110,639000000000000001,41,920,5000000,7000000,98304000,AIM.exe\r\n112,639000000000000002,9,150,100,200,4096,node, odd.exe\nnot a row\n113,,1,2,3,4,5,x.exe\n';
    assert.deepEqual(parseSampleRows(text), [
      { pid: 110, started: '639000000000000001', threads: 41, handles: 920, kernel: 5_000_000, user: 7_000_000, workingSet: 98_304_000, name: 'AIM.exe' },
      { pid: 112, started: '639000000000000002', threads: 9, handles: 150, kernel: 100, user: 200, workingSet: 4096, name: 'node, odd.exe' },
      { pid: 113, started: '', threads: 1, handles: 2, kernel: 3, user: 4, workingSet: 5, name: 'x.exe' },
    ]);
  });

  it('runs Windows PowerShell from its absolute path with an argument array, and asks nothing when no pid is given', async () => {
    const calls = [];
    const io = { run: (file, args, signal) => { calls.push([file, args, signal]); return Promise.resolve('110,5,1,2,3,4,5,AIM.exe\n'); } };
    assert.deepEqual(await sampleProcesses({ SystemRoot: SYSTEM_ROOT }, io, [110]), [{ pid: 110, started: '5', threads: 1, handles: 2, kernel: 3, user: 4, workingSet: 5, name: 'AIM.exe' }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
    assert.deepEqual(calls[0][1].slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    const controller = new AbortController();
    await sampleProcesses({ SystemRoot: SYSTEM_ROOT }, io, [110], controller.signal);
    assert.equal(calls[1][2], controller.signal, 'the signal reaches the program that is run');
    assert.deepEqual(await sampleProcesses({ SystemRoot: SYSTEM_ROOT }, io, []), []);
    assert.equal(calls.length, 2, 'no question without a pid');
  });
});

describe('the sampler: it runs beside the wait, never in front of it', () => {
  const main = { pid: 110, started: '110', name: 'AIM.exe' };
  const tree = [main, { pid: 112, started: '112', name: 'node.exe' }, { pid: 116, started: '1016', name: 'ffmpeg.exe' }];
  const rowOf = (p, n) => ({ pid: p.pid, started: p.started, threads: 40 - n, handles: 900 - n, kernel: n, user: n, workingSet: 1, name: p.name });
  /** A clock that moves when something waits, as the fake world's does. */
  const clockOf = () => {
    const clock = { ms: 0 };
    return { clock, now: () => clock.ms, sleep: (ms) => { clock.ms += ms; return Promise.resolve(); } };
  };
  /**
   * A fake read that stays pending after 500 calls, so that a sampler that is not stopped ends in a failed assertion of the case and not in a loop that never ends (the fake pause and the fake read both answer
   * at once, which would make it an endless run of promises). `sample(pids, signal)` is the case's own.
   */
  const capped = (sample) => {
    let calls = 0;
    return (pids, signal) => {
      calls += 1;
      return calls > 500 ? new Promise(() => {}) : sample(pids, signal);
    };
  };
  /** Lets the sampler take a few turns: its loop runs on promises only. */
  const turns = async (count) => {
    for (let i = 0; i < count; i += 1) await Promise.resolve(); // NOSONAR S9382: one turn after the other is the point
  };

  it('takes its first sample at once and the next after each pause, matching the killed AIM.exe by pid AND creation time and the others of the tree the same way', async () => {
    const { now, sleep } = clockOf();
    const asked = [];
    const sample = (pids) => {
      asked.push(pids);
      // The row of pid 112 has another creation time (a pid that was reused), and pid 116 is gone.
      return Promise.resolve([rowOf(main, asked.length), { ...rowOf(tree[1], 1), started: 'a later start' }]);
    };
    const sampler = startSampler({ sample: capped(sample), now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    assert.equal(asked.length, 1, 'the first sample is asked for as the sampler starts');
    await turns(20);
    assert.ok(asked.length > 1, 'it goes on while nothing stops it');
    assert.deepEqual(asked[0], [110, 112, 116]);
    const result = sampler.finish({ exited: true, listing: undefined, listedAt: 0 });
    assert.equal(result.answered.length, asked.length - (result.pending === undefined ? 0 : 1));
    assert.deepEqual(result.answered[0].row, rowOf(main, 1));
    assert.deepEqual(result.answered[0].members, [], 'a process with another creation time, and a gone one, are not listed members');
    assert.equal(result.answered[1].at, 2000, 'the second sample was asked for one pause after the first');
  });

  it('stops asking once finished, and does not count an answer that comes after it', async () => {
    const { now, sleep } = clockOf();
    const waiting = [];
    const sample = () => new Promise((resolve) => waiting.push(resolve));
    const sampler = startSampler({ sample: capped(sample), now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    const result = sampler.finish({ exited: true, listing: undefined, listedAt: 0 });
    assert.deepEqual([result.answered, result.failed, result.pending], [[], [], { at: 0 }], 'the sample that had not answered is said so, and is not waited for');
    waiting[0]([rowOf(main, 1)]);
    await turns(20);
    assert.equal(waiting.length, 1, 'no sample was asked for after the finish');
    assert.deepEqual(result.answered, [], 'a late answer changes nothing that was already said');
  });

  it('stops asking, without saying anything, when told to stop', async () => {
    const { now, sleep } = clockOf();
    let asked = 0;
    const sample = () => {
      asked += 1;
      return Promise.resolve([rowOf(main, asked)]);
    };
    const sampler = startSampler({ sample: capped(sample), now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    sampler.stop();
    await turns(20);
    assert.equal(asked, 1, 'only the first read, which was asked for as the sampler started');
  });

  it('aborts the read that is out, and the pause that is out, when it is finished or stopped: nothing of it is left to hold the process up', async () => {
    const { now } = clockOf();
    const reads = [];
    const out = startSampler({ sample: (pids, signal) => { reads.push(signal); return new Promise(() => {}); }, now, sleep: () => Promise.resolve(), everyMs: 2000, tree, main, killedAt: 0 });
    assert.equal(reads[0].aborted, false, 'not aborted while it runs');
    out.finish({ exited: true, listing: undefined, listedAt: 0 });
    assert.equal(reads[0].aborted, true, 'the read that was out is aborted by finish');
    const pauses = [];
    const pause = (ms, signal) => {
      pauses.push(signal);
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('The operation was aborted')), { once: true }));
    };
    const parked = startSampler({ sample: capped(() => Promise.resolve([rowOf(main, 1)])), now, sleep: pause, everyMs: 2000, tree, main, killedAt: 0 });
    await turns(10);
    assert.equal(pauses.length, 1, 'the sampler waits in its pause');
    assert.equal(pauses[0].aborted, false);
    parked.stop();
    assert.equal(pauses[0].aborted, true, 'the pause that was out is aborted by stop');
    await turns(10);
    assert.equal(pauses.length, 1, 'an aborted pause ends the reads, quietly');
  });

  it('counts a sample that failed, names why in plain words, and goes on', async () => {
    const { now, sleep } = clockOf();
    let calls = 0;
    const sample = () => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('PowerShell\ndid not   answer')) : Promise.resolve([rowOf(main, calls)]);
    };
    const sampler = startSampler({ sample: capped(sample), now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    await turns(20);
    const result = sampler.finish({ exited: true, listing: undefined, listedAt: 0 });
    assert.deepEqual(result.failed, ['PowerShell did not answer']);
    assert.ok(result.answered.length >= 1);
  });

  it('takes the processes of the listing after the exit as the last look when it was read, and the last sample when it was not', async () => {
    const { now, sleep } = clockOf();
    const sample = () => Promise.resolve([rowOf(main, 1), rowOf(tree[1], 1)]);
    const sampler = startSampler({ sample: capped(sample), now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    await turns(5);
    const listing = [{ pid: 116, ppid: 0, started: '1016', name: 'ffmpeg.exe' }, { pid: 112, ppid: 0, started: 'another', name: 'node.exe' }];
    const after = sampler.finish({ exited: true, listing, listedAt: 5100 });
    assert.deepEqual(after.last, { at: 5100, members: [{ name: 'ffmpeg.exe', pid: 116 }], listing: true, exited: true });
    const none = startSampler({ sample: capped(sample), now, sleep, everyMs: 2000, tree, main, killedAt: 0 });
    await turns(5);
    const result = none.finish({ exited: false, listing: undefined, listedAt: 60_000 });
    assert.equal(result.last.listing, false);
    assert.deepEqual(result.last.members, [{ name: 'node.exe', pid: 112 }]);
    assert.equal(result.last.exited, false);
  });
});

describe('reasonOf', () => {
  it('puts why a read failed on one line, in plain words', () => {
    assert.equal(reasonOf(new Error('PowerShell\n  did not   answer ')), 'PowerShell did not answer');
    assert.equal(reasonOf('plain\ttext'), 'plain text');
  });
});

describe('Defender\'s real-time scan (kill-sample.mjs): said once at the start of the run, as Get-MpComputerStatus reports it', () => {
  it('reads the two words Get-MpComputerStatus printed', () => {
    assert.deepEqual(parseDefender('True,True\r\n'), { realTime: true, tamper: 'True' });
    assert.deepEqual(parseDefender('False,False'), { realTime: false, tamper: 'False' });
    assert.deepEqual(parseDefender('True,'), { realTime: true, tamper: 'not reported' });
    assert.throws(() => parseDefender(''), /Get-MpComputerStatus printed nothing/);
    assert.throws(() => parseDefender('Maybe,True'), /Get-MpComputerStatus printed "Maybe,True"/);
  });

  it('says it is on, off, or that it could not be read, in one line each', async () => {
    assert.equal(await defenderLine(() => Promise.resolve({ realTime: true, tamper: 'True' })), 'preflight:app: Defender\'s real-time protection is on, as Get-MpComputerStatus reports it (RealTimeProtectionEnabled True, IsTamperProtected True)');
    assert.equal(await defenderLine(() => Promise.resolve({ realTime: false, tamper: 'False' })), 'preflight:app: Defender\'s real-time protection is off, as Get-MpComputerStatus reports it (RealTimeProtectionEnabled False, IsTamperProtected False)');
    assert.equal(await defenderLine(() => Promise.reject(new Error('Get-MpComputerStatus : The term\nis not recognized'))), 'preflight:app: Defender\'s real-time protection could not be read: Get-MpComputerStatus : The term is not recognized');
    assert.equal(await defenderLine(() => { throw new Error('sync'); }), 'preflight:app: Defender\'s real-time protection could not be read: sync');
  });
});
