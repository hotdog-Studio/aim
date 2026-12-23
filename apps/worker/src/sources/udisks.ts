// The desktop's disk service (udisks), as far as AIM uses it on a Linux desktop: mount one card's filesystem read-only, and unmount it.
// CARD SAFETY: these are the only two requests AIM ever makes of the service. Never a power-off, never a lock or an unlock, never a loop device;
// every call carries `--no-user-interaction`, so the service answers "not authorised" and never shows a password dialog; the program is started
// through the injected runner and nothing else is run here. No call rejects: each answers an outcome, and a refusal has plain words.
//
// Answers are told by udisks' ERROR NAMES (`org.freedesktop.UDisks2.Error.*`, printed by udisksctl as `GDBus.Error:<name>: <text>`), never by its
// English sentences. The one text matched is the one udisksctl prints when it cannot reach the service at all, which has no error name.
import type { SourceRunner } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { SysError } from '../sys.ts';

/** udisks mounts through the kernel and reads the filesystem's metadata through a possibly slow reader (the block source's bound for a mount). */
const MOUNT_TIMEOUT_MS = 30_000;
/** An unmount flushes and detaches. It is asked inside the device manager's 15 s eject deadline, with room to answer. */
const UNMOUNT_TIMEOUT_MS = 10_000;
/** udisksctl's own messages are English only in the C locale. */
const ENV = { LC_ALL: 'C' };
/** The flag that makes the service refuse what needs a password instead of asking for it. */
const NO_DIALOG = '--no-user-interaction';

/** The arguments of the one mount request: the device node, read-only. Written out so a test can read the verb. */
export const mountArgs = (node: string): string[] => ['mount', '--block-device', node, '--options', 'ro', NO_DIALOG];
/** The arguments of the one unmount request. */
export const unmountArgs = (node: string): string[] => ['unmount', '--block-device', node, NO_DIALOG];

/** Why a request did not do what was asked. */
export type UdisksFailure = 'busy' | 'not-allowed' | 'daemon' | 'missing' | 'timeout' | 'other';

/** A request the service refused or could not answer: its kind, and the service's own words for the `other` kind. */
export interface UdisksRefusal {
  failure: UdisksFailure;
  detail: string;
}

/** `made`: AIM made the mount (false: the desktop had already mounted it, and it is not AIM's to unmount). */
export type MountOutcome = { ok: true; made: boolean } | ({ ok: false } & UdisksRefusal);
/** `wasMounted` false: the node was not mounted, which is as good as unmounted. */
export type UnmountOutcome = { ok: true; wasMounted: boolean } | ({ ok: false } & UdisksRefusal);

const ERROR_NAME = 'org.freedesktop.UDisks2.Error.';
/** udisksctl's line when no udisks service answers (no bus, or no daemon); it carries no error name. */
const NO_DAEMON_TEXT = 'Error connecting to the udisks daemon';

/** The service's own words after the error name (all of the text when it has none), for an answer AIM has no words of its own for. */
function detailOf(text: string): string {
  const named = text.lastIndexOf(ERROR_NAME);
  if (named === -1) return text.trim().slice(0, 200);
  const after = text.slice(named + ERROR_NAME.length);
  const sentence = after.indexOf(': ');
  return (sentence === -1 ? after : after.slice(sentence + 2)).trim().slice(0, 200);
}

/** The kind of failure a rejected `udisksctl` call is. */
function failureOf(error: unknown): UdisksRefusal {
  const text = messageOf(error);
  if (error instanceof SysError && error.kind === 'timeout') return { failure: 'timeout', detail: '' };
  if (text.includes(`${ERROR_NAME}DeviceBusy`)) return { failure: 'busy', detail: '' };
  if (text.includes(`${ERROR_NAME}NotAuthorized`)) return { failure: 'not-allowed', detail: '' };
  if (text.includes(NO_DAEMON_TEXT)) return { failure: 'daemon', detail: '' };
  if (error instanceof SysError && error.kind === 'failed' && text.includes('ENOENT')) return { failure: 'missing', detail: '' };
  // What the program printed, not the runner's own prefix ("udisksctl mount exited with code 1:").
  return { failure: 'other', detail: detailOf(error instanceof SysError && error.stderr.trim() !== '' ? error.stderr : text) };
}

/** Mounts `node` read-only. An already mounted node is a success that is not AIM's; never rejects. */
export async function udisksMount(run: SourceRunner, node: string): Promise<MountOutcome> {
  try {
    await run('udisksctl', mountArgs(node), { timeoutMs: MOUNT_TIMEOUT_MS, env: ENV });
    return { ok: true, made: true };
  } catch (error) {
    if (messageOf(error).includes(`${ERROR_NAME}AlreadyMounted`)) return { ok: true, made: false };
    return { ok: false, ...failureOf(error) };
  }
}

/** Unmounts `node`. A node that is not mounted is a success; never rejects. */
export async function udisksUnmount(run: SourceRunner, node: string): Promise<UnmountOutcome> {
  try {
    await run('udisksctl', unmountArgs(node), { timeoutMs: UNMOUNT_TIMEOUT_MS, env: ENV });
    return { ok: true, wasMounted: true };
  } catch (error) {
    if (messageOf(error).includes(`${ERROR_NAME}NotMounted`)) return { ok: true, wasMounted: false };
    return { ok: false, ...failureOf(error) };
  }
}

/** What a card reads when the desktop's disk service did not mount it, for `open`. */
export function mountRefusal({ failure, detail }: UdisksRefusal): string {
  switch (failure) {
    case 'busy':
      return 'Another program is using this card, so AIM could not mount it. Close what is using it, then try again.';
    case 'not-allowed':
      return 'The desktop did not allow AIM to mount this card, and AIM never shows a password dialog. Open the card in your file manager and AIM will read it there.';
    case 'daemon':
      return "AIM cannot reach the desktop's disk service (udisks), so it cannot mount this card. Open it in your file manager and AIM will read it there.";
    case 'missing':
      return 'This system has no udisksctl, so AIM cannot mount this card. Open it in your file manager and AIM will read it there.';
    case 'timeout':
      return "The desktop's disk service did not answer in time. Try again in a moment.";
    default:
      return `The desktop's disk service could not mount this card: ${detail}`;
  }
}

/** What a card reads when the desktop's disk service did not eject it. */
export function unmountRefusal({ failure, detail }: UdisksRefusal): string {
  switch (failure) {
    case 'busy':
      return 'Another program is using this card, so it was not ejected. Close what is using it, then try again.';
    case 'not-allowed':
      return 'The desktop did not allow AIM to eject this card, and AIM never shows a password dialog. Eject it in your file manager before removing it.';
    case 'daemon':
      return "AIM cannot reach the desktop's disk service (udisks), so it cannot eject this card. Eject it in your file manager before removing it.";
    case 'missing':
      return 'This system has no udisksctl, so AIM cannot eject this card. Eject it in your file manager before removing it.';
    case 'timeout':
      return "The desktop's disk service did not answer in time. Try again in a moment.";
    default:
      return `The desktop's disk service could not eject this card: ${detail}`;
  }
}

/** What AIM says of a card it mounted but cannot read or find (the desktop mounted it somewhere AIM cannot list). */
export const CANNOT_READ_MESSAGE = 'AIM mounted this card but cannot read it where the desktop put it. Open the card in your file manager, or eject and plug it in again.';
/** What a card reads when the desktop mounted it somewhere AIM cannot read, or it was gone when AIM looked (AIM did not mount it, so it does not say so). */
export const DESKTOP_MOUNT_UNREADABLE_MESSAGE = 'The desktop has mounted this card where AIM cannot read it. Eject the card and plug it in again.';
/** What an eject says of a volume with no device node to unmount. */
export const CANNOT_FIND_MESSAGE = 'AIM cannot tell which card this is. Eject it in your file manager before removing it.';
/** What an Eject says on Linux when the slot could not be looked at just before the unmount: nothing was unmounted. */
export const EJECT_NO_ANSWER_MESSAGE_LINUX = 'AIM could not check the card in this slot. Try again in a moment.';
/** What an Eject says on Linux when the lister has no way to eject (a lister without `eject`: none ships today). */
export const EJECT_NOT_POSSIBLE_MESSAGE_LINUX = 'AIM cannot eject this card here. Eject it in your file manager before removing it.';
/** What an Eject says when two cards answer to one id and neither can be told apart. */
export const EJECT_UNKNOWN_CARD_MESSAGE_LINUX = 'AIM no longer lists this card. Eject it in your file manager before removing it.';
