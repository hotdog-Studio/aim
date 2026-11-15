// scripts/pe-imports.mjs — which system DLLs the programs of the Windows image need, read from their PE import tables (nothing is run). Two users:
// the Windows stage's base check on the agent's host (scripts/ci-images-base.mjs: `neededDlls`) and the start check's walk inside the container
// (scripts/ci-images-probe.mjs, which embeds `peImports` as source). The loader needs every name in a program's (and its DLLs') STATIC import table
// to start the program (a missing one ends it 0xC0000135, STATUS_DLL_NOT_FOUND); a DELAY-LOAD name is only needed when a function from it is called.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/** The loader's virtual names (API sets): no file of that name exists to look for. */
export const isApiSet = (name) => name.startsWith('api-ms-') || name.startsWith('ext-ms-');

/**
 * The imports of one PE file (a Buffer): `{ s: [static names], d: [delay-load names] }`, lower case. A file that is not a PE, or is cut short, gives
 * what could be read. Every read is bounded by the file's size and a name by 260 characters, so a damaged file ends the loop.
 * The function is EMBEDDED as text in the one-line script the start check runs inside the container (`peImports.toString()`): it must stay
 * self-contained, with single quotes only, no double quote, no backslash, no comment, and a semicolon at the end of every statement.
 */
export function peImports(b) {
  const out = { s: [], d: [] };
  if (b.length < 64) return out;
  const pe = b.readUInt32LE(60);
  if (pe + 26 > b.length || b.readUInt32LE(pe) !== 17744) return out;
  const o = pe + 24;
  const dd = o + (b.readUInt16LE(o) === 523 ? 112 : 96);
  if (dd + 108 > b.length) return out;
  const secs = [];
  for (let i = 0; i < b.readUInt16LE(pe + 6); i++) {
    const s = o + b.readUInt16LE(pe + 20) + i * 40;
    if (s + 40 > b.length) break;
    secs.push([b.readUInt32LE(s + 12), Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16)), b.readUInt32LE(s + 20)]);
  }
  const off = (r) => {
    const hit = secs.find(([v, z]) => r >= v && r < v + z);
    return hit === undefined ? -1 : r - hit[0] + hit[2];
  };
  const str = (p) => {
    let e = p;
    while (e < b.length && e - p < 260 && b[e] !== 0) e++;
    return b.toString('latin1', p, e).toLowerCase();
  };
  const table = (rva, size, at, key) => {
    let p = rva === 0 ? -1 : off(rva);
    while (p >= 0 && p + size <= b.length) {
      const name = b.readUInt32LE(p + at);
      const q = name === 0 ? -1 : off(name);
      if (q < 0 || q >= b.length) break;
      out[key].push(str(q));
      p += size;
    }
  };
  table(b.readUInt32LE(dd + 8), 20, 12, 's');
  table(b.readUInt32LE(dd + 104), 32, 4, 'd');
  return out;
}

/** The function's source on one line, for the in-container script (see `peImports`). */
export const peImportsSource = () => peImports.toString().split('\n').map((line) => line.trim()).join(' ');

/** The `.dll` files of a folder by lower-case name (the loader compares names without regard to case). */
function filesOf(dir, readdir) {
  try {
    return new Map(readdir(dir).map((name) => [name.toLowerCase(), path.join(dir, name)]));
  } catch {
    return new Map();
  }
}

/**
 * One program's names: `{ s, d, apiSets, problems }` where `s` and `d` are the static and the delay-load names (lower case, each once) that no file beside the program
 * provides, read through the DLLs that are beside it (transitively), and `apiSets` counts the virtual names left out; a file that cannot be read
 * or parsed is one line in `problems` and the rest goes on.
 */
function namesOf(program, read, readdir) {
  const beside = filesOf(path.dirname(program), readdir);
  const seen = new Set([path.resolve(program)]);
  const queue = [program];
  const found = { s: new Set(), d: new Set(), apiSets: 0, problems: [] };
  const sort = (name, into) => {
    const local = beside.get(name);
    if (isApiSet(name)) found.apiSets += 1;
    else if (local === undefined) into.add(name);
    else if (!seen.has(path.resolve(local))) {
      seen.add(path.resolve(local));
      queue.push(local);
    }
  };
  for (const file of queue) {
    let imports;
    try {
      imports = peImports(read(file));
    } catch (error) {
      found.problems.push(`${file}: ${String(error.message).split('\n')[0]} (its imports are not counted)`);
      continue;
    }
    for (const name of imports.s) sort(name, found.s);
    for (const name of imports.d) sort(name, found.d);
  }
  return found;
}

/**
 * The system DLLs a set of programs need that are not shipped beside them. `programs` are paths; the DLLs beside a program are read on transitively. Returns
 * `{ needed, wanted, apiSets, problems }`: `needed` is a Map name -> the programs (base names) whose static import tables, or those of the DLLs they load, name it;
 * `wanted` is the same for names only a delay-load table names (a program fails only when it calls into them); `apiSets` counts the virtual names left
 * out. `read(file)` returns a Buffer, `readdir(dir)` the names in a folder.
 */
export function neededDlls({ programs, read = (f) => readFileSync(f), readdir = (d) => readdirSync(d) }) {
  const needed = new Map();
  const wanted = new Map();
  let apiSets = 0;
  const problems = [];
  const note = (map, name, by) => map.set(name, [...(map.get(name) ?? []), by]);
  for (const program of programs) {
    const found = namesOf(program, read, readdir);
    const by = path.basename(program);
    for (const name of found.s) note(needed, name, by);
    for (const name of found.d) note(wanted, name, by);
    apiSets += found.apiSets;
    problems.push(...found.problems);
  }
  for (const name of needed.keys()) wanted.delete(name);
  return { needed, wanted, apiSets, problems };
}
