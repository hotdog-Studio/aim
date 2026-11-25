// scripts/tool-links.mjs — the rule for a symbolic link inside a bundled tool's folder (Task 230c, design 6.8).
//
// Debian's libraries are full of links (`libfoo.so.1 -> libfoo.so.1.2.3`), and `tools:fetch` keeps them (scripts/tools-unpack.mjs: a link stays when it leads inside the tool's own
// folder). A Linux build folder carries them the same way, as RELATIVE links: a copy of each would double the set, and an absolute one would break when the folder is packaged and
// installed somewhere else. The rule, the same one the fetch applies in the tools folder:
//   - the target is relative (no absolute path, no backslash);
//   - read name by name from the folder the link is in, where each name that is itself a link is followed to where it really is, every step stays inside the tool's folder
//     (`a/esc -> up/..` with `a/up -> ..` leaves, though read as text it names `a`); a name that is not there is not followed: a link that leads to nothing stays, as the fetch leaves it.
// `toolLinkProblem` says why a link breaks the rule, or gives undefined. It reads the file system through `io` (lstat, readlink, realpath: the real ones by default) so that every
// step of the walk is proven on every machine over a made-up tree (scripts/tool-links.test.mjs), where making a real link needs a privilege on Windows.
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { printable } from './printable.mjs';

const REAL = { lstat: lstatSync, readlink: readlinkSync, realpath: realpathSync };

/** What every refusal ends with: the rule, so that the reader knows what would have been accepted. */
const RULE = "a link in a tool's folder is carried only when it is relative and leads inside that folder";

/** Whether `resolved` is `root` or below it (both real paths). */
const inside = (root, resolved) => {
  const relative = path.relative(root, resolved);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** What is wrong with the text of a link's target on its own (an absolute path, a backslash), or undefined. */
function targetProblem(target) {
  if (path.posix.isAbsolute(target)) return 'an absolute path';
  return target.includes('\\') ? 'which holds a backslash' : undefined;
}

/** One step of a link's target from `current` (a real path): `..` goes to the parent of where it is, a name that is a link goes to where it really is, any other name (also one that is not there) just is. */
function stepOf(io, current, name) {
  if (name === '..') return path.dirname(current);
  const next = path.join(current, name);
  try {
    return io.lstat(next).isSymbolicLink() ? io.realpath(next) : next;
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ELOOP') return next;
    throw e;
  }
}

/** Whether the target, read as text from the folder the link is in (`at` below `root`), goes up past the top of the tool: the fetch (scripts/tools-unpack.mjs `linkProblem`) refuses such a link whatever the walk says. */
function leavesAsText(root, at, target) {
  const relative = path.relative(root, at).split(path.sep).join('/');
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relative), target));
  return resolved === '..' || resolved.startsWith('../');
}

/** The first step of the target of the link `at`, walked from its folder, that goes outside `top` or through a file, as a sentence; undefined when every step stays inside. */
function walkProblem(io, top, at, target) {
  let current = io.realpath(path.dirname(at));
  for (const name of target.split('/').filter((part) => part !== '' && part !== '.')) {
    try {
      current = stepOf(io, current, name);
    } catch (e) {
      if (e?.code !== 'ENOTDIR') throw e;
      return `${printable(at)} is a link to ${printable(target)}, which runs through a file that is not a folder: ${RULE}`;
    }
    if (!inside(top, current)) return `${printable(at)} is a link that leads outside its tool's folder (to ${printable(current)}): ${RULE}`;
  }
  return undefined;
}

/**
 * Why the link at `at` (a path whose folder is a real folder, not a link) may not stay in the tool folder `root`, as a sentence that names it; undefined when it may. The
 * target is read from the file system, so the link must exist there. The verdict is the fetch's (scripts/tools-unpack.mjs): the same links stay, the same are refused
 * (scripts/tool-links-parity.test.mjs holds the two to it).
 */
export function toolLinkProblem(root, at, io = REAL) {
  const target = io.readlink(at);
  const text = targetProblem(target);
  if (text !== undefined) return `${printable(at)} is a link to ${printable(target)}, ${text}: ${RULE}`;
  const walked = walkProblem(io, io.realpath(root), at, target);
  if (walked !== undefined) return walked;
  return leavesAsText(root, at, target) ? `${printable(at)} is a link to ${printable(target)}, which leaves its tool's folder when read as text: ${RULE}` : undefined;
}
