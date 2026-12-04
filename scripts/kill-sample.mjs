// What the app smoke's kill run records while it waits for the killed AIM.exe to exit, as information only (never a check), and the one line about Defender it prints once at the start.
//
// On the Windows agent the killed AIM.exe took 37 to more than 60 s to exit, and nothing outside the smoke made it slow (the exit of the same app, killed idle or under an encode, took
// under a second in an ordinary session): what it is doing in that time is not known. So, from the kill until its exit is seen, one read every `everyMs` takes the killed AIM.exe's own
// Win32_Process row (matched by pid AND creation time: a pid can be reused) and which of the other processes of the tree seen before the kill are still listed. The reads run BESIDE the
// wait for the exit and never in front of it: `startSampler` starts them and hands back a `finish` that answers at once, from what has answered so far; a read that has not answered by then
// is counted and left behind, never waited for, and a read that fails is counted and named. Nothing here can end the run or move a bound.
import { CIM_UTC_TICKS, systemTool } from './start.mjs';

const { AbortController } = globalThis;

/** The PowerShell that prints the rows of `pids`: `pid,creation time in UTC ticks (as the process listing has it),threads,handles,kernel time,user time,working set,name`. Anything that is not a pid is left out. */
export function sampleCommand(pids) {
  const filter = pids.filter((pid) => Number.isInteger(pid) && pid > 0).map((pid) => `ProcessId=${pid}`).join(' OR ');
  const fields = ['$_.ProcessId', '$t', '$_.ThreadCount', '$_.HandleCount', '$_.KernelModeTime', '$_.UserModeTime', '$_.WorkingSetSize', '$_.Name'];
  return `Get-WmiObject Win32_Process -Filter '${filter}' | ForEach-Object { $s=$_.CreationDate; ${CIM_UTC_TICKS}; '{0},{1},{2},{3},{4},{5},{6},{7}' -f ${fields.join(', ')} }`;
}

/** The rows of the text `sampleCommand` prints, as `{ pid, started, threads, handles, kernel, user, workingSet, name }` (the times in 100 ns units, as Windows keeps them); a line that is not one is left out. */
export function parseSampleRows(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, started, threads, handles, kernel, user, workingSet, ...name] = line.trim().split(',');
    const numbers = [pid, threads, handles, kernel, user, workingSet];
    if (numbers.every((value) => /^\d+$/.test(value ?? '')) && /^\d*$/.test(started ?? '')) {
      rows.push({ pid: Number(pid), started, threads: Number(threads), handles: Number(handles), kernel: Number(kernel), user: Number(user), workingSet: Number(workingSet), name: name.join(',').trim() });
    }
  }
  return rows;
}

/**
 * The rows of `pids` as Windows has them now, asked from Windows PowerShell's absolute path; `io.run(file, args, signal)` resolves with the program's output (and ends the program when `signal` is aborted).
 * No pid, no question.
 */
export async function sampleProcesses(env, io, pids, signal) {
  if (!pids.some((pid) => Number.isInteger(pid) && pid > 0)) return [];
  const powershell = systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return parseSampleRows(await io.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', sampleCommand(pids)], signal));
}

/** Why a read failed, in plain words on one line. */
export const reasonOf = (error) => (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/g, ' ').trim();

/**
 * Starts the reads: the first now, the next one `everyMs` after each answer, until `finish` or `stop`. `sample(pids, signal)` resolves with the rows of `pids` (`parseSampleRows`'s) or fails, and `sleep(ms, signal)` is the pause;
 * both are given one signal, aborted by `finish` and `stop`, so that a read still out and a pause still parked end with the run and hold nothing of the process up (an aborted read or pause is not a failed sample); `main` is the killed AIM.exe
 * and `tree` every process seen before the kill, both as the process listing has them (`{ pid, started, name }`); times are `now() - killedAt`, the moment a read was ASKED for.
 * `finish({ exited, listing, listedAt })` ends the reads and answers at once, without waiting for one that is still out: `{ answered, failed, pending, last }`, where `answered` is
 * `[{ at, row, members }]` (`row`: the killed AIM.exe's row, or undefined when it was not listed; `members`: the other processes of the tree that were), `failed` the reasons of the reads that failed,
 * `pending` the read that had not answered (`{ at }`, when it was asked for) or undefined, and `last` the last look at the tree: the process listing read right after the exit (`listing`, with the time it was read at: `listedAt`) when there is one, else the last sample.
 */
export function startSampler({ sample, now, sleep, everyMs, tree, main, killedAt }) {
  const pids = tree.map((p) => p.pid);
  const answered = [];
  const failed = [];
  const state = { waiting: undefined, stopped: false, closed: false };
  const abort = new AbortController();
  const membersOf = (rows) => tree.filter((p) => p.pid !== main.pid && rows.some((r) => r.pid === p.pid && r.started === p.started)).map((p) => ({ name: p.name, pid: p.pid }));

  async function take() {
    const at = now() - killedAt;
    state.waiting = { at };
    try {
      const rows = await sample(pids, abort.signal);
      if (!state.closed) answered.push({ at, row: rows.find((r) => r.pid === main.pid && r.started === main.started), members: membersOf(rows) });
    } catch (error) {
      if (!state.closed) failed.push(reasonOf(error));
    } finally {
      state.waiting = undefined;
    }
  }
  async function keepTaking() {
    try {
      while (!state.stopped) {
        await take(); // NOSONAR S9382: the next read is asked for after this one answered
        if (state.stopped) return;
        await sleep(everyMs, abort.signal); // NOSONAR S9382: as above
      }
    } catch {
      // A pause that was aborted (or cannot be made) ends the reads: nothing here ends the run.
    }
  }
  void keepTaking();

  const stop = () => {
    state.stopped = true;
    state.closed = true;
    abort.abort();
  };
  return {
    /** Ends the reads without saying anything: for a wait that was cut short (the run was interrupted), so that nothing goes on asking Windows after the run. */
    stop,
    finish({ exited, listing, listedAt }) {
      stop();
      const lastSample = answered.at(-1);
      let last;
      if (listing !== undefined) last = { at: listedAt, members: membersOf(listing), listing: true, exited };
      else if (lastSample !== undefined) last = { at: lastSample.at, members: lastSample.members, listing: false, exited };
      return { answered: [...answered], failed: [...failed], pending: state.waiting, last };
    },
  };
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
/** Milliseconds from a time in 100 ns units: a movement that is not zero is never written as 0. */
const msOf = (units) => (units > 0 && units < 10_000 ? 'less than 1' : String(Math.round(units / 10_000)));

/** The CPU time between the first and the last sample that listed the killed AIM.exe, in words. */
function cpuWords(first, last) {
  const kernel = last.kernel - first.kernel;
  const user = last.user - first.user;
  if (kernel + user > 0) return `CPU time advanced by ${msOf(kernel + user)} ms between the first and the last sample (kernel ${msOf(kernel)} ms, user ${msOf(user)} ms)`;
  return `CPU time did not advance between the first and the last sample (it had used ${msOf(last.kernel + last.user)} ms)`;
}

/** The counts of the samples that listed the killed AIM.exe, in words. */
function countWords(rows) {
  if (rows.length === 0) return ['it was listed in none of them'];
  const [first] = rows;
  const last = rows.at(-1);
  if (rows.length === 1) return [`threads ${first.threads}, handles ${first.handles} (it was listed in one sample only)`];
  return [`threads ${first.threads} then ${last.threads}`, `handles ${first.handles} then ${last.handles}`, cpuWords(first, last)];
}

/** What of the tree was listed at the last look, in words: after the exit it is what outlived the killed AIM.exe. */
function memberWords(last) {
  const after = last.listing && last.exited;
  if (last.members.length === 0) return after ? 'nothing else of the tree outlived it' : 'nothing else of the tree was listed at the last look';
  // A listing's time is when it answered (a second or two after it was asked for), so what it shows is said as seen then; a sample's own time is the moment its read was asked for (`take` stamps it before the read), so "last seen" there is as of that moment, not of the answer.
  const seen = last.listing ? `listed when the listing answered, ${last.at} ms after the kill` : `last seen ${last.at} ms after the kill`;
  const each = last.members.map((member) => `${member.name}(${member.pid}) (${seen})`).join(', ');
  return `${after ? 'outlived by' : 'still listed at the last look:'} ${each}`;
}

/** The one line about the samples of the killed AIM.exe `pid`, without its stage prefix: `result` is what `finish` answered. */
export function sampleWords(pid, everyMs, result) {
  const { answered, failed, pending, last } = result;
  const parts = [];
  if (answered.length === 0) parts.push('none answered before the wait ended');
  else if (answered.length === 1) parts.push(`1 answered (at ${answered[0].at} ms after the kill)`);
  else parts.push(`${answered.length} answered (the first at ${answered[0].at} ms and the last at ${answered.at(-1).at} ms after the kill)`);
  if (answered.length > 0) parts.push(...countWords(answered.flatMap((a) => (a.row === undefined ? [] : [a.row]))));
  if (last !== undefined) parts.push(memberWords(last));
  if (failed.length > 0) parts.push(`${plural(failed.length, 'sample', 'samples')} failed (${[...new Set(failed)].join(', ')})`);
  if (pending !== undefined) parts.push(`1 sample asked at ${pending.at} ms had not answered`);
  return `samples of the killed AIM.exe (pid ${pid}), every ${everyMs / 1000} s from the kill: ${parts.join('; ')}`;
}

// ── Defender ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The PowerShell that prints Defender's real-time protection and tamper protection as `RealTimeProtectionEnabled,IsTamperProtected`. */
export const DEFENDER_COMMAND = "Get-MpComputerStatus | ForEach-Object { '{0},{1}' -f $_.RealTimeProtectionEnabled, $_.IsTamperProtected }";

/** What `DEFENDER_COMMAND` printed, as `{ realTime: boolean, tamper: 'True' | 'False' | 'not reported' }`; throws, saying what it printed, when real-time protection is neither True nor False. */
export function parseDefender(text) {
  const line = text.trim();
  if (line === '') throw new Error('Get-MpComputerStatus printed nothing');
  const [realTime, tamper = ''] = line.split(',').map((word) => word.trim());
  if (realTime !== 'True' && realTime !== 'False') throw new Error(`Get-MpComputerStatus printed "${line}"`);
  return { realTime: realTime === 'True', tamper: tamper === '' ? 'not reported' : tamper };
}

/** Defender's state as Get-MpComputerStatus reports it, asked from Windows PowerShell's absolute path; `io.run(file, args)` resolves with the program's output. */
export async function readDefender(env, io) {
  const powershell = systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return parseDefender(await io.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', DEFENDER_COMMAND]));
}

/** The one line that says Defender's real-time protection as `read()` reports it, or that it could not be read; never throws. */
export async function defenderLine(read) {
  try {
    const status = await read();
    return `preflight:app: Defender's real-time protection is ${status.realTime ? 'on' : 'off'}, as Get-MpComputerStatus reports it (RealTimeProtectionEnabled ${status.realTime ? 'True' : 'False'}, IsTamperProtected ${status.tamper})`;
  } catch (error) {
    return `preflight:app: Defender's real-time protection could not be read: ${reasonOf(error)}`;
  }
}
