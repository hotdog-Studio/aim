// The worker's real resolver and real spawn over a fetched folder of Linux tools (Task 230b's real-program proof, kept as a test in Task 230d; design 6.8). The programs are
// shell scripts with an execute bit and the markers are the ones the fetch writes (`.aim-tool.json`, with `run` for a set), so what is real is everything the worker does with
// them: `resolveTool` (the bundled folder, a set's `run.path` folders, an empty PATH), `run` and `stream` (the tool's own `LD_LIBRARY_PATH` and `PATH` for ITS spawn and no
// other), and the refusal of a marker whose run entries are garbled, too many, too long, or lead out of the tool's folder through a link, dangling ones included.
// Linux only (shell scripts, an execute bit, file symlinks): scripts/platform-skips.json (`posix-shell`). Writes nothing outside its temp folder. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';

const NOT_LINUX = process.platform !== 'linux' && 'Linux only: shell scripts run by their execute bit, and file symlinks (the same rules run on both machines in tools-fetch-linux.test.mjs and the worker tests)';
const MARKER_FILE = '.aim-tool.json';
const RUN = { libraryPath: ['usr/lib/x86_64-linux-gnu', 'lib/x86_64-linux-gnu', 'usr/lib/hugin'], path: ['usr/bin'] };
const SHOW = 'echo "LD=$LD_LIBRARY_PATH"; echo "PATH=$PATH"';
const WORKER_LD = '/worker/own/lib';
const PATH_BEFORE = '/usr/bin:/bin';

describe('the real resolver and spawn over a fetched folder of Linux tools', { skip: NOT_LINUX }, () => {
  let root;
  let bundled;
  let hugin;
  let tools;
  let sys;
  const saved = { ld: process.env.LD_LIBRARY_PATH, path: process.env.PATH };

  const program = (relative, body) => {
    const file = path.join(bundled, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };
  const marker = (tool, body) => writeFileSync(path.join(bundled, tool, MARKER_FILE), typeof body === 'string' ? body : JSON.stringify(body));
  const lines = (text) => Object.fromEntries(text.trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
  const afterFirstLine = (text) => text.split('\n').slice(1).join('\n');
  const huginLd = () => RUN.libraryPath.map((p) => path.join(hugin, p)).join(':');
  /** Whether `hugin_executor` resolves once the hugin marker says `run`. */
  const resolves = async (body) => {
    marker('hugin', { schema: 1, run: body });
    tools.forgetTools();
    return (await tools.resolveTool('hugin_executor')) !== undefined;
  };

  before(async () => {
    tools = await import('../apps/worker/src/tools.ts');
    sys = await import('../apps/worker/src/sys.ts');
    root = mkdtempSync(path.join(tmpdir(), 'aim-run-settings-'));
    bundled = path.join(root, 'vendor', 'tools', 'linux-x64');
    hugin = path.join(bundled, 'hugin');
    program('hugin/usr/bin/nona', `echo nona-ran; ${SHOW}`);
    program('hugin/usr/bin/hugin_executor', 'exec nona "$@"');
    program('ffmpeg/bin/ffmpeg', SHOW);
    marker('ffmpeg', { schema: 1, tool: 'ffmpeg', kind: 'tar.xz' });
    marker('hugin', { schema: 1, tool: 'hugin', kind: 'deb-set', run: RUN });
    process.env.LD_LIBRARY_PATH = WORKER_LD;
    tools.configureTools({ configDir: path.join(root, 'config'), env: { PATH: '', AIM_BUNDLED_TOOLS_DIR: bundled }, platform: 'linux' });
    process.env.PATH = PATH_BEFORE;
  });

  after(() => {
    for (const [name, value] of [['LD_LIBRARY_PATH', saved.ld], ['PATH', saved.path]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('resolves a set\'s program through its run.path with an empty PATH, and gives the tool its own library and program folders for its spawn and no other tool\'s', async () => {
    const found = await tools.resolveTool('hugin_executor');
    assert.equal(found?.via, 'bundled');
    assert.equal(found?.path, path.join(hugin, 'usr', 'bin', 'hugin_executor'));
    // hugin_executor starts nona BY NAME: that only works because the tool's PATH entry is in front for this spawn.
    const hug = await sys.run('hugin_executor', []);
    assert.match(hug.stdout, /^nona-ran/);
    const hugEnv = lines(afterFirstLine(hug.stdout));
    assert.equal(hugEnv.LD, `${huginLd()}:${WORKER_LD}`);
    assert.equal(hugEnv.PATH, `${path.join(hugin, 'usr', 'bin')}:${PATH_BEFORE}`);
    const ff = lines((await sys.run('ffmpeg', [])).stdout);
    assert.equal(ff.LD, WORKER_LD, 'another tool\'s spawn has none of it');
    assert.equal(ff.PATH, PATH_BEFORE);
    assert.equal((await tools.resolveTool('ffmpeg'))?.path, path.join(bundled, 'ffmpeg', 'bin', 'ffmpeg'), 'a single archive resolves with an empty PATH too');
  });

  it('gives a streamed spawn the same settings, leaves the worker\'s own environment as it was, and lets a caller\'s own LD_LIBRARY_PATH replace the worker\'s before the tool\'s folders go in front', async () => {
    const streamed = [];
    await sys.stream('nona', [], { onStdoutLine: (l) => streamed.push(l) });
    assert.equal(streamed[0], 'nona-ran');
    assert.equal(streamed[1], `LD=${huginLd()}:${WORKER_LD}`);
    assert.equal(process.env.LD_LIBRARY_PATH, WORKER_LD);
    assert.equal(process.env.PATH, PATH_BEFORE);
    const caller = lines(afterFirstLine((await sys.run('nona', [], { env: { LD_LIBRARY_PATH: '/caller/lib' } })).stdout));
    assert.equal(caller.LD, `${huginLd()}:/caller/lib`);
  });

  it('does not find a set whose marker is broken (and guesses no run settings), while a single archive with a broken marker still runs', async () => {
    for (const body of ['not json', { schema: 1, run: { libraryPath: ['../x'], path: ['usr/bin'] } }, { schema: 1, run: { libraryPath: ['/usr/lib'], path: ['usr/bin'] } }]) {
      marker('hugin', body);
      tools.forgetTools();
      assert.equal(await tools.resolveTool('hugin_executor'), undefined, JSON.stringify(body)); // NOSONAR S9382: one marker after the other over the one tool
      await assert.rejects(sys.run('hugin_executor', []), /ENOENT|failed/); // NOSONAR S9382: see above
    }
    marker('ffmpeg', 'not json');
    tools.forgetTools();
    assert.equal((await sys.run('ffmpeg', [])).stdout.includes(`LD=${WORKER_LD}`), true);
  });

  it('refuses run entries with a control character, too many entries and an entry that is too long', async () => {
    const many = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
    for (const run of [
      { libraryPath: ['usr/lib\nusr/evil'], path: ['usr/bin'] },
      { libraryPath: many(17, 'usr/lib'), path: [...many(15, 'usr/bin'), 'usr/bin'] },
      { libraryPath: [`usr/${'a'.repeat(509)}`], path: ['usr/bin'] },
    ]) {
      assert.equal(await resolves(run), false, JSON.stringify(run).slice(0, 80)); // NOSONAR S9382: one marker after the other over the one tool
    }
  });

  it('refuses a run entry that leaves the tool\'s folder through a link (or passes through one), keeps one that stays inside, a missing folder, and a tool folder that is itself a link', async () => {
    const outside = path.join(root, 'outside');
    mkdirSync(path.join(outside, 'lib'), { recursive: true });
    symlinkSync(outside, path.join(hugin, 'escape'));
    for (const entry of ['escape', 'escape/lib', 'escape/not/there']) {
      assert.equal(await resolves({ libraryPath: [entry], path: ['usr/bin'] }), false, entry); // NOSONAR S9382: one entry after the other
    }
    mkdirSync(path.join(hugin, 'usr', 'real-lib'), { recursive: true });
    symlinkSync(path.join(hugin, 'usr', 'real-lib'), path.join(hugin, 'usr', 'lib-link'));
    assert.equal(await resolves({ libraryPath: ['usr/lib-link', 'usr/not-there'], path: ['usr/bin'] }), true);
    const kept = await tools.resolveTool('hugin_executor');
    assert.deepEqual(kept?.run?.libraryPath, [path.join(hugin, 'usr', 'lib-link'), path.join(hugin, 'usr', 'not-there')]);
    assert.match((await sys.run('hugin_executor', [])).stdout, /^nona-ran/);
    // the tool folder reached through a link
    const real = path.join(root, 'elsewhere', 'hugin');
    mkdirSync(path.join(real, 'usr'), { recursive: true });
    renameSync(path.join(hugin, 'usr', 'bin'), path.join(real, 'usr', 'bin'));
    mkdirSync(path.join(real, 'usr', 'lib'));
    writeFileSync(path.join(real, MARKER_FILE), JSON.stringify({ schema: 1, run: { libraryPath: ['usr/lib'], path: ['usr/bin'] } }));
    rmSync(hugin, { recursive: true, force: true });
    symlinkSync(real, hugin);
    tools.forgetTools();
    const viaLink = await tools.resolveTool('hugin_executor');
    assert.deepEqual(viaLink?.run?.path, [path.join(hugin, 'usr', 'bin')]);
    assert.match((await sys.run('hugin_executor', [])).stdout, /^nona-ran/);
  });

  it('judges a dangling link by where it points: out of the tool refused, inside kept, a loop refused', async () => {
    symlinkSync(path.join(root, 'outside-not-yet'), path.join(hugin, 'dangling-abs-out'));
    symlinkSync('../../outside-not-yet', path.join(hugin, 'dangling-rel-out'));
    symlinkSync(path.join(hugin, 'usr', 'later'), path.join(hugin, 'dangling-abs-in'));
    symlinkSync('usr/later', path.join(hugin, 'dangling-rel-in'));
    symlinkSync('loop-b', path.join(hugin, 'loop-a'));
    symlinkSync('loop-a', path.join(hugin, 'loop-b'));
    for (const entry of ['dangling-abs-out', 'dangling-abs-out/sub', 'dangling-abs-out/sub/deeper', 'dangling-rel-out', 'dangling-rel-out/sub', 'loop-a', 'loop-a/sub']) {
      assert.equal(await resolves({ libraryPath: [entry], path: ['usr/bin'] }), false, `refused: ${entry}`); // NOSONAR S9382: one entry after the other
    }
    for (const entry of ['dangling-abs-in', 'dangling-abs-in/sub', 'dangling-rel-in', 'dangling-rel-in/sub']) {
      assert.equal(await resolves({ libraryPath: [entry], path: ['usr/bin'] }), true, `kept: ${entry}`); // NOSONAR S9382: see above
    }
  });

  it('reads a null list of run entries as a garbled marker, not an absent one', async () => {
    for (const body of [{ libraryPath: null, path: ['usr/bin'] }, { libraryPath: ['usr/lib'], path: null }]) {
      assert.equal(await resolves(body), false, JSON.stringify(body)); // NOSONAR S9382: one marker after the other over the one tool
    }
  });
});
