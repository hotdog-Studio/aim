// The waits of a script test file: a poll that looks at a condition now and then, with no deadline of its own. The runner's timeout of the case that calls it ends the case (`node --test` has no
// timeout unless a case sets one), and what is left of a wait that a timed-out case abandoned would keep the file's process running for ever, so a file ends its waits when its cases are over.
// Each wait has a name, and a wait that is still going at that moment is said on stderr with it: a case that times out then leaves one line that says which wait stalled.
//
//   const polls = pollsForFile();   // once, after the imports
//   after(polls.end);               // the file's cases are over: say what is still waited for, and stop it
//   await polls.poll('the file x', () => existsSync(x), 20);
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

/** The most characters of a condition's own text that name a wait. */
const NAME_MAX = 120;

/** A name for a wait on `check`, a function: its own text on one line, cut. */
export function nameOf(check) {
  const text = String(check).replaceAll(/\s+/g, ' ').trim();
  return text.length > NAME_MAX ? `${text.slice(0, NAME_MAX)}...` : text;
}

/**
 * The waits of one test file. `report` gets one line for each wait still going when `end` is called (stderr when none is given). `poll(what, check, everyMs)` calls `check` (it may be async) every `everyMs`
 * until it returns something true, and resolves with it; `what` is the wait's name (a string, or the condition itself, which is named by its text). `end()` reports the waits still going, then stops them:
 * each rejects with an `AbortError`, and its name is gone from `waiting`.
 */
export function pollsForFile(report = (line) => process.stderr.write(`${line}\n`)) {
  const over = new globalThis.AbortController();
  const waiting = new Set();
  async function poll(what, check, everyMs) {
    const name = typeof what === 'string' ? what : nameOf(what);
    waiting.add(name);
    try {
      for (;;) {
        const found = await check();
        if (found) return found;
        await sleep(everyMs, undefined, { signal: over.signal }); // NOSONAR S9382: a poll
      }
    } finally {
      waiting.delete(name);
    }
  }
  function end() {
    for (const name of waiting) report(`still waiting for ${name} when the file's cases ended`);
    over.abort();
  }
  return { poll, end, waiting };
}
