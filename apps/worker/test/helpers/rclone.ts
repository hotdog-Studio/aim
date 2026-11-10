import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Rcd } from '../../src/rclone/rcd.ts';
import { run } from '../../src/sys.ts';
import { startOnFreePort, startOrStop } from './net.ts';

const START_TIMEOUT_MS = 15_000;

/**
 * `rclone serve sftp` of `root` on a free loopback port, as user u, password p. `extraArgs` go before the root
 * (a suite that changes the tree while serving it passes `--dir-cache-time`, whose 5 min default hides new files).
 */
export async function serveSftp(root: string, config: string, extraArgs: string[] = []): Promise<{ port: number; stop(): Promise<void> }> {
  const child = spawn(
    'rclone',
    ['serve', 'sftp', '--addr', '127.0.0.1:0', '--user', 'u', '--pass', 'p', '--config', config, ...extraArgs, root],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  child.stderr.setEncoding('utf8');
  let seen = '';
  const port = await new Promise<number>((resolve, reject) => {
    // A server that never says it listens is killed, so no child outlives the suite.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`rclone serve sftp did not start: ${seen}`));
    }, START_TIMEOUT_MS);
    child.stderr.on('data', (chunk: string) => {
      seen += chunk;
      const m = /listening on \S*:(\d+)/i.exec(seen);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`rclone serve sftp exited with ${code}: ${seen}`));
    });
  });
  return {
    port,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    },
  };
}

/** What `startRcloneFixture` set up; `stop()` ends the rcd and the sftp server. */
export interface RcloneFixture {
  /** The rclone.conf: `[local]`, `[sftp]` (user u, password p) and `[sftp-bad]` (wrong password) on the served port. */
  conf: string;
  rcd: Rcd;
  sftp: Awaited<ReturnType<typeof serveSftp>>;
  stop(): Promise<void>;
}

/** An rclone.conf with a `local` remote and an sftp remote (right and wrong password) on `port`, written to `file`. */
export async function writeRcloneConf(file: string, port: number): Promise<void> {
  const [good, bad] = await Promise.all(['p', 'wrong'].map((pass) => run('rclone', ['obscure', pass])));
  const sftpSection = (name: string, obscured: string): string =>
    `[${name}]\ntype = sftp\nhost = 127.0.0.1\nport = ${port}\nuser = u\npass = ${obscured.trim()}\n`;
  await writeFile(file, ['[local]\ntype = local\n', sftpSection('sftp', good!.stdout), sftpSection('sftp-bad', bad!.stdout)].join('\n'));
}

/**
 * An `Rcd` on `configPath` already started on a free port, and that port's address, which a test that probes the port itself
 * needs. Started here, not on first use: a port taken between `freePort()` and rclone's bind fails the start, and a start
 * made here is tried again on a new port (R650). A suite whose rcd starts lazily passes `freeAddr` as the `addr` instead (R735).
 */
export async function startRcd(configPath: string, extraFlags?: string[]): Promise<{ rcd: Rcd; addr: string }> {
  return startOnFreePort(async (addr) => ({
    rcd: await startOrStop(new Rcd({ configPath, addr, extraFlags }), (candidate) => candidate.ensure()),
    addr,
  }));
}

/**
 * A real rclone for a suite: `rclone serve sftp` of `served`, the rclone.conf for it in `dir` and an
 * `Rcd` already started on a free port (once more on a new one when the first was taken, R650). Only where rclone is on PATH (the suites gate on `commandExists`).
 */
export async function startRcloneFixture(dir: string, served: string, serveArgs: string[] = []): Promise<RcloneFixture> {
  const sftp = await serveSftp(served, path.join(dir, 'serve.conf'), serveArgs);
  const conf = path.join(dir, 'rclone.conf');
  let rcd: Rcd;
  try {
    await writeRcloneConf(conf, sftp.port);
    ({ rcd } = await startRcd(conf));
  } catch (err) {
    await sftp.stop();
    throw err;
  }
  return {
    conf,
    rcd,
    sftp,
    stop: async () => {
      await rcd.stop();
      await sftp.stop();
    },
  };
}
