// Tests for scripts/preflight-native.mjs: the pure helpers (environment, process listings of both platforms, the tree of a pid,
// who survived), the real listing of this machine, and `runNative` driven through a fake world of processes for both platforms: a green
// run, and each way a run must go red (smoke, stop command, leftovers after the stop or after a hard end, a lock that is not taken over,
// a start that never gets healthy, an interrupt), with the clean-up checked in every case. The real run is `corepack pnpm preflight:native`.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { readFile, readdir, readlink } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import { removeWaiting } from './remove-waiting.mjs';
import { lockPidOf } from './start.mjs';
import {
  BIG_FILE_NAME,
  ENCODE_LIMIT_MS,
  HEALTH_LIMIT_MS,
  HEIC_FIXTURE,
  KILL_LIMIT_MS,
  LONG_CLIP_LIMIT_MS,
  LONG_CLIP_NAME,
  LONG_CLIP_SECONDS,
  RCLONE_CONF,
  STOP_GONE_LIMIT_MS,
  appRoles,
  bigCopyOf,
  chooseNode,
  commandLineOf,
  describeAll,
  descendants,
  freePorts,
  isFfmpeg,
  isLongEncode,
  killShapes,
  killTarget,
  listProcesses,
  longClipArgs,
  makeBigFile,
  makeLongClip,
  execBounded,
  endLimitMs,
  nativeEnv,
  parseProcStat,
  parseWindowsListing,
  withoutDeletedMark,
  proveHeifChild,
  proveOwnNode,
  programOf,
  nodeRunProblems,
  runsProgram,
  runNative,
  survivors,
  systemTool,
  workerVersionProblems,
} from './preflight-native.mjs';
import { missingToolsMessage } from './smoke-options.mjs';

const { AbortController } = globalThis;

// ── Pure helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('nativeEnv', () => {
  const given = { configDir: 'C:\\c', importDir: 'C:\\i', fakeDir: 'C:\\f', cardsDir: 'C:\\k', port: 4000, workerPort: 4001 };

  it('keeps the machine environment, drops every AIM_ variable, HOSTNAME and PORT, and sets the run', () => {
    const env = nativeEnv({
      ...given,
      base: { PATH: 'p', SystemRoot: 'C:\\Windows', AIM_USERNAME: 'x', aim_password: 'y', AIM_START_CMDS: '[]', AIM_HELPER_PATH: 'h', HOSTNAME: 'box', PORT: '99', TZ: 'Europe/Paris', app_version: '1.19.9' },
    });
    assert.equal(env.PATH, 'p');
    assert.equal(env.SystemRoot, 'C:\\Windows');
    for (const gone of ['AIM_USERNAME', 'aim_password', 'AIM_START_CMDS', 'AIM_HELPER_PATH', 'HOSTNAME', 'app_version']) assert.equal(gone in env, false, gone);
    assert.deepEqual(
      { ...env, PATH: undefined, SystemRoot: undefined },
      {
        PATH: undefined,
        SystemRoot: undefined,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        TZ: 'UTC',
        PORT: '4000',
        AIM_AUTH: 'on',
        AIM_CONFIG_DIR: 'C:\\c',
        AIM_ALLOWED_ROOTS: 'C:\\i',
        AIM_FAKE_DEVICES: 'C:\\f',
        AIM_TEST_CARDS: 'C:\\k',
        AIM_TEST_HOOKS: '1',
        AIM_WORKER_URL: 'http://127.0.0.1:4001',
      },
    );
  });
});

describe('nativeEnv and the tools', () => {
  const given = { configDir: 'C:\\c', importDir: 'C:\\i', fakeDir: 'C:\\f', cardsDir: 'C:\\k', port: 4000, workerPort: 4001 };

  it('passes the two variables that say where programs are, whatever their case, and no other AIM_ variable', () => {
    const env = nativeEnv({
      ...given,
      base: { AIM_BUNDLED_TOOLS_DIR: 'D:\\vendor\\tools', aim_tools_dir: 'D:\\mine', AIM_CONFIG_DIR: 'C:\\dev', AIM_PUBLIC_URL: 'x' },
    });
    assert.equal(env.AIM_BUNDLED_TOOLS_DIR, 'D:\\vendor\\tools');
    assert.equal(env.aim_tools_dir, 'D:\\mine');
    assert.equal(env.AIM_CONFIG_DIR, 'C:\\c', 'the run sets its own config folder over the one of the machine');
    assert.equal('AIM_PUBLIC_URL' in env, false);
  });

  it('sets no tool variable when the machine has none, so the AIM looks in its own places', () => {
    const env = nativeEnv({ ...given, base: { PATH: 'p' } });
    assert.equal('AIM_BUNDLED_TOOLS_DIR' in env, false);
    assert.equal('AIM_TOOLS_DIR' in env, false);
  });
});

describe('workerVersionProblems', () => {
  it('workerVersionProblems wants the worker\'s start line to name the version the shell reported, and says both values when it does not', () => {
    const log = (line) => `Created the import folder x\n${line}\nlistening\n`;
    assert.deepEqual(workerVersionProblems(log('aim v1.19.9 starting'), '1.19.9', 'the log'), []);
    assert.deepEqual(workerVersionProblems(log('aim vdev starting'), '1.19.9', 'the log of the first start'), [
      'the log of the first start: expected the worker\'s start line to name the version the shell reported, 1.19.9, observed "aim vdev starting"',
    ]);
    assert.deepEqual(workerVersionProblems(log('aim v1.19.90 starting'), '1.19.9', 'the log'), ['the log: expected the worker\'s start line to name the version the shell reported, 1.19.9, observed "aim v1.19.90 starting"']);
    assert.deepEqual(workerVersionProblems('', '1.19.9', 'the log'), ['the log: expected the worker\'s start line "aim v1.19.9 starting", observed no log']);
    assert.deepEqual(workerVersionProblems(log('something else'), '1.19.9', 'the log'), ['the log: expected the worker\'s start line "aim v1.19.9 starting", observed the log without one']);
  });

  it('workerVersionProblems judges the first start line, and says nothing where the shell reported no version (the facts of the app are judged apart)', () => {
    assert.equal(workerVersionProblems('aim vdev starting\naim v1.19.9 starting\n', '1.19.9', 'x').length, 1);
    assert.deepEqual(workerVersionProblems('aim vdev starting', undefined, 'x'), []);
    assert.equal(workerVersionProblems('aim vdev starting', '1.19.9', 'x', 'in the folder\'s file')[0], 'x: expected the worker\'s start line to name the version in the folder\'s file, 1.19.9, observed "aim vdev starting"');
  });

});

describe('the long clip and the rclone config', () => {
  it('names the ffmpeg process, and only it', () => {
    for (const name of ['ffmpeg', 'ffmpeg.exe', 'FFmpeg.EXE']) assert.equal(isFfmpeg({ name }), true, name);
    for (const name of ['ffprobe.exe', 'ffmpeg-wrapper.exe', 'myffmpeg', 'node.exe', 'ffmpeg.exe.bak']) assert.equal(isFfmpeg({ name }), false, name);
  });

  it('knows the encode of the long clip: x264 asked for and the clip named, in either case; a thumbnail or another encode is not it', () => {
    const encode = String.raw`C:\t\ffmpeg.exe -hide_banner -nostdin -y -i C:\x\fake\long\DCIM\100LONG\LONG0001.MP4 -c:v libx264 -preset slow out.mp4`;
    assert.equal(isLongEncode(encode), true);
    assert.equal(isLongEncode(encode.replace(LONG_CLIP_NAME, LONG_CLIP_NAME.toLowerCase())), true);
    assert.equal(isLongEncode(encode.replace('libx264', 'libwebp')), false);
    assert.equal(isLongEncode(encode.replace(LONG_CLIP_NAME, 'OTHER.MP4')), false);
    assert.equal(isLongEncode(''), false);
  });

  it('makes the clip with an argument array: synthetic 1080p, the long duration, written where it is told', () => {
    const args = longClipArgs('X:/out/LONG0001.MP4');
    assert.equal(args.at(-1), 'X:/out/LONG0001.MP4');
    assert.ok(args.includes(`testsrc2=size=1920x1080:rate=30:duration=${LONG_CLIP_SECONDS}`));
    assert.ok(args.includes('-nostdin') && args.includes('-y'));
    assert.ok(args.every((a) => typeof a === 'string'));
    assert.ok(longClipArgs('o', 7).includes('testsrc2=size=1920x1080:rate=30:duration=7'));
  });

  it('keeps the clip longer than any kill needs, and the wait for its encode longer than a device poll', () => {
    assert.ok(LONG_CLIP_SECONDS >= 120);
    assert.ok(ENCODE_LIMIT_MS >= 30_000);
  });

  it('gives the first start and the wait for the encode room for a machine 8 times slower than the one that measured them (11 s and 8 s)', () => {
    assert.ok(HEALTH_LIMIT_MS >= 240_000, String(HEALTH_LIMIT_MS));
    assert.ok(ENCODE_LIMIT_MS >= 120_000, String(ENCODE_LIMIT_MS));
  });

  it('gives the clip its own bound, well above the 30 s that failed on the 2-core agent', () => {
    assert.ok(LONG_CLIP_LIMIT_MS >= 300_000, String(LONG_CLIP_LIMIT_MS));
  });

  it('shows what Node reports for a timed-out execFile: killed, a signal, and only "Command failed" (no stderr under -loglevel error)', async () => {
    const run = promisify(execFile);
    const error = await run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeout: 300, windowsHide: true }).then(
      () => undefined,
      (e) => e,
    );
    assert.ok(error instanceof Error);
    assert.equal(error.killed, true);
    assert.ok(typeof error.signal === 'string' && error.signal !== '', String(error.signal));
    assert.match(error.message, /^Command failed: /);
    assert.equal(error.stderr, '');
    // a program that exits non-zero by itself is not killed
    const failed = await run(process.execPath, ['-e', 'process.exit(3)'], { windowsHide: true }).then(
      () => undefined,
      (e) => e,
    );
    assert.equal(failed.killed, false);
  });

  describe('execBounded', () => {
    it('resolves with stdout, asking for the bound it was given', async () => {
      const seen = [];
      const out = await execBounded('C:/t/x.exe', ['a'], 12_345, undefined, (file, args, options) => {
        seen.push(options);
        return Promise.resolve({ stdout: 'hello' });
      });
      assert.equal(out, 'hello');
      assert.equal(seen[0].timeout, 12_345);
      assert.equal(seen[0].windowsHide, true);
    });

    it('hands the signal it was given to the program (an aborted program is ended), and no signal when it was given none', async () => {
      const seen = [];
      const exec = (file, args, options) => {
        seen.push(options);
        return Promise.resolve({ stdout: '' });
      };
      const controller = new AbortController();
      await execBounded('C:/t/x.exe', ['a'], 1000, undefined, exec, controller.signal);
      await execBounded('C:/t/x.exe', ['a'], 1000, undefined, exec);
      assert.equal(seen[0].signal, controller.signal);
      assert.equal('signal' in seen[1], false);
      controller.abort();
      await assert.rejects(execBounded(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], 20_000, undefined, undefined, controller.signal), { name: 'AbortError' });
    });

    it('names the program and the bound when a tool is ended by it (every other tool of the scripts goes through here)', async () => {
      await assert.rejects(
        execBounded(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], 300),
        /^Error: node(\.exe)? did not finish within 0\.3 s \(the machine may be slow\): Command failed: /,
      );
      await assert.rejects(execBounded(process.execPath, ['-e', 'process.exit(3)'], 20_000), /^Error: Command failed: /);
    });
  });

  describe('makeLongClip', () => {
    const timedOut = () => Object.assign(new Error('Command failed: ffmpeg.exe -f lavfi -i testsrc2'), { killed: true, signal: 'SIGTERM', code: null, stderr: '' });

    it('runs the ffmpeg with the clip arguments and the clip bound, not the 30 s of the other tools', async () => {
      const seen = [];
      await makeLongClip('C:/t/ffmpeg.exe', 'X:/out/LONG0001.MP4', (file, args, options) => {
        seen.push({ file, args, options });
        return Promise.resolve({ stdout: '' });
      });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].file, 'C:/t/ffmpeg.exe');
      assert.deepEqual(seen[0].args, longClipArgs('X:/out/LONG0001.MP4'));
      assert.equal(seen[0].options.timeout, LONG_CLIP_LIMIT_MS);
      assert.equal(seen[0].options.windowsHide, true);
    });

    it('names the bound when the ffmpeg was ended by it, and keeps what Node said', async () => {
      await assert.rejects(
        makeLongClip('ffmpeg.exe', 'o.mp4', () => Promise.reject(timedOut()), 1500),
        (error) => {
          assert.match(error.message, /^ffmpeg did not finish making the long clip within 1\.5 s \(the machine may be slow\): Command failed: ffmpeg\.exe/);
          assert.equal(error.cause?.killed, true);
          return true;
        },
      );
      await assert.rejects(makeLongClip('ffmpeg.exe', 'o.mp4', () => Promise.reject(timedOut())), /within \d+ s \(the machine may be slow\)/);
    });

    it('ends a real ffmpeg stand-in that never finishes, by the bound it was given, and says so', async () => {
      // a Node program that never ends stands for the ffmpeg; the run is the real execFile, bounded to 300 ms
      const real = promisify(execFile);
      const began = Date.now();
      await assert.rejects(
        makeLongClip(process.execPath, 'unused', (file, args, options) => real(file, ['-e', 'setTimeout(() => {}, 60000)'], options), 300),
        /did not finish making the long clip within 0\.3 s \(the machine may be slow\)/,
      );
      assert.ok(Date.now() - began < 20_000);
    });

    it('leaves a full output buffer as it was: Node kills the child for it too, but no bound ended it', async () => {
      const full = Object.assign(new Error('stdout maxBuffer length exceeded'), { killed: true, signal: 'SIGTERM', code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      await assert.rejects(makeLongClip('ffmpeg.exe', 'o.mp4', () => Promise.reject(full)), (error) => error === full);
    });

    it('leaves another failure as it was: a non-zero exit is not a bound', async () => {
      const broken = new Error('Command failed: ffmpeg.exe\nUnknown encoder libx264');
      Object.assign(broken, { killed: false, code: 1 });
      await assert.rejects(makeLongClip('ffmpeg.exe', 'o.mp4', () => Promise.reject(broken)), (error) => {
        assert.equal(error, broken);
        return true;
      });
    });
  });

  // The big card of the app smoke's relaunch-during-a-quit step: one JPEG whose bytes are the real header of a fixture photo followed by nothing, stretched to the size that makes the folder exporter's copy last. The stop waits for
  // the file the worker is copying (the copy cannot be cut), so the size is what keeps the old AIM stopping while the relaunch asks for the lock.
  describe('makeBigFile', () => {
    const scratch = () => mkdtempSync(path.join(tmpdir(), 'aim-bigfile-'));

    it('makes a file of exactly the size asked, which starts with the header bytes and holds zeros after them, and makes its folders', () => {
      const dir = scratch();
      try {
        const out = path.join(dir, 'DCIM', '100BIG', BIG_FILE_NAME);
        const header = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 1, 2, 3, 4, 0xff, 0xd9]);
        makeBigFile(out, header, 1_000_000);
        const bytes = readFileSync(out);
        assert.equal(bytes.length, 1_000_000);
        assert.deepEqual([...bytes.subarray(0, header.length)], [...header]);
        assert.ok(bytes.subarray(header.length).every((b) => b === 0), 'the rest of the file is zeros');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('refuses a size that would cut the header, and leaves no file', () => {
      const dir = scratch();
      try {
        const out = path.join(dir, BIG_FILE_NAME);
        assert.throws(() => makeBigFile(out, Buffer.alloc(100), 99), /the big file's size \(99 bytes\) is smaller than its header \(100 bytes\)/);
        assert.throws(() => readFileSync(out), { code: 'ENOENT' });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // The folder exporter copies into a hidden `.<name>.<12 hex>.part` and renames it to the name: the copy that stays after the stop is the part's name without the dot and the hex.
    it('names the finished copy of the file a part is copying, and nothing for another file', () => {
      assert.equal(bigCopyOf('C:/x/import/photos/.BIG00001.JPG.0123456789ab.part'), 'C:/x/import/photos/BIG00001.JPG');
      assert.equal(bigCopyOf('/w/import/.BIG00001.JPG.0123456789ab.part'), '/w/import/BIG00001.JPG');
      assert.equal(bigCopyOf('C:/x/import/BIG00001.JPG'), undefined);
      assert.equal(bigCopyOf('C:/x/import/.BIG00001.JPG.nothex.part'), undefined);
      assert.equal(bigCopyOf('C:/x/import/.OTHER.JPG.0123456789ab.part'), undefined);
    });
  });

  it('writes an rclone config with one remote named local of the local file system', () => {
    assert.equal(RCLONE_CONF, '[local]\ntype = local\n');
  });
});

describe('proveHeifChild: the built HEIC decoder is run, not only found', () => {
  const ROOT = path.join(import.meta.dirname, '..');
  const exec = promisify(execFile);

  it('starts the child with the picture, the output, quality and the two limits, and takes a JPEG as the proof', async () => {
    const calls = [];
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200)]);
    const size = await proveHeifChild({ run: async (file, args) => void calls.push([file, args]), node: 'NODE', childFile: 'C:\\aim\\worker\\dist\\heif-wasm-child.mjs', src: 'in.heic', out: 'out.jpg', read: () => jpeg });
    assert.equal(size, jpeg.length);
    assert.deepEqual(calls, [['NODE', ['--no-warnings', 'C:\\aim\\worker\\dist\\heif-wasm-child.mjs', 'in.heic', 'out.jpg', '80', '64000000', String(256 * 1024 * 1024)]]]);
  });

  it('fails with the child\'s own words when it cannot start or cannot decode, and when its output is not a JPEG', async () => {
    const dead = Object.assign(new Error('Command failed'), { stderr: 'Error: Cannot find module libheif-js\n    at x' });
    await assert.rejects(proveHeifChild({ run: async () => { throw dead; }, node: 'n', childFile: 'c.mjs', src: 's', out: 'o', read: () => Buffer.alloc(0) }), /the built HEIC decoder c\.mjs did not convert s: Error: Cannot find module libheif-js$/);
    await assert.rejects(proveHeifChild({ run: async () => '', node: 'n', childFile: 'c.mjs', src: 's', out: 'o', read: () => Buffer.from('not a picture, but long enough '.repeat(10)) }), /exited 0 but o is not a JPEG/);
    await assert.rejects(proveHeifChild({ run: async () => '', node: 'n', childFile: 'c.mjs', src: 's', out: 'o', read: () => Buffer.from([0xff, 0xd8, 0xff]) }), /not a JPEG \(3 bytes\)/);
  });

  it('really converts the committed picture with the child (the TypeScript source here; the smoke runs the built file) into a JPEG', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-heic-proof-'));
    try {
      const size = await proveHeifChild({
        run: (file, args) => exec(file, args, { encoding: 'utf8', timeout: 50_000 }).then((r) => r.stdout),
        node: process.execPath,
        childFile: path.join(ROOT, 'apps', 'worker', 'src', 'transforms', 'heif-wasm-child.ts'),
        src: path.join(ROOT, HEIC_FIXTURE),
        out: path.join(dir, 'proof.jpg'),
        read: (file) => readFileSync(file),
      });
      assert.ok(size > 100, `${size} bytes`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('commandLineOf', () => {
  it('on win32 asks PowerShell, from its absolute path, for that pid only, with an argument array', async () => {
    const calls = [];
    const run = (file, args) => {
      calls.push({ file, args });
      return Promise.resolve('C:\\t\\ffmpeg.exe -i x\r\n');
    };
    assert.equal(await commandLineOf('win32', { SystemRoot: 'C:\\Windows' }, { run }, 4321), 'C:\\t\\ffmpeg.exe -i x');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(calls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.match(calls[0].args[3], /Win32_Process -Filter 'ProcessId=4321'/);
  });

  it('elsewhere reads /proc/<pid>/cmdline, its NUL separators made spaces, and starts no program', async () => {
    const io = {
      run: () => assert.fail('no program is started on Linux'),
      readFile: (file) => (file === '/proc/77/cmdline' ? Promise.resolve('/usr/bin/ffmpeg\0-i\0/c/LONG0001.MP4\0') : Promise.reject(new Error('gone'))),
    };
    assert.equal(await commandLineOf('linux', {}, io, 77), '/usr/bin/ffmpeg -i /c/LONG0001.MP4');
    assert.equal(await commandLineOf('linux', {}, io, 78), '', 'a process that has gone has no command line');
  });

  it('answers empty for a failed query and for a pid that is not a pid, and never builds a query from one', async () => {
    const run = () => Promise.reject(new Error('timed out'));
    assert.equal(await commandLineOf('win32', {}, { run }, 5), '');
    for (const pid of [0, -1, 1.5, Number.NaN, undefined]) {
      assert.equal(await commandLineOf('win32', {}, { run: () => assert.fail('no query for an invalid pid') }, pid), '');
    }
  });

  it('reads this machine for a process that is running: its own command line holds this script', async () => {
    const io = {
      run: (file, args) =>
        new Promise((resolve, reject) => {
          execFile(file, args, { encoding: 'utf8', windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
        }),
      readFile: (file) => readFile(file, 'utf8'),
    };
    const text = await commandLineOf(process.platform === 'win32' ? 'win32' : 'linux', process.env, io, process.pid);
    assert.match(text, /preflight-native\.test\.mjs|--test/);
  }, { timeout: 30_000 });
});

describe('freePorts', () => {
  it('gives different ports that can be bound right after', async () => {
    const [a, b] = await freePorts(2);
    assert.notEqual(a, b);
    for (const port of [a, b]) {
      const server = net.createServer();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('parseWindowsListing', () => {
  it('reads pid, parent, creation time and name, a name with commas whole, and skips what is not a line', () => {
    const text = '4,0,639000000000000000,System\r\n100,4,639000000000000001,my,odd.exe\r\n\r\nnot a line\r\n,,,\r\n';
    assert.deepEqual(parseWindowsListing(text), [
      { pid: 4, ppid: 0, started: '639000000000000000', name: 'System' },
      { pid: 100, ppid: 4, started: '639000000000000001', name: 'my,odd.exe' },
    ]);
  });
});

describe('parseProcStat', () => {
  it('reads the pid, the parent, the start time and a name with spaces and brackets', () => {
    const fields = Array.from({ length: 30 }, (_, i) => String(i + 3));
    fields[0] = 'S';
    fields[1] = '77'; // ppid
    fields[19] = '123456'; // starttime (field 22)
    assert.deepEqual(parseProcStat(`4242 (tmux: server (x)) ${fields.join(' ')}`), { pid: 4242, ppid: 77, started: '123456', name: 'tmux: server (x)', state: 'S' });
  });

  it('answers undefined for text that is not a stat line', () => {
    assert.equal(parseProcStat('garbage'), undefined);
    assert.equal(parseProcStat('x (name) S notanumber'), undefined);
  });
});

describe('withoutDeletedMark', () => {
  it('takes off the " (deleted)" the kernel appends to the link of a program whose file was removed or replaced, and only there', () => {
    assert.equal(withoutDeletedMark('/tmp/.mount_AIM-1.AbC123/aim (deleted)'), '/tmp/.mount_AIM-1.AbC123/aim');
    assert.equal(withoutDeletedMark('/usr/bin/node'), '/usr/bin/node');
    assert.equal(withoutDeletedMark('/odd (deleted)/node'), '/odd (deleted)/node', 'a name that has the words inside is no mark');
    assert.equal(withoutDeletedMark(''), '');
  });
});

describe('systemTool', () => {
  it('builds the path under SystemRoot, else C:\\Windows', () => {
    assert.equal(systemTool({ SystemRoot: 'D:\\Win' }, 'taskkill.exe'), 'D:\\Win\\System32\\taskkill.exe');
    assert.equal(systemTool({}, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });
});

describe('listProcesses', () => {
  it('on win32 asks PowerShell, from its absolute path and an argument array, for the CIM list', async () => {
    const calls = [];
    const run = (file, args) => {
      calls.push({ file, args });
      return Promise.resolve('10,1,500,a.exe\n11,10,501,b.exe\n');
    };
    const list = await listProcesses('win32', { SystemRoot: 'C:\\Windows' }, { run });
    assert.equal(list.length, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(calls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.match(calls[0].args[3], /Win32_Process/);
  });

  it('elsewhere reads /proc, skips a process that ended meanwhile, and starts no program', async () => {
    const stat = (pid, ppid, name) => `${pid} (${name}) S ${ppid} ${Array.from({ length: 17 }, () => '0').join(' ')} 900 0`;
    const files = { '/proc/5/stat': stat(5, 1, 'node'), '/proc/9/stat': stat(9, 5, 'worker') };
    const io = {
      run: () => assert.fail('no program is started on Linux'),
      readdir: () => Promise.resolve(['5', '9', '12', 'self', 'cpuinfo']),
      readFile: (file) => (file in files ? Promise.resolve(files[file]) : Promise.reject(new Error('gone'))),
    };
    const list = await listProcesses('linux', {}, io);
    assert.deepEqual(
      list.map((p) => [p.pid, p.ppid, p.name]),
      [
        [5, 1, 'node'],
        [9, 5, 'worker'],
      ],
    );
  });

  it('lists this machine, this process among it (the real PowerShell or /proc)', async () => {
    const io = {
      run: (file, args) =>
        new Promise((resolve, reject) => {
          execFile(file, args, { encoding: 'utf8', windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
        }),
      readdir,
      readFile: (file) => readFile(file, 'utf8'),
    };
    const list = await listProcesses(process.platform === 'win32' ? 'win32' : 'linux', process.env, io);
    const me = list.find((p) => p.pid === process.pid);
    assert.ok(me, 'this process is in the list');
    assert.equal(me.ppid, process.ppid);
    assert.notEqual(me.started, '');
  }, { timeout: 30_000 });
});

describe('descendants and survivors', () => {
  const p = (pid, ppid, name = 'x', started = '1') => ({ pid, ppid, started, name });
  const list = [p(1, 0), p(2, 1), p(3, 2), p(4, 1), p(5, 99), p(6, 3)];

  it('walks the tree below a pid, the pid first', () => {
    assert.deepEqual(
      descendants(list, 2).map((x) => x.pid),
      [2, 3, 6],
    );
    assert.deepEqual(
      descendants(list, 1).map((x) => x.pid).toSorted((a, b) => a - b),
      [1, 2, 3, 4, 6],
    );
  });

  it('is empty for a pid that is not listed', () => {
    assert.deepEqual(descendants(list, 777), []);
  });

  it('leaves out a process that names a pid of the tree as its parent but began before it: the pid was taken again', () => {
    const reused = [p(10, 1, 'node.exe', '500'), p(11, 10, 'aim-helper.exe', '600'), p(12, 10, 'MoNotificationUx.exe', '100'), p(13, 12, 'child-of-the-stranger', '700')];
    assert.deepEqual(
      descendants(reused, 10).map((x) => x.name),
      ['node.exe', 'aim-helper.exe'],
    );
  });

  it('keeps a child whose creation time cannot be read, or equals its parent’s', () => {
    assert.deepEqual(
      descendants([p(10, 1, 'a', '500'), p(11, 10, 'b', ''), p(12, 10, 'c', '500')], 10).map((x) => x.name),
      ['a', 'b', 'c'],
    );
  });

  it('survives a cycle in the listing', () => {
    assert.equal(descendants([p(1, 2), p(2, 1)], 1).length, 2);
  });

  it('does not count a zombie as a survivor: it is dead and only waits to be reaped', () => {
    const before = [p(2, 1, 'worker', '10'), p(3, 2, 'web', '11')];
    const now = [
      { ...p(2, 1, 'worker', '10'), state: 'Z' },
      { ...p(3, 2, 'web', '11'), state: 'S' },
    ];
    assert.deepEqual(survivors(before, now), [before[1]]);
  });

  it('names a survivor by pid and start time, so a pid taken by a later process is not one', () => {
    const before = [p(2, 1, 'worker', '10'), p(3, 2, 'web', '11')];
    const now = [p(2, 1, 'worker', '10'), p(3, 8, 'other', '99')];
    assert.deepEqual(survivors(before, now), [before[0]]);
    assert.deepEqual(survivors(before, []), []);
    assert.equal(describeAll(before), 'worker(2), web(3)');
  });
});

describe('lockPidOf', () => {
  it('reads the pid of a lock and nothing else', () => {
    assert.equal(lockPidOf('{"pid":42,"host":"x"}'), 42);
    assert.equal(lockPidOf('{"pid":0}'), undefined);
    assert.equal(lockPidOf('{"pid":"7"}'), undefined);
    assert.equal(lockPidOf('not json'), undefined);
    assert.equal(lockPidOf('null'), undefined);
  });
});

describe('the hard ends', () => {
  it('lists the shapes of each platform: Windows the supervisor, the worker and the helper; Linux the worker, then the supervisor', () => {
    assert.deepEqual(killShapes('win32'), ['supervisor', 'worker', 'helper']);
    assert.deepEqual(killShapes('linux'), ['worker', 'supervisor']);
  });

  it('gives a hard end 10 s, and a killed supervisor off Windows the 15 s of a stop: its worker stops in order (the parent-death watch)', () => {
    for (const shape of killShapes('win32')) assert.equal(endLimitMs('win32', shape), KILL_LIMIT_MS, shape);
    assert.equal(endLimitMs('linux', 'worker'), KILL_LIMIT_MS);
    assert.equal(endLimitMs('linux', 'supervisor'), STOP_GONE_LIMIT_MS);
  });

  it('picks the process to end: the supervisor, the lock holder, or the supervisor\'s own helper', () => {
    const tree = [
      { pid: 1, ppid: 0, name: 'node.exe' },
      { pid: 2, ppid: 1, name: 'aim-helper.exe' },
      { pid: 3, ppid: 1, name: 'node.exe' },
      { pid: 4, ppid: 3, name: 'aim-helper.exe' },
    ];
    const given = { tree, supervisorPid: 1, lockPid: 3 };
    assert.equal(killTarget('supervisor', given), 1);
    assert.equal(killTarget('worker', given), 3);
    assert.equal(killTarget('helper', given), 2);
    assert.equal(killTarget('helper', { ...given, tree: tree.slice(2) }), undefined);
  });
});

// ── runNative against a fake world ───────────────────────────────────────────────────────────────────────────────────

/**
 * A world of fake processes and the deps over it. A start makes a supervisor with a worker and a web (and, on win32, two helpers) and
 * writes the lock. Hard ends behave as the product does: on win32 the end of the supervisor or of a helper ends the whole group (the job)
 * and the end of the worker ends the supervisor's tree; on linux the end of the worker ends the group (the supervisor stops the web) and
 * the end of the supervisor orphans the rest, and, as a Linux ffmpeg is a process group of its own, the end of the worker leaves an ffmpeg running.
 * A plugged long card makes an ffprobe and a thumbnail's ffmpeg (short-lived: gone once asked about) and the encoding ffmpeg under the worker, with the
 * command lines the product's tools have. `faults` break one thing each.
 */
function makeWorld(platform, faults = {}) {
  const procs = new Map();
  const groups = new Map();
  const world = { platform, log: [], calls: [], starts: 0, kills: [], stops: 0, ended: [], plugs: 0, removed: 0, procs, programReads: {} };
  const commandLines = new Map();
  // /proc/<pid>/exe of each process of a start made with the folder's own Node (Linux reads the program from there).
  const exes = new Map();
  let counter = 100;
  let lockPid;
  let clock = 0;
  const add = (name, ppid, group) => {
    counter += 1;
    const proc = { pid: counter, ppid, started: String(counter), name, alive: true, group };
    procs.set(proc.pid, proc);
    groups.get(group).push(proc.pid);
    return proc;
  };
  // `ownNode`: AIM was started with the build folder's own Node, so each of the three has it as its program; `supervisorNode`, `workerNode` and `webNode` name another one for that process.
  // Windows shows quoted command lines; Linux shows the plain ones of /proc/<pid>/cmdline, the web's being its new title.
  const runOwnNode = (roles) => {
    for (const [proc, role] of roles) {
      const program = faults[`${role}Node`] ?? faults.ownNode;
      exes.set(proc.pid, program);
      if (platform === 'win32') commandLines.set(proc.pid, `"${program}" start.mjs`);
      else commandLines.set(proc.pid, role === 'web' ? 'next-server (v16.4.5)' : `${program} start.mjs`);
    }
  };
  const end = (pid) => {
    const proc = procs.get(pid);
    if (proc) proc.alive = false;
  };
  const endGroup = (group, keep = []) => {
    for (const pid of groups.get(group)) if (!keep.includes(pid)) end(pid);
  };
  // The parent-death watch: the worker sees its pipe end, stops in order and ends its tools, the web exits. `supervisorKillLeaves`: a product without the watch.
  const endAfterSupervisor = (group) => {
    if (!faults.supervisorKillLeaves) endGroup(group);
  };
  const names = platform === 'win32' ? { supervisor: 'node.exe', helper: 'aim-helper.exe', ffmpeg: 'ffmpeg.exe', ffprobe: 'ffprobe.exe', rclone: 'rclone.exe' } : { supervisor: 'node', helper: 'helper', ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', rclone: 'rclone' };
  const encodeLine = `${names.ffmpeg} -hide_banner -nostdin -y -i /tmp/fake/long/DCIM/100LONG/${LONG_CLIP_NAME} -c:v libx264 -preset slow out.mp4`;
  // The script's own process (pid 1) is in every honest listing; the fault `listLacksOwn` drops it.
  procs.set(1, { pid: 1, ppid: 0, started: '1', name: names.supervisor, alive: true, group: 0 });

  world.deps = {
    platform,
    ownPid: 1,
    ownNode: faults.ownNode,
    // What a process runs: its command line on Windows, its /proc/<pid>/exe elsewhere. `unreadableOnce`: the first answer for each process is empty; `unreadableWeb`: the web's always; `webEnds`: the web ends as it is asked.
    programOf(pid) {
      const proc = procs.get(pid);
      world.programReads[pid] = (world.programReads[pid] ?? 0) + 1;
      if (faults.webEnds && pid === world.webPid) end(pid);
      if (!proc?.alive) return Promise.resolve('');
      if ((faults.unreadableOnce && world.programReads[pid] === 1) || (faults.unreadableWeb && pid === world.webPid)) return Promise.resolve('');
      return Promise.resolve(platform === 'win32' ? (commandLines.get(pid) ?? '') : (exes.get(pid) ?? ''));
    },
    interrupted: faults.interrupted,
    log: (line) => world.log.push(line),
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    requireTools: () => {
      world.calls.push('requireTools');
      return faults.toolsMissing ? Promise.reject(new Error(missingToolsMessage(platform, ['ffmpeg']))) : Promise.resolve();
    },
    build: () => {
      world.calls.push('build');
      return Promise.resolve();
    },
    prepare: () => world.calls.push('prepare'),
    makeLongClip: () => {
      world.calls.push('makeLongClip');
      return Promise.resolve();
    },
    // The card of the long clip appears: below the worker a thumbnail's ffmpeg (not the encode, over once asked about) and the encoding ffmpeg, or, with `noEncode`, an ffprobe that keeps running instead.
    plugLongCard() {
      world.plugs += 1;
      const worker = procs.get(lockPid);
      // The rclone rcd the exporter started stays up with the worker; like the encode it is a program the worker started.
      for (const [name, line] of [
        [names.ffmpeg, `${names.ffmpeg} -ss 1 -i ${LONG_CLIP_NAME} -frames:v 1 -c:v libwebp thumb.webp`],
        [names.rclone, `${names.rclone} rcd --rc-addr 127.0.0.1:5572 --config rclone.conf`],
        faults.noEncode ? [names.ffprobe, `${names.ffprobe} -v error ${LONG_CLIP_NAME}`] : [names.ffmpeg, encodeLine],
        // `workerChild`: a program of another name that the worker started (a helper script): not one of the tools the Linux limit excuses.
        ...(faults.workerChild ? [[names.supervisor, 'node some-helper.mjs']] : []),
      ]) {
        const proc = add(name, worker.pid, worker.group);
        commandLines.set(proc.pid, line);
        proc.shortLived = line.includes('libwebp');
        if (line === encodeLine) world.encode = proc;
        if (!proc.shortLived) (world.started ??= []).push(proc.pid);
      }
      return Promise.resolve();
    },
    removeLongCard() {
      world.removed += 1;
      return Promise.resolve();
    },
    commandLine(pid) {
      const proc = procs.get(pid);
      const line = proc?.alive ? (commandLines.get(pid) ?? '') : '';
      // `rcloneEndsWhenAsked`: the rcd ends by itself while the report is being written (its pid is free from then on).
      if (faults.rcloneEndsWhenAsked && proc?.alive && proc.name === names.rclone && world.kills.length > 0) end(pid);
      // A thumbnail's ffmpeg is over once asked about; `encodeEndsAtOnce`: so is the encode, before the tree is taken again.
      if (proc?.shortLived || (faults.encodeEndsAtOnce && line === encodeLine)) end(pid);
      return Promise.resolve(line);
    },
    showAimLog: () => world.calls.push('showAimLog'),
    folderVersion: () => Promise.resolve(faults.noVersionFile ? undefined : '1.19.9'),
    // `lineAfterSmoke`: the worker writes its start line later than it takes the lock; the log holds it from the moment the smoke script has run (its API had answered).
    aimLogFile: 'C:/work/aim.log',
    readAimLog() {
      if (faults.logUnreadable) return Promise.reject(Object.assign(new Error('ENOENT: no such file or directory, open C:/work/aim.log'), { code: 'ENOENT' }));
      return Promise.resolve(faults.aimLog ?? (faults.lineAfterSmoke && !world.smoked ? HELPER_LINE : `${HELPER_LINE}aim v1.19.9 starting\nlistening\n`));
    },
    start() {
      world.starts += 1;
      const group = world.starts;
      groups.set(group, []);
      const supervisor = add(names.supervisor, 1, group);
      const worker = add(names.supervisor, supervisor.pid, group);
      // On Linux Next's server renames its own process (`process.title`): /proc/<pid>/stat says `next-server (v1` and its command line `next-server (v16.4.5)`; its executable is still Node's.
      const web = add(platform === 'linux' ? 'next-server (v1' : names.supervisor, supervisor.pid, group);
      world.webPid = web.pid;
      if (faults.ownNode) runOwnNode([[supervisor, 'supervisor'], [worker, 'worker'], [web, 'web']]);
      if (platform === 'win32' && !faults.noHelper) {
        add(names.helper, supervisor.pid, group);
        add(names.helper, worker.pid, group);
      }
      if (!faults.staleLock || lockPid === undefined) lockPid = worker.pid;
      const result = faults.endsWhileStarting ? { code: 1, signal: null } : undefined;
      const proc = { pid: supervisor.pid, group, result };
      world.last = proc;
      return proc;
    },
    healthy: () => Promise.resolve(!faults.neverHealthy),
    smoke() {
      world.smoked = true;
      return Promise.resolve(faults.smokeCode ?? 0);
    },
    stop() {
      world.stops += 1;
      if (faults.stopCode) return Promise.resolve({ code: faults.stopCode, output: 'AIM did not stop within 45 s\n' });
      const proc = world.last;
      if (proc?.result === undefined) {
        // `webSurvivesStop`: the stop leaves the web running; `ffmpegSurvivesStop`: it leaves the encode.
        const keep = [...(faults.webSurvivesStop ? [proc.pid + 2] : []), ...(faults.ffmpegSurvivesStop && world.encode ? [world.encode.pid] : [])];
        endGroup(proc.group, keep);
        proc.result = { code: platform === 'win32' ? 0 : 1, signal: null };
        if (!faults.keepLock) lockPid = undefined;
      }
      return Promise.resolve({ code: 0, output: 'AIM stopped\n' });
    },
    list: () => (faults.listThrows ? Promise.reject(new Error('powershell timed out')) : Promise.resolve([...procs.values()].filter((p) => p.alive && !(faults.listLacksOwn && p.pid === 1)))),
    readLockPid: () => Promise.resolve(lockPid),
    pidAlive: (pid) => procs.get(pid)?.alive === true,
    kill(pid) {
      world.kills.push(pid);
      const proc = procs.get(pid);
      const group = proc.group;
      const supervisorPid = groups.get(group)[0];
      end(pid);
      const sup = world.last.group === group ? world.last : undefined;
      // `ffmpegSurvivesKill`: the encode is not ended with the rest on win32 either. Off Windows it never is, unless `linuxToolsEnd` (a product that ties its tools to the worker).
      const encode = world.encode && procs.get(world.encode.pid)?.group === group ? [world.encode.pid] : [];
      // Off Windows every program the worker started survives the end of the worker; `linuxToolsEnd`: a product that ties them to it.
      const started = (world.started ?? []).filter((p) => procs.get(p)?.group === group);
      const linuxLeaves = platform !== 'win32' && !faults.linuxToolsEnd && !faults.linuxKillEndsAll;
      let spared = linuxLeaves ? started : [];
      if (faults.ffmpegSurvivesKill) spared = encode;
      // `linuxKeepsWeb`: the end of the worker leaves the web running too.
      const web = faults.linuxKeepsWeb ? [groups.get(group)[2]] : [];
      if (platform === 'win32' && !faults.hardEndLeavesWorker) endGroup(group, spared);
      else if (platform === 'win32') endGroup(group, [groups.get(group)[1], ...spared]);
      else if (pid === supervisorPid) endAfterSupervisor(group);
      else endGroup(group, [...spared, ...web]);
      if (sup && !procs.get(supervisorPid).alive) sup.result = { code: null, signal: 'SIGKILL' };
      return Promise.resolve();
    },
    // As the real endTree does: on win32 one taskkill /T ends the pid and its whole tree; elsewhere one signal reaches one pid.
    endTree(pid) {
      world.ended.push(pid);
      end(pid);
      if (platform === 'win32') for (const p of procs.values()) if (p.ppid === pid && p.alive) world.deps.endTree(p.pid);
      return Promise.resolve();
    },
    cleanupFolders() {
      world.calls.push('cleanupFolders');
      if (faults.foldersThrow) throw new Error('EBUSY: resource busy or locked');
    },
  };
  world.alive = () => [...procs.values()].filter((p) => p.alive && p.pid !== 1);
  return world;
}

const run = async (platform, faults) => {
  const world = makeWorld(platform, faults);
  const code = await runNative(world.deps);
  return { world, code, text: world.log.join('\n') };
};

/** A line the supervisor writes before the worker's own: the log is never only the worker's. */
const HELPER_LINE = 'start: the Windows helper is missing\n';

describe('runNative', () => {
  it('passes on win32: the smoke, the stop, three hard ends and a recovery, then leaves nothing', async () => {
    const { world, code, text } = await run('win32');
    assert.equal(code, 0, text);
    assert.equal(world.starts, 5);
    assert.equal(world.stops, 2);
    assert.equal(world.kills.length, 3);
    assert.deepEqual(world.calls, ['requireTools', 'build', 'prepare', 'makeLongClip', 'cleanupFolders']);
    assert.deepEqual(world.alive(), []);
    assert.match(text, /PASSED/);
  });

  it('passes on linux: a killed supervisor leaves nothing (the parent-death watch), and a killed worker\'s tools are the one finding', async () => {
    const { world, code, text } = await run('linux');
    assert.equal(code, 0, text);
    assert.equal(world.starts, 4);
    assert.match(text, /the supervisor ended hard with ffmpeg\(\d+\) encoding: nothing left after/);
    assert.doesNotMatch(text, /FINDING: the supervisor/);
    assert.deepEqual(world.alive(), []);
  });

  it('fails on linux when a killed supervisor leaves its worker and web: it must leave nothing, with each survivor named and ended', async () => {
    const { world, code, text } = await run('linux', { supervisorKillLeaves: true });
    assert.equal(code, 1);
    assert.match(text, /after the end of the supervisor \(pid \d+\) node\(\d+\).* still run\(s\) after \d+\.\d s/);
    assert.doesNotMatch(text, /FINDING: the supervisor/, 'it is a failure, not a finding');
    assert.deepEqual(world.alive(), [], 'the clean-up ends what was left');
  });

  it('fails when the smoke fails, still stops AIM, ends what is left and removes the folders', async () => {
    const { world, code, text } = await run('win32', { smokeCode: 1 });
    assert.equal(code, 1);
    assert.match(text, /the smoke test exited 1/);
    assert.equal(world.stops, 1);
    assert.deepEqual(world.alive(), []);
    assert.deepEqual(world.calls, ['requireTools', 'build', 'prepare', 'makeLongClip', 'showAimLog', 'cleanupFolders']);
  });

  it('fails when the worker of the first start does not name the version of the folder (its VERSION file), saying both, and still cleans up', async () => {
    const { world, code, text } = await run('win32', { aimLog: 'aim vdev starting\n' });
    assert.equal(code, 1);
    assert.match(text, /AIM's log of the first start: expected the worker's start line to name the version in the VERSION file of the built folder, 1\.19\.9, observed "aim vdev starting"/);
    assert.equal(world.stops, 1);
    assert.deepEqual(world.alive(), []);
    assert.equal(world.calls.at(-1), 'cleanupFolders');
  });

  it('fails, saying so, when the folder has no VERSION file to compare with', async () => {
    const { code, text } = await run('linux', { noVersionFile: true });
    assert.equal(code, 1);
    assert.match(text, /the built folder has no VERSION file with a version on its first line/);
  });

  it('judges the worker\'s start line only after the smoke script has run, because the worker writes it later than it takes the lock', async () => {
    // The fake log holds the line only from the moment the smoke script returned: judged straight after the start it would be "the log without one", a race that reads as a wrong version.
    const { code, text } = await run('linux', { lineAfterSmoke: true });
    assert.equal(code, 0, text);
    assert.match(text, /preflight:native: the worker says it is version 1\.19\.9/);
  });

  it('does not judge the start line when the smoke script failed: that is the failure it names', async () => {
    const { code, text } = await run('linux', { lineAfterSmoke: true, smokeCode: 1 });
    assert.equal(code, 1);
    assert.match(text, /the smoke test exited 1/);
    assert.doesNotMatch(text, /start line/);
  });

  it('says in a sentence which log could not be read, with the error\'s code, and not the error itself', async () => {
    const { world, code, text } = await run('linux', { logUnreadable: true });
    assert.equal(code, 1);
    assert.match(text, /preflight:native: FAILED: AIM's log C:\/work\/aim\.log could not be read \(ENOENT\), so the worker's start line could not be checked/);
    assert.doesNotMatch(text, /no such file or directory/);
    assert.equal(world.stops, 1);
    assert.deepEqual(world.alive(), []);
  });

  it('says in one line that the worker named the version of the built folder', async () => {
    const { code, text } = await run('linux', {});
    assert.equal(code, 0, text);
    assert.match(text, /preflight:native: the worker says it is version 1\.19\.9, the version of the built folder/);
  });

  it('fails when the stop command does not exit 0, and ends the tree itself', async () => {
    const { world, code, text } = await run('linux', { stopCode: 1 });
    assert.equal(code, 1);
    assert.match(text, /node start\.mjs stop exited 1/);
    assert.deepEqual(world.alive(), []);
  });

  it('fails when a process of the tree is still running after the stop command, and ends it', async () => {
    const { world, code, text } = await run('win32', { webSurvivesStop: true });
    assert.equal(code, 1);
    assert.match(text, /after the stop command node\.exe\(\d+\) still run/);
    assert.deepEqual(world.alive(), []);
  });

  it('fails when a hard end leaves the worker running on win32', async () => {
    const { world, code, text } = await run('win32', { hardEndLeavesWorker: true });
    assert.equal(code, 1);
    assert.match(text, /after the end of the supervisor \(pid \d+\) node\.exe\(\d+\) still run\(s\) after 10\.\d s/);
    assert.ok(KILL_LIMIT_MS <= 10_000);
    assert.deepEqual(world.alive(), []);
  });

  it('fails when the next start does not take over a stale lock', async () => {
    const { world, code, text } = await run('win32', { staleLock: true, keepLock: true });
    assert.equal(code, 1);
    assert.match(text, /the lock names no live worker/);
    assert.deepEqual(world.alive(), []);
  });

  it('fails when AIM is not healthy in time, and ends the whole AIM although the stop command ends nothing', async () => {
    // The stop command answers "not running" while the worker is up late: only the script itself can end what it started.
    for (const platform of ['linux', 'win32']) {
      const { world, code, text } = await run(platform, { neverHealthy: true, stopCode: 1 });
      assert.equal(code, 1, platform);
      assert.match(text, new RegExp(`not healthy within ${HEALTH_LIMIT_MS / 1000} s`), platform);
      assert.deepEqual(world.alive(), [], platform);
      assert.equal(world.calls.at(-1), 'cleanupFolders', platform);
      assert.match(text, /preflight:native FAILED/, platform);
    }
  });

  it('ends the supervisor it started even when the process listing fails, and reports the original failure', async () => {
    const { world, code, text } = await run('win32', { neverHealthy: true, stopCode: 1, listThrows: true });
    assert.equal(code, 1);
    assert.match(text, new RegExp(`not healthy within ${HEALTH_LIMIT_MS / 1000} s|powershell timed out`));
    assert.deepEqual(world.alive(), []);
    assert.equal(world.calls.at(-1), 'cleanupFolders');
  });

  it('ends what it started when a start ends hard before it was healthy, whatever the stop command said', async () => {
    const { world, code } = await run('linux', { endsWhileStarting: true, stopCode: 1 });
    assert.equal(code, 1);
    assert.deepEqual(world.alive(), []);
  });

  it('does not let a failing folder removal mask the original failure or skip the process clean-up', async () => {
    const { world, code, text } = await run('win32', { smokeCode: 1, foldersThrow: true });
    assert.equal(code, 1);
    assert.match(text, /the smoke test exited 1/);
    assert.match(text, /could not remove the temp folders: EBUSY/);
    assert.deepEqual(world.alive(), []);
    assert.doesNotMatch(text, /PASSED/);
  });

  it('fails a run that passed when the folders cannot be removed, since it left something behind', async () => {
    const { code, text } = await run('linux', { foldersThrow: true });
    assert.equal(code, 1);
    assert.match(text, /could not remove the temp folders/);
  });

  it('does not trust a process listing that lacks this script', async () => {
    const { world, code, text } = await run('win32', { listLacksOwn: true });
    assert.equal(code, 1);
    assert.match(text, /listing does not include this script/);
    assert.deepEqual(world.alive(), []);
  });

  it('on linux says exactly what a killed worker left, and the summary line cannot be read as "nothing left"', async () => {
    const { code, text } = await run('linux');
    assert.equal(code, 0, text);
    assert.match(text, /FINDING: the worker ended hard on linux: 2 process\(es\) survived .* a known limit of a native Linux run/);
    assert.match(text, /preflight:native PASSED in [\d.]+ min, with a known limit on linux: 2 process\(es\) survived a killed worker$/);
  });

  it('on linux prints no finding, and a plain summary, when a killed worker left nothing either', async () => {
    const { code, text } = await run('linux', { linuxKillEndsAll: true, linuxToolsEnd: true });
    assert.equal(code, 0, text);
    assert.doesNotMatch(text, /FINDING|known limit/);
    assert.match(text, /the supervisor ended hard with ffmpeg\(\d+\) encoding: nothing left after/);
    assert.match(text, /preflight:native PASSED in [\d.]+ min$/);
  });

  it('fails when AIM ends while starting', async () => {
    const { code, text } = await run('linux', { endsWhileStarting: true });
    assert.equal(code, 1);
    assert.match(text, /ended while starting/);
  });

  it('fails when the supervisor has no helper to end on win32', async () => {
    const { world, code, text } = await run('win32', { noHelper: true });
    assert.equal(code, 1);
    assert.match(text, /no helper process to end/);
    assert.deepEqual(world.alive(), []);
  });

  it('ends the run at its next wait when it is interrupted, and cleans up', async () => {
    const { world, code, text } = await run('win32', { interrupted: () => true });
    assert.equal(code, 1);
    assert.match(text, /interrupted/);
    assert.deepEqual(world.alive(), []);
    assert.equal(world.calls.at(-1), 'cleanupFolders');
  });

  it('plugs the long card at every hard end and for the last stop, ends AIM only while an encoding ffmpeg is running, and removes the card before the next start', async () => {
    for (const [platform, ends] of [['win32', 3], ['linux', 2]]) {
      const { world, code, text } = await run(platform);
      assert.equal(code, 0, `${platform}: ${text}`);
      assert.equal(world.plugs, ends + 1, `${platform}: one card per hard end and one for the stop`);
      assert.equal(world.removed, ends, platform);
      assert.equal(world.kills.length, ends, platform);
      assert.equal(text.match(/is encoding the long clip; ending the/g)?.length, ends, platform);
      assert.equal(text.match(/is encoding the long clip; stopping AIM/g)?.length, 1, platform);
    }
  });

  it('on win32 the ffmpeg that was encoding is gone with the rest after every hard end and after the stop', async () => {
    const { world, code, text } = await run('win32');
    assert.equal(code, 0, text);
    assert.deepEqual(world.alive(), []);
    assert.equal(text.match(/ended hard with ffmpeg\(\d+\) encoding: nothing left after/g)?.length, 3);
    assert.doesNotMatch(text, /FINDING|known limit/);
    const encodes = [...world.procs.values()].filter((p) => p.name === 'ffmpeg.exe' && p.pid === world.encode?.pid);
    assert.equal(encodes.length, 1);
    assert.equal(world.ended.length, 0, 'nothing had to be ended by the clean-up: every end took the ffmpeg with it');
  });

  it('fails when the ffmpeg that was encoding survives a hard end on win32, with its pid and command line, and still ends it', async () => {
    const { world, code, text } = await run('win32', { ffmpegSurvivesKill: true });
    assert.equal(code, 1);
    assert.match(text, /after the end of the supervisor \(pid \d+\) ffmpeg\.exe\(\d+\) still run\(s\) after 10\.\d s; ffmpeg\.exe pid \d+ command line: .*LONG0001\.MP4.*libx264/);
    assert.deepEqual(world.alive(), [], 'the clean-up ends the survivor');
    assert.equal(world.calls.at(-1), 'cleanupFolders');
  });

  it('on linux the ffmpeg and the rclone rcd that outlive a killed worker are a finding with pids and command lines, not a failure, and the script ends them', async () => {
    const { world, code, text } = await run('linux');
    assert.equal(code, 0, text);
    assert.match(text, /FINDING: the worker ended hard on linux: 2 process\(es\) survived a killed worker \(.*\) after 10\.\d s; .*; a known limit/);
    assert.match(text, /; ffmpeg pid \d+ command line: .*LONG0001\.MP4.*libx264/, 'the encode, with its command line');
    assert.match(text, /; rclone pid \d+ command line: rclone rcd/, 'the rclone rcd, with its command line');
    assert.match(text, /the worker ended hard with ffmpeg\(\d+\) encoding: nothing but what the worker started left after/);
    assert.match(text, /with a known limit on linux: 2 process\(es\) survived a killed worker$/);
    assert.deepEqual(world.alive(), []);
  });

  it('on linux a product whose tools end with the worker leaves no finding at all', async () => {
    const { code, text } = await run('linux', { linuxToolsEnd: true, linuxKillEndsAll: true });
    assert.equal(code, 0, text);
    assert.doesNotMatch(text, /FINDING|known limit/);
    assert.match(text, /the worker ended hard with ffmpeg\(\d+\) encoding: nothing left after/);
  });

  it('on linux only the ffmpeg and the rclone rcd are excused when they outlive a killed worker: any other process below it fails the run', async () => {
    const { world, code, text } = await run('linux', { workerChild: true });
    assert.equal(code, 1);
    assert.match(text, /after the end of the worker \(pid \d+\) node\(\d+\) still run\(s\) after 10\.\d s/);
    assert.deepEqual(world.alive(), []);
  });

  it('on linux the report ends a survivor only if it is still the process that was listed: one that ended while the report was written is left alone', async () => {
    const { world, code, text } = await run('linux', { rcloneEndsWhenAsked: true });
    assert.equal(code, 0, text);
    const rcd = [...world.procs.values()].filter((p) => p.name === 'rclone');
    assert.ok(rcd.length > 0);
    for (const p of rcd.filter((q) => !q.alive)) assert.ok(!world.ended.includes(p.pid), `pid ${p.pid} had ended by itself and must not be ended again`);
    assert.deepEqual(world.alive(), []);
  });

  it('on linux anything the worker did not start (the web) that outlives a killed worker still fails the run', async () => {
    const { world, code, text } = await run('linux', { linuxKeepsWeb: true });
    assert.equal(code, 1);
    assert.match(text, /after the end of the worker \(pid \d+\) next-server \(v1\(\d+\) still run\(s\) after 10\.\d s/);
    assert.deepEqual(world.alive(), []);
  });

  it('fails when the stop command leaves the encoding ffmpeg running, on both platforms, and ends it', async () => {
    for (const platform of ['win32', 'linux']) {
      const { world, code, text } = await run(platform, { ffmpegSurvivesStop: true });
      assert.equal(code, 1, platform);
      assert.match(text, /after the stop command ffmpeg(?:\.exe)?\(\d+\) still run/, platform);
      assert.deepEqual(world.alive(), [], platform);
    }
  });

  it('does not count a thumbnail ffmpeg or an ffprobe as the encode: with no encode it fails after the wait, and ends nothing early', async () => {
    const { world, code, text } = await run('win32', { noEncode: true });
    assert.equal(code, 1);
    assert.match(text, new RegExp(`no ffmpeg was encoding the long clip within ${ENCODE_LIMIT_MS / 1000} s`));
    assert.equal(world.kills.length, 0, 'AIM is not ended without an encode running');
    assert.deepEqual(world.alive(), []);
  });

  it('fails when the encode was over before the kill: the proof that it ran at the kill is missing', async () => {
    const { world, code, text } = await run('linux', { encodeEndsAtOnce: true });
    assert.equal(code, 1);
    assert.match(text, /had ended before the kill: the clip is too short/);
    assert.equal(world.kills.length, 0);
    assert.deepEqual(world.alive(), []);
  });

  it('fails at once, before the build, with the plain message when a program the smoke needs is missing', async () => {
    for (const platform of ['win32', 'linux']) {
      const { world, code, text } = await run(platform, { toolsMissing: true });
      assert.equal(code, 1, platform);
      assert.ok(text.includes(`preflight:native: FAILED: ${missingToolsMessage(platform, ['ffmpeg'])}`), platform);
      assert.deepEqual(world.calls, ['requireTools', 'showAimLog', 'cleanupFolders'], `${platform}: no build, no start`);
      assert.equal(world.starts, 0, platform);
    }
  });
});

describe("the Node the smoke starts AIM with: the build folder's own when it is fetched, the machine's when it is not, said in one line", () => {
  const out = path.join('C:', 'work', 'dist', 'aim');
  const pinned = { ok: true, key: 'win32-x64', node: { version: '24.22.3' }, folder: 'C:\\vendor\\tools\\win32-x64\\node' };
  const missing = { ok: false, key: 'win32-x64', node: { version: '24.22.3' }, reason: 'Node 24.22.3 is not fetched (there is no C:\\vendor\\tools\\win32-x64\\node)', command: 'corepack pnpm tools:fetch --only=node' };

  it("chooses the folder's own Node, as the app starts it, when the fetched Node is there: the build gets --with-node and start.mjs runs under <out>/node/node.exe", () => {
    const choice = chooseNode({ found: pinned, out, machineNode: 'C:\\Program Files\\nodejs\\node.exe' });
    assert.equal(choice.withNode, true);
    assert.equal(choice.node, path.join(out, 'node', 'node.exe'));
    assert.equal(choice.version, '24.22.3');
    assert.ok(!choice.line.includes('\n'), 'one line');
    assert.match(choice.line, /^preflight:native: Node: the build folder's own 24\.22\.3 \(.*node\.exe\); AIM starts as the app starts it: node\/node\.exe start\.mjs$/);
    const linux = chooseNode({ found: { ...pinned, key: 'linux-x64' }, out, machineNode: '/usr/bin/node' });
    assert.equal(linux.node, path.join(out, 'node', 'bin', 'node'), "Linux's program is bin/node");
    assert.match(linux.line, /AIM starts as the app starts it: node\/bin\/node start\.mjs$/, "the line names Linux's own program");
  });

  it("chooses this machine's Node when it is not there, builds without --with-node, and says so in one plain line with the reason and the command that fetches it", () => {
    const choice = chooseNode({ found: missing, out, machineNode: 'C:\\Program Files\\nodejs\\node.exe' });
    assert.equal(choice.withNode, false);
    assert.equal(choice.node, 'C:\\Program Files\\nodejs\\node.exe');
    assert.equal(choice.version, undefined);
    assert.ok(!choice.line.includes('\n'), 'one line');
    assert.match(choice.line, /^preflight:native: Node: no fetched Node: Node 24\.22\.3 is not fetched \(there is no [^)]*\); AIM starts with this machine's Node \(C:\\Program Files\\nodejs\\node\.exe\), not the build folder's own; fetch it with: corepack pnpm tools:fetch --only=node$/);
    const noPin = chooseNode({ found: { ok: false, key: 'linux-x64', reason: 'the manifest pins no Node for linux-x64' }, out, machineNode: '/usr/bin/node' });
    assert.equal(noPin.withNode, false);
    assert.doesNotMatch(noPin.line, /fetch it with/, 'no command is offered for what cannot be fetched');
  });

  it('prints that line before it builds, and prints none when it is given none', async () => {
    const world = makeWorld('win32');
    world.deps.nodeLine = 'preflight:native: Node: a fake line';
    world.deps.build = () => {
      world.calls.push('build');
      world.log.push('(build)');
      return Promise.resolve();
    };
    assert.equal(await runNative(world.deps), 0, world.log.join('\n'));
    assert.ok(world.log.indexOf('preflight:native: Node: a fake line') >= 0 && world.log.indexOf('preflight:native: Node: a fake line') < world.log.indexOf('(build)'), world.log.join('\n'));
    const plain = await run('win32');
    assert.doesNotMatch(plain.text, /preflight:native: Node:/);
  });
});

describe("proveOwnNode: the build folder's own Node loads better-sqlite3", () => {
  const ROOT = path.join(import.meta.dirname, '..');
  const exec = promisify(execFile);
  const answer = (over = {}) => JSON.stringify({ node: 'v24.22.3', abi: '137', one: 1, ...over });

  it("starts the folder's Node on a script that opens an in-memory database through better-sqlite3 resolved from the worker, and reports the version and ABI", async () => {
    const calls = [];
    const said = await proveOwnNode({ run: async (file, args) => (calls.push([file, args]), answer()), node: 'C:\\aim\\node\\node.exe', workerMain: 'C:\\aim\\worker\\dist\\main.mjs', version: '24.22.3' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'C:\\aim\\node\\node.exe');
    assert.deepEqual([calls[0][1][0], calls[0][1][2]], ['-e', 'C:\\aim\\worker\\dist\\main.mjs']);
    assert.match(calls[0][1][1], /better-sqlite3/);
    assert.match(calls[0][1][1], /:memory:/);
    assert.match(said, /Node v24\.22\.3 \(ABI 137\) opened an in-memory SQLite database through better-sqlite3/);
  });

  it('fails with the Node\'s own words when better-sqlite3 does not load, and when the Node is not the one the manifest pins or the database answers wrongly', async () => {
    const dead = Object.assign(new Error('Command failed'), { stderr: 'Error: The module was compiled against NODE_MODULE_VERSION 137. This version of Node.js requires 127.\n    at x' });
    await assert.rejects(proveOwnNode({ run: async () => { throw dead; }, node: 'n.exe', workerMain: 'm.mjs', version: '24.22.3' }), /the build folder's own Node n\.exe could not load better-sqlite3 from m\.mjs: Error: The module was compiled against NODE_MODULE_VERSION 137/);
    await assert.rejects(proveOwnNode({ run: async () => answer({ node: 'v24.20.0' }), node: 'n.exe', workerMain: 'm.mjs', version: '24.22.3' }), /is Node v24\.20\.0, not the 24\.22\.3 the manifest pins/);
    await assert.rejects(proveOwnNode({ run: async () => answer({ one: 2 }), node: 'n.exe', workerMain: 'm.mjs', version: '24.22.3' }), /answered 2 to SELECT 1/);
    await assert.rejects(proveOwnNode({ run: async () => 'not json', node: 'n.exe', workerMain: 'm.mjs', version: '24.22.3' }), /printed something that is not its answer/);
  });

  it('really loads the repository\u2019s better-sqlite3 with a Node program of its own (a copy of this machine\u2019s), as the folder\u2019s Node does', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-own-node-'));
    try {
      const own = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
      copyFileSync(process.execPath, own);
      const said = await proveOwnNode({
        run: (file, args) => exec(file, args, { encoding: 'utf8', timeout: 50_000 }).then((r) => r.stdout),
        node: own,
        workerMain: path.join(ROOT, 'apps', 'worker', 'dist', 'main.mjs'),
        version: process.versions.node,
      });
      assert.match(said, new RegExp(`Node v${process.versions.node.replaceAll('.', '\\.')} \\(ABI ${process.versions.modules}\\) opened an in-memory SQLite database`));
    } finally {
      await removeWaiting(dir);
    }
  });
});


describe("the smoke checks that AIM runs on the build folder's own Node", () => {
  const OWN = { win32: 'C:\\aim\\dist\\node\\node.exe', linux: '/aim/dist/node/bin/node' };
  const MACHINE = { win32: 'C:\\Program Files\\nodejs\\node.exe', linux: '/usr/bin/node' };

  it('runsProgram: the first word of the command line is the program, quoted or not, either slash and any case on Windows, a space in the path kept whole', () => {
    assert.equal(runsProgram('"C:\\aim\\dist\\node\\node.exe" C:\\aim\\dist\\start.mjs', OWN.win32, 'win32'), true);
    assert.equal(runsProgram('C:\\aim\\dist\\node\\node.exe C:\\aim\\dist\\start.mjs', OWN.win32, 'win32'), true);
    assert.equal(runsProgram('"c:/AIM/dist/node/NODE.EXE"', OWN.win32, 'win32'), true);
    assert.equal(runsProgram('"C:\\My Files\\aim\\node\\node.exe" start.mjs', 'C:\\My Files\\aim\\node\\node.exe', 'win32'), true);
    assert.equal(runsProgram('"C:\\Users\\Jos\u00e9 M\u00fcller\\node\\node.exe" start.mjs', 'C:\\Users\\Jos\u00e9 M\u00fcller\\node\\node.exe', 'win32'), true);
    assert.equal(runsProgram('"C:\\Users\\Jos\uFFFD M\uFFFDller\\node\\node.exe" start.mjs', 'C:\\Users\\Jos\u00e9 M\u00fcller\\node\\node.exe', 'win32'), false, 'a garbled name is no match');
    assert.equal(runsProgram('/aim/dist/node/bin/node /aim/dist/start.mjs', OWN.linux, 'linux'), true);
    for (const [line, program, platform] of [
      ['"C:\\Program Files\\nodejs\\node.exe" start.mjs', OWN.win32, 'win32'],
      ['C:\\aim\\dist\\node\\node.exe.old start.mjs', OWN.win32, 'win32'],
      ['', OWN.win32, 'win32'],
      ['/AIM/dist/node/bin/node start.mjs', OWN.linux, 'linux'],
      ['/usr/bin/node /aim/dist/start.mjs', OWN.linux, 'linux'],
    ]) {
      assert.equal(runsProgram(line, program, platform), false, line);
    }
  });

  const proc = (pid, name, ppid = 1) => ({ pid, ppid, started: String(pid), name });
  /** The tree of a real start: Windows has the job's helpers and a console host, Linux renames the web's process (Next sets its title: `next-server (v16.4.5)`; /proc/<pid>/stat says `next-server (v1`). */
  const TREES = {
    win32: [proc(10, 'node.exe'), proc(11, 'node.exe', 10), proc(12, 'node.exe', 10), proc(13, 'aim-helper.exe', 10), proc(14, 'conhost.exe', 13)],
    linux: [proc(10, 'node'), proc(11, 'node', 10), proc(12, 'next-server (v1', 10)],
  };
  const seenOf = (platform, over = {}) => {
    const own = platform === 'win32' ? [10, 11, 12].map((pid) => [pid, `"${OWN.win32}" start.mjs`]) : [10, 11, 12].map((pid) => [pid, OWN.linux]);
    return new Map([...own, ...Object.entries(over).map(([pid, text]) => [Number(pid), text])]);
  };
  const problems = (platform, over = {}, tree = TREES[platform]) => nodeRunProblems({ tree, supervisorPid: 10, lockPid: 11, seen: seenOf(platform, over), node: OWN[platform], platform });

  it('appRoles: the supervisor, the worker and the web, found by their place in the tree and not by a name: the web is the supervisor\'s other child, the job\'s helpers are not', () => {
    for (const platform of ['win32', 'linux']) {
      assert.deepEqual(appRoles({ tree: TREES[platform], supervisorPid: 10, lockPid: 11 }), [{ role: 'the supervisor', pid: 10 }, { role: 'the worker', pid: 11 }, { role: 'the web', pid: 12 }], platform);
    }
    assert.deepEqual(appRoles({ tree: TREES.linux.slice(0, 2), supervisorPid: 10, lockPid: 11 }).map((r) => r.role), ['the supervisor', 'the worker']);
  });

  it('nodeRunProblems: nothing is wrong when the three run the folder\'s Node, on both platforms (the helper, conhost and the web\'s renamed process included)', () => {
    assert.deepEqual(problems('win32'), []);
    assert.deepEqual(problems('linux'), []);
  });

  it('nodeRunProblems: names the supervisor, the worker or the web that runs another Node, with what it runs, on both platforms; an unreadable one is said so, and one that ended is told from it', () => {
    for (const platform of ['win32', 'linux']) {
      const other = platform === 'win32' ? `"${MACHINE.win32}" start.mjs` : MACHINE.linux;
      const what = platform === 'win32' ? 'command line' : 'executable';
      assert.equal(problems(platform, { 10: other }).length, 1);
      assert.ok(problems(platform, { 10: other })[0].startsWith(`the supervisor (pid 10) does not run the build folder's own Node ${OWN[platform]}: its ${what} is `), platform);
      assert.match(problems(platform, { 11: other })[0], /^the worker \(pid 11\) does not run/);
      assert.match(problems(platform, { 12: other })[0], /^the web \(pid 12\) does not run/);
      assert.match(problems(platform, { 12: '' })[0], /^the web \(pid 12\) does not run .*: its (command line|executable) is \(unreadable\)$/);
      assert.match(problems(platform, { 12: undefined })[0], /^the web \(pid 12\) does not run .*: its (command line|executable) is \(unreadable\)$/, 'a process nothing was read for');
      assert.match(problems(platform, { 12: null })[0], /^the web \(pid 12\) ended before what it runs could be read$/);
      assert.equal(problems(platform, { 10: other, 12: other }).length, 2, 'each one that is wrong is named');
    }
  });

  it('nodeRunProblems: on Linux a command line or a process name proves nothing, only the executable does (the web is "next-server (v16.4.5)" and still runs the folder\'s Node)', () => {
    assert.deepEqual(problems('linux', { 12: OWN.linux }), []);
    assert.match(problems('linux', { 12: 'next-server (v16.4.5)' })[0], /^the web \(pid 12\) does not run .* its executable is next-server/);
  });

  it('nodeRunProblems: a tree without the supervisor or the worker, or with no child for the web, fails', () => {
    for (const platform of ['win32', 'linux']) {
      assert.match(problems(platform, {}, TREES[platform].filter((p) => p.pid !== 10)).join('\n'), /the supervisor \(pid 10\) is not in/);
      assert.match(problems(platform, {}, TREES[platform].filter((p) => p.pid !== 11)).join('\n'), /the worker \(pid 11\) is not in/);
      assert.match(problems(platform, {}, TREES[platform].filter((p) => p.pid !== 12)).join('\n'), /no web in/);
    }
  });

  it('a run started with the folder\'s own Node passes when the supervisor, the worker and the web of each start run it, on both platforms, and says so', async () => {
    for (const platform of ['win32', 'linux']) {
      const world = makeWorld(platform, { ownNode: OWN[platform] });
      const code = await runNative(world.deps);
      const text = world.log.join('\n');
      assert.equal(code, 0, `${platform}: ${text}`);
      assert.match(text, /preflight:native: Node: the supervisor, the worker and the web \(\d+, \d+, \d+\) all run /, platform);
      assert.equal(text.split('all run').length - 1, world.starts, `${platform}: checked at every start`);
    }
  });

  it('a run fails at the first start, naming the role, the pid and what it runs, when the supervisor, the worker or the web runs another Node, on both platforms, and still cleans up', async () => {
    for (const platform of ['win32', 'linux']) {
      for (const [fault, role] of [['webNode', 'the web'], ['workerNode', 'the worker'], ['supervisorNode', 'the supervisor']]) {
        const world = makeWorld(platform, { ownNode: OWN[platform], [fault]: MACHINE[platform] });
        const code = await runNative(world.deps);
        const text = world.log.join('\n');
        assert.equal(code, 1, `${platform} ${fault}`);
        assert.ok(text.includes(`preflight:native: FAILED: AIM was started with the build folder's own Node ${OWN[platform]} but ${role} (pid `), `${platform} ${fault}: ${text}`);
        assert.ok(text.includes(MACHINE[platform]), `${platform} ${fault}: it names what runs`);
        assert.equal(world.starts, 1, 'no later start');
        assert.deepEqual(world.alive(), [], 'everything it started is ended');
        assert.ok(world.calls.includes('cleanupFolders'));
      }
    }
  });

  it('reads an unreadable answer once more before it counts: a run passes when each first read is empty, fails when the web stays unreadable, and says so when the web ended meanwhile', async () => {
    for (const platform of ['win32', 'linux']) {
      const retried = makeWorld(platform, { ownNode: OWN[platform], unreadableOnce: true });
      assert.equal(await runNative(retried.deps), 0, `${platform}: ${retried.log.join('\n')}`);
      assert.ok(Object.values(retried.programReads).every((n) => n >= 2), 'every process was asked twice');

      const stuck = makeWorld(platform, { ownNode: OWN[platform], unreadableWeb: true });
      assert.equal(await runNative(stuck.deps), 1);
      assert.match(stuck.log.join('\n'), /the web \(pid \d+\) does not run .*is \(unreadable\)/, platform);

      const gone = makeWorld(platform, { ownNode: OWN[platform], webEnds: true });
      assert.equal(await runNative(gone.deps), 1);
      assert.match(gone.log.join('\n'), /the web \(pid \d+\) ended before what it runs could be read/, platform);
    }
  });

  it("says nothing of it when AIM is started with this machine's Node (the run is what it was)", async () => {
    const world = makeWorld('win32');
    assert.equal(await runNative(world.deps), 0, world.log.join('\n'));
    assert.doesNotMatch(world.log.join('\n'), /all run/);
  });
});

describe('what a real process runs, read from a folder with a space and a non-ASCII letter (the app smoke runs AIM from one on purpose)', () => {
  const exec = promisify(execFile);
  const ioOf = { run: async (file, args) => (await exec(file, args, { encoding: 'utf8', timeout: 30_000 })).stdout, readFile: (file) => readFile(file, 'utf8'), readlink: (file) => readlink(file) };

  it('programOf reads a real child started from "Jos\u00e9 M\u00fcller" as that Node: its command line on Windows (PowerShell writes its output in the OEM code page unless told, so a letter came back as U+FFFD), its /proc/<pid>/exe elsewhere', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-own-node-'));
    const own = path.join(dir, 'Jos\u00e9 M\u00fcller', 'node', process.platform === 'win32' ? 'node.exe' : 'node');
    mkdirSync(path.dirname(own), { recursive: true });
    copyFileSync(process.execPath, own);
    const child = spawn(own, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    const ended = new Promise((resolve) => child.once('exit', resolve));
    try {
      const seen = await programOf(process.platform, process.env, ioOf, child.pid);
      assert.ok(seen.includes('Jos\u00e9 M\u00fcller'), `what the process runs came back garbled: ${seen}`);
      const expected = process.platform === 'win32' ? own : realpathSync.native(own);
      const problems = nodeRunProblems({
        tree: [{ pid: child.pid, ppid: 1, started: '1', name: 'node' }],
        supervisorPid: child.pid,
        lockPid: child.pid,
        seen: new Map([[child.pid, seen]]),
        node: expected,
        platform: process.platform,
      });
      assert.deepEqual(problems.filter((p) => p.includes('does not run')), [], seen);
    } finally {
      child.kill();
      await ended;
      await removeWaiting(dir);
    }
  });

  it('programOf reads a process that has no /proc entry or no PowerShell answer as empty, never as a throw', async () => {
    assert.equal(await programOf('linux', {}, { readlink: () => Promise.reject(new Error('ENOENT')) }, 4321), '');
    assert.equal(await programOf('linux', {}, { readlink: () => Promise.resolve('/aim/node/bin/node (deleted)') }, 4321), '/aim/node/bin/node');
    assert.equal(await programOf('linux', {}, { readlink: () => Promise.resolve('/x') }, -1), '');
    assert.equal(await programOf('win32', { SystemRoot: 'C:\\Windows' }, { run: () => Promise.reject(new Error('timed out')) }, 4321), '');
  });
});

describe('the native smoke reads the build folder\'s native modules before it starts a web', () => {
  const source = readFileSync(path.join(import.meta.dirname, 'preflight-native.mjs'), 'utf8');

  it('main calls proveNativeModules after the build of the folder and before the folder\'s own Node is run, with the folder\'s own Node as the condition', () => {
    const built = source.indexOf('await buildApp({ root: ROOT, out: appDir, platform, withNode: choice.withNode });');
    const proved = source.indexOf('await proveNativeModules({ platform, arch: process.arch, withNode: choice.withNode, appDir, root: ROOT,');
    const ownNode = source.indexOf('await proveOwnNode({');
    assert.ok(built > 0, 'the build of the folder is where it was');
    assert.ok(proved > built, 'proveNativeModules is called after the build');
    assert.ok(ownNode > proved, 'and before the folder\'s own Node is run');
  });
});

describe('the native smoke runs without the desktop app\'s sources (it is the folder\'s own test)', () => {
  const SCRIPTS = path.join(import.meta.dirname);
  /** The files `file` imports by a relative path, with the specifiers as written: `[{ specifier, resolved }]`. */
  const relativeImports = (file) =>
    [...readFileSync(file, 'utf8').matchAll(/\bfrom '(\.[^']*)'/g)].map((m) => ({ specifier: m[1], resolved: path.resolve(path.dirname(file), m[1]) }));

  it('imports nothing, directly or through the scripts it imports, from apps/desktop', () => {
    const seen = new Set();
    const queue = [path.join(SCRIPTS, 'preflight-native.mjs')];
    while (queue.length > 0) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      for (const { specifier, resolved } of relativeImports(file)) {
        assert.equal(resolved.split(path.sep).join('/').includes('/apps/desktop/'), false, `${path.basename(file)} imports ${specifier}: the desktop app's sources`);
        if (resolved.endsWith('.mjs')) queue.push(resolved);
      }
    }
    assert.ok(seen.size >= 5, `the walk reached ${seen.size} files of scripts/: it read the import lines`);
    assert.ok(seen.has(path.join(SCRIPTS, 'start.mjs')), 'the walk saw start.mjs, a file preflight-native.mjs imports');
  });
});

// Node's rmSync ignores its retry options on Windows (it fails with EPERM after no time at all), so the unplugged card and the temp folders of the run goes through the waiting removal (scripts/remove-waiting.mjs), which is tried.
describe('preflight-native.mjs: its removals wait for a lock', () => {
  it('imports removeWaiting and gives no rmSync retry options', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'preflight-native.mjs'), 'utf8');
    assert.match(source, /import \{ removeWaiting \} from '\.\/remove-waiting\.mjs';/);
    assert.ok(!/maxRetries|retryDelay/.test(source), 'no removal of the script is given retry options');
  });
});
