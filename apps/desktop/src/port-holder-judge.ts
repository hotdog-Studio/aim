// The four tests of "provably a leftover AIM of this user", written ONCE for both systems (design 6.7); what differs is how a program, an account and a start time are compared, and
// those come in as `JudgeRules`. Windows compares the holder's owner SID with the SID of the shell's own token (read once, by the caller); Linux the holder's user id with the shell's. A rule changed here changes what the Windows and the Linux app end or spare, together.
//   (a) the holder's program is this install's server Node;
//   (b) it runs as the current user;
//   (d) it is an ORPHAN: its parent is gone, or is a live program that is not this install's Node, or is this install's Node that began AFTER it (a reused pid); a parent that is alive
//       and whose program cannot be read is NOT an orphan's (nothing proves it is not a supervisor of this install: fail closed);
//   and every part must have been read. Part (c), that no live AIM holds the config folder's lock, is the caller's own check.
// What this does NOT tell (accepted): a program the user started themselves with this install's own Node (from a terminal, on the saved web port, with no AIM running) has the same
// program, the same account, a live parent that is not this install's Node and no lock held, so the next start of AIM ends it as a leftover. Nothing but that program is lost, the
// command line is not read to tell it from AIM's web, and a case that needs the install's private Node run by hand on AIM's own port is not worth a second read of every holder.
import type { PortHolder } from './port-holder.ts';

export interface JudgeRules {
  /** Whether a holder's program is this install's server Node. */
  isServer: (program: string) => boolean;
  /** Whether a LIVE PARENT's program is this install's server Node; default `isServer`. (Linux: a copy that was replaced since it started still is.) */
  isServerParent?: (program: string) => boolean;
  /** The part of a holder that names its account, which `sameUser` compares; default: its `owner`. Windows: its SID (`ownerSid`), and only when its `owner` was read too (the end by handle needs both). */
  accountOf?: (holder: PortHolder) => string | undefined;
  /** Whether the holder's account (`accountOf`) is the shell's own. */
  sameUser: (account: string, user: string) => boolean;
  /** A start time as a number that orders two processes of one machine; undefined when it is not one. */
  startOf: (raw: string) => bigint | undefined;
  /** The account the shell runs as, asked at every judgement (Windows reads its token's SID once, after which it is the answer); undefined when it is not known yet or at all (then nothing is ever "own"). */
  user: () => string | undefined;
}

export interface Judge {
  isOrphan: (holder: PortHolder) => boolean;
  isOwn: (holder: PortHolder) => boolean;
  looksOwn: (holders: readonly PortHolder[]) => boolean;
  ofThisInstall: (holders: readonly PortHolder[]) => boolean;
}

export function createJudge(rules: JudgeRules): Judge {
  const isServerParent = rules.isServerParent ?? rules.isServer;
  const accountOf = rules.accountOf ?? ((holder: PortHolder) => holder.owner);

  function isOrphan(holder: PortHolder): boolean {
    const parent = holder.parent;
    if (parent === undefined) return true;
    if (parent.path === undefined) return false;
    if (!isServerParent(parent.path)) return true;
    const parentStart = rules.startOf(parent.started ?? '');
    const holderStart = rules.startOf(holder.started ?? '');
    return parentStart !== undefined && holderStart !== undefined && parentStart > holderStart;
  }

  function isOwn(holder: PortHolder): boolean {
    const account = accountOf(holder);
    const user = rules.user();
    return (
      holder.path !== undefined &&
      rules.isServer(holder.path) &&
      holder.sameNamespace !== false &&
      account !== undefined &&
      user !== undefined &&
      rules.sameUser(account, user) &&
      holder.started !== undefined &&
      isOrphan(holder)
    );
  }

  return {
    isOrphan,
    isOwn,
    looksOwn: (holders) => holders.length > 0 && holders.every((holder) => isOwn(holder)),
    ofThisInstall: (holders) => holders.some((holder) => holder.path !== undefined && rules.isServer(holder.path)),
  };
}
