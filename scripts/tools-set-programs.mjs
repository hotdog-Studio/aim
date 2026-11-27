// The program folders of a fetched SET of Debian packages (design 6.8): what they hold, said in one line and recorded in the marker, and the names a set may not
// hold. The worker's resolver searches a set's program folders (the marker's `run.path`: Debian's `usr/bin`) BEFORE PATH, for any name it is asked: a package that
// brought a program with the name of another tool's program, or of a system program the worker asks for by name (`mount`, `lsblk`, `gphoto2`), would be run in its place.
// The fetch refuses such a set after it is unpacked and before anything is put in place.
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { printable } from './printable.mjs';

/**
 * The programs the worker asks for by name that no key of the manifest fetches (the system's: the block-device commands, udisksctl, gphoto2, the Immich CLI and the Windows
 * helper). `scripts/tools-manifest.test.mjs` pins the list to the worker's own table (`apps/worker/src/tool-needs.ts`: every name it asks for, less FETCHED_TOOLS).
 */
export const SYSTEM_PROGRAMS = ['aim-helper', 'blkid', 'blockdev', 'gphoto2', 'immich', 'lsblk', 'mount', 'udisksctl', 'umount'];

const byName = (a, b) => a.localeCompare(b);

/**
 * Whether the link `at` leads to a folder inside `stageReal` (the real path of the tool's folder): a link of a merged `/usr` (`bin -> usr/bin`) is a folder, not a program. A link that leaves
 * the tool's folder is not followed (what is outside is not the tool's to say), and one that cannot be read (dangling, a loop, no permission) is not judged a folder either: both stay names,
 * the safe side.
 */
async function linksToFolderInside(at, stageReal) {
  try {
    const real = await realpath(at);
    const from = path.relative(stageReal, real);
    if (from.startsWith('..') || path.isAbsolute(from)) return false;
    return (await stat(real)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The names in each of `folders` (relative to `stage`: every folder the worker's resolver searches for the tool, `programPlaces`) as `[[folder, names]]`, each list sorted. Only files and
 * links count as names: a sub-folder named like a program is not a program, and neither is a link whose target is a folder inside the tool's folder (judged by what it points at, see
 * linksToFolderInside); a folder that is not there holds none.
 */
export async function setProgramNames(stage, folders) {
  const stageReal = await realpath(stage).catch(() => path.resolve(stage)); // a folder that is not there holds no names, below
  const found = await Promise.all(
    folders.map(async (folder) => {
      const dir = path.join(stage, ...folder.split('/'));
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        const kept = await Promise.all(
          entries.map(async (entry) => {
            if (entry.isDirectory()) return undefined;
            if (entry.isSymbolicLink() && (await linksToFolderInside(path.join(dir, entry.name), stageReal))) return undefined;
            return entry.name;
          }),
        );
        return [folder, kept.filter((name) => name !== undefined).toSorted(byName)];
      } catch (e) {
        if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return [folder, []];
        throw e;
      }
    }),
  );
  return found;
}

/** Every name of `byFolder` once, sorted: what the marker records. */
export const programNamesIn = (byFolder) => [...new Set(byFolder.flatMap(([, names]) => names))].toSorted(byName);

/** What one folder holds, as words: `the program folder usr/bin holds 3 names: a, b, c`. */
function folderSentence(folder, names) {
  const count = `${names.length} name${names.length === 1 ? '' : 's'}`;
  return `the program folder ${folder} holds ${count}: ${names.map((n) => printable(n)).join(', ')}`;
}

/** The one line that says what the program folders hold. */
export const programNamesLine = (toolName, byFolder) => `  ${toolName}: ${byFolder.filter(([, names]) => names.length > 0).map(([folder, names]) => folderSentence(folder, names)).join('; ')}`;

/**
 * The programs the lane's suites ask for by name that neither a key fetches nor the worker's table lists (the lane makes or installs them itself: heif-enc, the ASC MHL tools).
 * `scripts/tools-manifest.test.mjs` pins the list to the lane's probes (scripts/lane-tools.mjs).
 */
export const LANE_PROGRAMS = ['ascmhl', 'ascmhl-debug', 'heif-enc'];

/** Which tool of the key provides (or checks) each program name, other than the set itself: `Map(name -> tool)`. `all` is the key's fetchable things, Node included. */
function ownersOther(all, setName) {
  const owners = new Map();
  for (const [tool, entry] of Object.entries(all)) {
    if (tool === setName) continue;
    for (const program of [...(entry.provides ?? []), ...(entry.alsoChecks ?? [])]) owners.set(program, tool);
  }
  return owners;
}

/** What a name in a set's program folder is the name of, when it may not be: another tool's program, or a system program; else undefined. */
function reservedAs(name, owners) {
  const owner = owners.get(name);
  if (owner !== undefined) return `a program of the tool ${owner}`;
  if (SYSTEM_PROGRAMS.includes(name)) return 'a system program the worker asks for by name';
  return LANE_PROGRAMS.includes(name) ? "a program the lane's suites ask for by name" : undefined;
}

/**
 * The reasons a set may not be put in place: a name in a program folder that is a program of another tool of the same key, or a system program the worker asks for by
 * name. `[]` when none. Each reason is one sentence for the tool's failure message.
 */
export function setProgramProblems(setName, byFolder, all) {
  const owners = ownersOther(all, setName);
  const problems = [];
  for (const [folder, names] of byFolder) {
    for (const name of names) {
      const reserved = reservedAs(name, owners);
      if (reserved !== undefined) problems.push(`the program folder ${folder} of ${setName} holds ${printable(name)}, the name of ${reserved}: refused (the worker searches that folder before PATH for any name, so it would be run in its place)`);
    }
  }
  return problems;
}
