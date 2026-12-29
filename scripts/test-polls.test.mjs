import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { nameOf, pollsForFile } from './test-polls.mjs';

describe('the waits of a test file', () => {
  it('resolves with what the condition answers once it is true, and a wait that ended is not in the set', { timeout: 10_000 }, async () => {
    const lines = [];
    const polls = pollsForFile((line) => lines.push(line));
    let looks = 0;
    const found = await polls.poll('the third look', async () => {
      looks += 1;
      return looks >= 3 ? 'there' : undefined;
    }, 5);
    assert.equal(found, 'there');
    assert.equal(looks, 3);
    assert.deepEqual([...polls.waiting], []);
    polls.end();
    assert.deepEqual(lines, [], 'a file whose waits all ended says nothing');
  });

  it('names a wait while it goes on, says it at the end of the file with that name, and stops it', { timeout: 10_000 }, async () => {
    const lines = [];
    const polls = pollsForFile((line) => lines.push(line));
    const stalled = polls.poll('the file /x/w.ready', () => false, 5);
    const outcome = stalled.then(() => 'ended', (error) => error.name);
    await sleep(30);
    assert.deepEqual([...polls.waiting], ['the file /x/w.ready']);
    polls.end();
    assert.deepEqual(lines, ["still waiting for the file /x/w.ready when the file's cases ended"]);
    assert.equal(await outcome, 'AbortError');
    assert.deepEqual([...polls.waiting], [], 'the stopped wait is gone from the set');
  });

  it('names a wait on a condition by its own text, on one line and cut', () => {
    const look = (file) => file.length > 0;
    assert.equal(nameOf(() => look('a')), "() => look('a')");
    const long = nameOf(Object.assign(() => look('c'), { toString: () => 'a\n  b '.repeat(100) }));
    assert.ok(long.endsWith('...') && long.length === 123, long);
    assert.ok(!nameOf(() => {
      return look('b');
    }).includes('\n'));
  });

  it('names a wait that is given a condition and no name', { timeout: 10_000 }, async () => {
    const lines = [];
    const polls = pollsForFile((line) => lines.push(line));
    const condition = () => false;
    const stalled = polls.poll(condition, condition, 5).catch(() => undefined);
    await sleep(20);
    polls.end();
    await stalled;
    assert.deepEqual(lines, ["still waiting for () => false when the file's cases ended"]);
  });
});
