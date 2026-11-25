// Tests for scripts/tool-links.mjs (Task 230c, design 6.8): the rule for a symbolic link inside a bundled tool's folder. Every case runs on every machine, over a made-up tree
// that stands in for the file system (a link needs a privilege on Windows), so the walk that reads a link's target name by name is proven here with the real code and no
// real link; scripts/build-app.test.mjs runs the same rule over real links where the system makes them.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { toolLinkProblem } from './tool-links.mjs';

const ROOT = path.resolve('/aim-test/hugin');
const OUTSIDE = path.resolve('/aim-test');

/** The place a relative path `rel` of the tree has on disk. */
const at = (rel) => path.join(ROOT, ...rel.split('/'));

/**
 * The file system as `toolLinkProblem` reads it (lstat, readlink, realpath), over `spec`: `{ 'usr/lib/libx.so.1': 'file', 'usr/lib/libx.so': { link: 'libx.so.1' }, 'usr': 'dir' }`.
 * A folder that no entry names but whose children are listed exists. Only places under ROOT are looked up (a walk stops at the first step that leaves it).
 */
function fakeFs(spec) {
  const keyOf = (place) => path.relative(ROOT, place).split(path.sep).filter((part) => part !== '').join('/');
  const entries = new Map(Object.entries(spec));
  for (const name of Object.keys(spec)) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i += 1) if (!entries.has(parts.slice(0, i).join('/'))) entries.set(parts.slice(0, i).join('/'), 'dir');
  }
  entries.set('', 'dir');
  const missing = (code, place) => Object.assign(new Error(`${code}: ${place}`), { code });
  /** Where the link `name` (a key) with `target` leads, as a key ('' for the top). */
  const leadsTo = (name, target) => {
    const folder = path.posix.dirname(name) === '.' ? '' : path.posix.dirname(name);
    const key = path.posix.normalize(path.posix.join(folder, target));
    return key === '.' ? '' : key;
  };
  const realKey = (key, depth = 0) => {
    if (depth > 20) throw missing('ELOOP', key);
    let done = '';
    for (const part of key === '' ? [] : key.split('/')) {
      const next = done === '' ? part : `${done}/${part}`;
      const entry = entries.get(next);
      if (entry === undefined) throw missing('ENOENT', next);
      done = typeof entry === 'object' ? realKey(leadsTo(next, entry.link), depth + 1) : next;
    }
    return done;
  };
  return {
    lstat: (place) => {
      const key = keyOf(place);
      const parts = key.split('/');
      for (let i = 1; i < parts.length; i += 1) if (entries.get(parts.slice(0, i).join('/')) === 'file') throw missing('ENOTDIR', place);
      const entry = entries.get(key);
      if (entry === undefined) throw missing('ENOENT', place);
      return { isSymbolicLink: () => typeof entry === 'object' };
    },
    readlink: (place) => {
      const entry = entries.get(keyOf(place));
      if (typeof entry !== 'object') throw missing('EINVAL', place);
      return entry.link;
    },
    realpath: (place) => path.join(ROOT, ...realKey(keyOf(place)).split('/').filter((part) => part !== '')),
  };
}

/** What the rule says about the link at `rel` in a tree. */
const problem = (spec, rel) => toolLinkProblem(ROOT, at(rel), fakeFs(spec));

describe('a link inside a tool folder that may stay (design 6.8)', () => {
  it('a relative link to a file beside it, and a chain of them: libfoo.so -> libfoo.so.1 -> libfoo.so.1.2.3', () => {
    const tree = { 'usr/lib/libfoo.so.1.2.3': 'file', 'usr/lib/libfoo.so.1': { link: 'libfoo.so.1.2.3' }, 'usr/lib/libfoo.so': { link: 'libfoo.so.1' } };
    assert.equal(problem(tree, 'usr/lib/libfoo.so.1'), undefined);
    assert.equal(problem(tree, 'usr/lib/libfoo.so'), undefined);
  });

  it('a relative link up and over to a folder of the tool, and to the folder it is in or the top of the tool', () => {
    const tree = { 'opt/data/f': 'file', 'usr/lib/foo': { link: '../../opt' }, 'usr/lib/here': { link: '.' }, 'usr/top': { link: '..' }, 'usr/lib/deep': { link: '../../opt/data/f' } };
    for (const rel of ['usr/lib/foo', 'usr/lib/here', 'usr/top', 'usr/lib/deep']) assert.equal(problem(tree, rel), undefined, rel);
  });

  it('a link to a place that is not there (the fetch left it as it was): a dangling link stays', () => {
    assert.equal(problem({ 'usr/lib/x': { link: 'nothing/here' } }, 'usr/lib/x'), undefined);
  });

  it('a name that is a link in the middle of the target is followed to where it really is, inside the tool', () => {
    const tree = { 'opt/real/f': 'file', 'usr/alias': { link: '../opt/real' }, 'usr/lib/x': { link: '../alias/f' } };
    assert.equal(problem(tree, 'usr/lib/x'), undefined);
  });

  it('two links that lead to each other are no way out (the system answers a loop with an error, the walk stops there)', () => {
    const tree = { 'a': { link: 'b' }, 'b': { link: 'a' } };
    assert.equal(problem(tree, 'a'), undefined);
  });
});

describe('a link that may not stay (design 6.8)', () => {
  it('an absolute target is refused, naming the link and the target', () => {
    const found = problem({ 'usr/lib/x': { link: '/usr/lib/libx.so.1' } }, 'usr/lib/x');
    assert.ok(found?.startsWith(`${at('usr/lib/x')} is a link to /usr/lib/libx.so.1, an absolute path`), found);
    assert.match(found, /relative/);
  });

  it('a target with a backslash is refused (no Debian package has one; the folder may be read on Windows)', () => {
    const found = problem({ 'usr/lib/x': { link: '..\\..\\x' } }, 'usr/lib/x');
    assert.ok(found?.startsWith(`${at('usr/lib/x')} is a link to ..\\..\\x, which holds a backslash`), found);
  });

  it('a link that goes up past the top of the tool is refused with the place it leads to', () => {
    const found = problem({ 'usr/lib/x': { link: '../../../elsewhere' } }, 'usr/lib/x');
    assert.ok(found?.startsWith(`${at('usr/lib/x')} is a link that leads outside its tool's folder (to ${OUTSIDE})`), found);
  });

  it('two steps that each stay inside the text and together leave: up -> .. is fine, esc -> up/.. is not (read as text it names the folder it is in)', () => {
    const tree = { 'a/up': { link: '..' }, 'a/esc': { link: 'up/..' } };
    assert.equal(problem(tree, 'a/up'), undefined, 'a/up leads to the top of the tool');
    const found = problem(tree, 'a/esc');
    assert.ok(found?.startsWith(`${at('a/esc')} is a link that leads outside its tool's folder (to ${OUTSIDE})`), found);
  });

  it('a link that leaves through another link: a folder that is a link, then up', () => {
    const tree = { 'opt/real/f': 'file', 'usr/alias': { link: '../opt/real' }, 'usr/lib/x': { link: '../alias/../../../out' } };
    assert.match(problem(tree, 'usr/lib/x'), /leads outside its tool's folder/);
  });

  it('a target that runs through a regular file as if it were a folder is refused, naming the link and the target (not a raw lstat error)', () => {
    const found = problem({ f: 'file', dang: { link: 'f/x/y' } }, 'dang');
    assert.ok(found?.startsWith(`${at('dang')} is a link to f/x/y, which runs through a file that is not a folder`), found);
    assert.match(found, /relative/);
  });

  it('a target that leaves the folder when it is read as text is refused though the walk through a link would stay inside (the fetch refuses the same link)', () => {
    const tree = { 'a/b/c/f': 'file', lnk: { link: 'a/b/c' }, x: { link: 'lnk/../..' } };
    assert.equal(problem(tree, 'lnk'), undefined);
    const found = problem(tree, 'x');
    assert.ok(found?.startsWith(`${at('x')} is a link to lnk/../.., which leaves its tool's folder when read as text`), found);
  });

  it('prints a name from the disk as one line: a newline and an escape in the link name or the target are shown as text', () => {
    const found = problem({ 'x\nforged: ok': { link: '/etc/\u001b[2Jpasswd' } }, 'x\nforged: ok');
    assert.equal(found.includes('\n'), false, found);
    assert.equal(found.includes('\u001b'), false, found);
    assert.ok(found.includes(String.raw`x\x0aforged: ok`), found);
    assert.ok(found.includes(String.raw`\x1b[2Jpasswd`), found);
  });
});
