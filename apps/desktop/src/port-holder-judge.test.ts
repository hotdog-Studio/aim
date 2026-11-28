import { describe, expect, it } from 'vitest';
import type { PortHolder } from './port-holder.ts';
import { createJudge } from './port-holder-judge.ts';

// The four tests of a leftover, with the simplest comparators: a program is `server`, an account is equal text, a start time is a number.
const make = (over: Partial<Parameters<typeof createJudge>[0]> = {}) =>
  createJudge({ isServer: (program) => program === 'server', sameUser: (owner, user) => owner === user, startOf: (raw) => (/^\d+$/.test(raw) ? BigInt(raw) : undefined), user: () => 'me', ...over });
const OWN: PortHolder = { pid: 1, path: 'server', owner: 'me', started: '10' };

describe('the judge both systems share', () => {
  it('calls a holder own when it is the server, the user\'s, started, and has no parent', () => {
    const judge = make();
    expect(judge.looksOwn([OWN])).toBe(true);
    expect(judge.looksOwn([])).toBe(false);
    expect(judge.looksOwn([OWN, { ...OWN, owner: 'other' }])).toBe(false);
    expect(make({ user: () => undefined }).looksOwn([OWN])).toBe(false);
  });

  it('compares the account a rule names, and asks for the user at every judgement (Windows: the owner\'s SID against the token\'s, which is read after the judge is made)', () => {
    const token: { sid?: string } = {};
    const bySid = make({ accountOf: (holder) => holder.ownerSid, user: () => token.sid });
    const holder: PortHolder = { ...OWN, ownerSid: 'S-1-5-21-1' };
    expect(bySid.isOwn(holder)).toBe(false);
    token.sid = 'S-1-5-21-1';
    expect(bySid.isOwn(holder)).toBe(true);
    expect(bySid.isOwn({ ...holder, ownerSid: 'S-1-5-21-2' })).toBe(false);
    expect(bySid.isOwn(OWN)).toBe(false);
  });

  it('asks every part: the program, the owner and the start time must have been read', () => {
    const judge = make();
    for (const missing of ['path', 'owner', 'started'] as const) {
      const rest: PortHolder = { ...OWN };
      delete rest[missing];
      expect(judge.isOwn(rest), missing).toBe(false);
    }
  });

  it('a holder that is not in the shell\'s own namespace is not own', () => {
    expect(make().isOwn({ ...OWN, sameNamespace: false })).toBe(false);
    expect(make().isOwn({ ...OWN, sameNamespace: true })).toBe(true);
  });

  it('an orphan has no parent, or a parent that is not the server, or the server that began after it; a parent that cannot be read is not an orphan\'s', () => {
    const judge = make();
    expect(judge.isOrphan({ ...OWN, parent: { path: 'bash', started: '1' } })).toBe(true);
    expect(judge.isOrphan({ ...OWN, parent: { path: 'server', started: '5' } })).toBe(false);
    expect(judge.isOrphan({ ...OWN, parent: { path: 'server', started: '11' } })).toBe(true);
    expect(judge.isOrphan({ ...OWN, parent: { path: 'server' } })).toBe(false);
    expect(judge.isOrphan({ ...OWN, parent: {} })).toBe(false);
  });

  it('a parent may be recognised by its own rule (a replaced copy of the server is still the server)', () => {
    const judge = make({ isServerParent: (program) => program === 'server' || program === 'server (replaced)' });
    expect(judge.isOrphan({ ...OWN, parent: { path: 'server (replaced)', started: '5' } })).toBe(false);
    expect(make().isOrphan({ ...OWN, parent: { path: 'server (replaced)', started: '5' } })).toBe(true);
  });

  it('names the holders that are programs of the install', () => {
    expect(make().ofThisInstall([{ pid: 2, path: 'bash' }, { pid: 3 }])).toBe(false);
    expect(make().ofThisInstall([{ pid: 2, path: 'bash' }, OWN])).toBe(true);
  });
});
