// The steps of the app smoke that differ by system. scripts/preflight-app.mjs runs one list of steps and asks `stepsOf(platform)` for the rest: which process is the shell and which the supervisor, what the
// run kills, what a server is, what is read of a process to know what it runs, what the first start and the end of the run add, and the words of the messages.
//
// Windows: the smoke starts the app's program itself, so that process is the shell, and its processes are told by name. Linux: the smoke starts the AppImage, whose runtime extracts the app and starts the shell
// from the extracted folder, so the runtime is the process the smoke started, the shell is its child that runs the program `aim`, and every process is told by the real path of its program, which no process can
// rename (a Node renames its own threads, and its title). The Linux functions are pure over the records `list()` gives (`pid`, `ppid`, `name`, `exe`).
import { FAKE_PROGRAMS, appDirOfExe, appPlaces, shellOf, unpackedLaunchProblems } from './app-linux.mjs';
import { PROGRAM_NAME, appImageProblems, buildProblems, cardsProblems, extractedFolderProblems, fuseProblems, leftAfterKillProblems, manifestProblems, markerProblems, sandboxProblems, sandboxRunProblems, sandboxSummary, trayProblems } from './app-checks.mjs';
import { whyNot } from './app-inspect.mjs';
import { describeAll } from './preflight-native.mjs';

const json = (value) => JSON.stringify(value);

const isWindowsNode = (p) => /^node(\.exe)?$/i.test(p.name);
/** Whether `p` runs the app's own Node, `node` (the real path of that file; none while the run does not know it): the server's own Node processes on Linux. */
const isLinuxServerNode = (p, node) => node !== undefined && p.exe === node;

/** Windows: the launch made while AIM stops is the run's program, as every launch is; nothing is read before it, and nothing is added to the words. */
const WINDOWS_WHILE_STOPPING = {
  read: () => Promise.resolve(undefined),
  launch: ({ d, run, limitMs }) => d.launch(run, [], limitMs),
  named: () => '',
};

/** The steps on Windows: what the smoke always did. */
const WINDOWS_STEPS = {
  words: { shell: PROGRAM_NAME.win32, proc: PROGRAM_NAME.win32, nodeProgram: 'a node.exe', nodes: 'node.exe', copy: 'unpacked app', fuses: "the fuses are as the packager's configuration says, and ", cause: " (Windows had not finished ending the dead process in that time; whether the new start got the profile's single-instance lock is said by its own lines, not by this exit)", leftOut: '' },
  learn: () => Promise.resolve([]),
  whileStopping: WINDOWS_WHILE_STOPPING,
  knowsApp: () => true,
  shellIn: (proc) => ({ pid: proc.pid }),
  supervisorOf: (run, proc, tree) => tree.find((p) => p.ppid === proc.pid && isWindowsNode(p)),
  isServerNode: isWindowsNode,
  /** The servers of a tree of the app: everything in it but AIM.exe (the supervisor, the worker, the web and their tools, which hold the config folder's lock). */
  serversOf: (tree) => tree.filter((p) => !/^AIM(\.exe)?$/i.test(p.name)),
  nodeSeen: (tree, inspection) => new Map(inspection.processes.map((p) => [p.pid, p.commandLine])),
  runtime: () => undefined,
  killTarget: (proc) => proc.pid,
  treeLeft: ({ left, tree, killGoneMs }) => (left.length === 0 ? undefined : `kill run: expected nothing of the app's ${tree.length} processes to run ${killGoneMs / 1000} s after the shell was killed, observed ${describeAll(left)}`),
  build: async ({ d, demand }) => {
    d.log('preflight:app: building the unpacked app (and nothing the packager would download)');
    demand('the build', buildProblems(String((await d.build()) ?? '')));
  },
  fuses: async ({ d, run, demand }) => demand('the fuses of the built program', fuseProblems(...(await d.fuses(run)), PROGRAM_NAME.win32)),
  afterFirstStart: () => Promise.resolve(),
  afterQuit: () => Promise.resolve(),
  readOnly: (step) => step(),
  roaming: async ({ d, run, demand }) => {
    const roaming = await d.roamingEntries(run);
    demand("Electron's Roaming folder", roaming.length === 0 ? [] : [`expected nothing created in ${run.roaming} (the app keeps its data in ${run.dataDir}), observed ${json(roaming)}`]);
  },
  atEnd: () => Promise.resolve(),
  /** None: Windows ends a killed program's Chromium children with it, so nothing of a killed tree may outlive the quit's answer. */
  chromiumOrphans: () => [],
  /**
   * None: `AIM.exe --quit` waits for every program of the install folder, which the server's Node processes are, so nothing of the server may be left when it answers (the config folder's lock must be free then too).
   */
  serverNodes: () => [],
};

/** The lines that say what the run's profile made of Chromium's sandbox: the three signs, and the proof from outside when it is on. */
function sandboxLines({ mode, inspection, shellPid }) {
  const on = mode.expectSandbox === 'on';
  const lines = [`preflight:app: the sandbox of this run is ${mode.expectSandbox}, as its profile makes it: the bridge says sandboxOff ${!on}, the shell's command line has ${on ? 'no ' : ''}--no-sandbox, and the shell wrote ${on ? 'no' : 'the'} sandbox-off line`];
  if (on) lines.push(`preflight:app: Chromium's sandbox is on, proved from outside: ${sandboxSummary({ inspection, mainPid: shellPid })}`);
  return lines;
}

/**
 * Linux, the first start of the run: what Chromium's sandbox did is the run's profile's (on: the page's bridge, the shell's command line and its output all say it is on, and the renderers are proved from outside
 * to live in user namespaces of their own; off: the three say it is off), and the tray the file reports is what the shell said (a container has no session bus, so it says there was no tray host). Returns the
 * folder the runtime extracted and its manifest (`{ dir, files }`), to be read again at the end of the run: nothing may write to it in between. The shell must say it runs from the very AppImage the run started.
 */
async function linuxAfterFirstStart({ d, run, proc, report, app, mode, demand, check }) {
  const shell = shellOf(proc.pid, app.tree);
  check(shell !== undefined, `first start: expected the shell (the runtime's child that runs the program aim) among the app's processes, observed ${describeAll(app.tree)}`);
  const output = await d.appOutput(run);
  const problems = sandboxRunProblems({ expected: mode.expectSandbox, sandboxOff: report.sandboxOff, shellCommandLine: await d.commandLine(shell.pid), output });
  if (mode.expectSandbox === 'on') problems.push(...sandboxProblems({ inspection: app.inspection, mainPid: shell.pid }));
  demand('the AppImage the shell runs from', appImageProblems(app.inspection.processes.find((p) => p.pid === shell.pid) ?? { pid: shell.pid }, run.exe));
  demand("Chromium's sandbox", problems);
  for (const line of sandboxLines({ mode, inspection: app.inspection, shellPid: shell.pid })) d.log(line);
  demand('the tray', trayProblems({ tray: report.tray, output }));
  d.log(`preflight:app: the tray: ${report.tray === 'made' ? 'a tray host answered and the shell made its tray' : 'no tray host answered'}, and the shell's own line says the same`);
  return { dir: run.appDir, files: await d.manifest(run) };
}

/** Linux, the end of the run: the folder the runtime extracted is as the first start saw it, and none of the fake programs of the PATH was ever started. */
async function linuxAtEnd({ d, run, before, demand }) {
  // The folder of the first start is read again. Every launch of the same file extracts into that same folder (its name comes from the file's content): each one re-makes
  // its links, with the same targets, and leaves its existing files alone, so the manifest tells a link by its target and a file by its size and time.
  demand('the extracted app folder', manifestProblems(before.files, await d.manifest({ ...run, appDir: before.dir }), 'the extracted app folder'));
  d.log(`preflight:app: the extracted app folder of the first start is the same at the end of the run as at the first start (${before.files.size} files)`);
  demand('the fake programs', markerProblems(await d.markers()));
  d.log(`preflight:app: none of the four fake programs (${FAKE_PROGRAMS.join(', ')}) was started by the app`);
}

/**
 * Linux: the launch made while AIM stops runs the app the runtime unpacked (`<folder>/AppRun`), not the AppImage file. In the smoke the runtime reads the whole file and walks the unpacked folder before it starts anything, and the
 * check's 4 GiB copy keeps the disk busy at that very moment. `read` is made BEFORE the big card is plugged (nothing slow comes between the quit and the launch): the runtime's variables are the running shell's own, read from its
 * environment, and `{ program, variables }` is what `launch` is given; a failure names what is wrong.
 */
const LINUX_WHILE_STOPPING = {
  read: async ({ d, run, proc, tree, step, check, demand }) => {
    const shell = shellOf(proc.pid, tree);
    check(shell !== undefined, `${step}: expected the shell (the runtime's child that runs the program aim) among the app's processes, observed ${describeAll(tree)}`);
    let variables;
    try {
      variables = await d.runtimeVariables(shell.pid);
    } catch (error) {
      demand(step, [`expected to read the AppImage runtime's variables from the environment of the shell (pid ${shell.pid}), observed ${whyNot(error)}`]);
      // `demand` ends the run with these problems; the read does not go on without variables whatever `demand` is.
      return undefined;
    }
    const { problems, program } = unpackedLaunchProblems({ variables, appDir: run.appDir, pid: shell.pid });
    demand(step, problems);
    return { program, variables };
  },
  launch: ({ d, run, unpacked, limitMs }) => d.launchUnpacked(run, unpacked, limitMs),
  named: (unpacked) => ` (it ran the program the AppImage had unpacked, ${unpacked.program})`,
};

/** The steps on Linux. */
const LINUX_STEPS = {
  words: { shell: PROGRAM_NAME.linux, proc: 'AppImage runtime', nodeProgram: "a program that is the app's own Node", nodes: 'Node', copy: 'AppImage', fuses: '', cause: '', leftOut: "; its server's own Node processes and the shell's Chromium children are given a moment after the answer: the worker releases the lock a moment before it ends, and the supervisor ends after it" },
  /**
   * The app's folder, read from the shell's own program (the runtime extracts under the run's temp folder, into a folder named by the file's content, so it is never guessed and each start is read again); its Node and its
   * tools follow from the layout. Returns the problems with the folder: it must be one the runtime made in the run's own temp folder.
   */
  learn: async (run, proc, list, arch) => {
    const appDir = appDirOfExe(shellOf(proc.pid, await list())?.exe);
    if (appDir === undefined) return [];
    if (appDir !== run.appDir) {
      Object.assign(run, appPlaces(appDir, arch));
      run.expect = { ...run.expect, appDir, toolsDir: run.toolsDir };
    }
    return extractedFolderProblems({ appDir, tmpdir: run.temp });
  },
  whileStopping: LINUX_WHILE_STOPPING,
  knowsApp: (run) => run.appDir !== undefined,
  shellIn: (proc, tree) => shellOf(proc.pid, tree),
  supervisorOf: (run, proc, tree) => {
    const shell = shellOf(proc.pid, tree);
    return shell === undefined || run.node === undefined ? undefined : tree.find((p) => p.ppid === shell.pid && p.exe === run.node);
  },
  isServerNode: isLinuxServerNode,
  /** The servers of a tree of the app: everything that runs from the app's resources folder (the supervisor, the worker, the web and their tools). */
  serversOf: (tree) => tree.filter((p) => /\/resources\/aim\//.test(p.exe ?? '')),
  nodeSeen: (tree) => new Map(tree.map((p) => [p.pid, p.exe ?? ''])),
  runtime: (proc, run) => ({ pid: proc.pid, file: run.exe }),
  /** What the run kills: the shell, never the runtime above it (the runtime must see its child killed and end by itself). */
  killTarget: (proc, tree) => shellOf(proc.pid, tree)?.pid,
  treeLeft: ({ left, killGoneMs }) => (left.length === 0 ? undefined : `kill run: ${leftAfterKillProblems({ left: left.map((p) => ({ pid: p.pid, name: p.exe ?? p.name })), seconds: killGoneMs / 1000 }).join('; ')}`),
  /**
   * The killed shell's own Chromium children among `left` (what of the killed `tree` still runs): the processes that run the shell's own program, the shell excepted. Nothing ends them with
   * their parent on Linux: each ends by itself once it finds its parent gone, which under load can come after the server's orderly stop, so `--quit` (which waits for the server) cannot wait for them.
   */
  chromiumOrphans: ({ left, tree, shellPid }) => {
    const program = tree.find((p) => p.pid === shellPid)?.exe;
    return program === undefined ? [] : left.filter((p) => p.pid !== shellPid && p.exe === program);
  },
  /**
   * The server's own Node processes among `left` (the supervisor, the worker and the web: what runs `node`, the app's own Node, none while the run does not know it). The Linux `--quit` answers once the shell's lock and
   * the config folder's lock are free, and nothing waits for the supervisor after a kill: the worker releases that lock a moment before it ends, and the supervisor ends after the worker. So these may end after the answer;
   * everything else of the server and the runtime may not. The worker ends its daemon and ExifTool's Perl, and waits for them, before it releases the lock; a job's ffmpeg is only cancelled when the stop is forced, so one
   * still listed at the answer is red at once, by design.
   */
  serverNodes: ({ left, node }) => left.filter((p) => isLinuxServerNode(p, node)),
  /**
   * The fixture cards the smoke plugs (`test/fixtures/cards` is generated and not in the checkout's archive) are made first, as the Windows run does when it builds, unless the run only starts the app once.
   * They are test data written with the machine's own Perl (the build image's `perl-base`, with ExifTool's own modules): the app never reads them through its Perl.
   */
  build: async ({ d, demand, mode }) => {
    if (mode.firstStartOnly) return;
    d.log('preflight:app: making the fixture cards the smoke plugs (node scripts/make-fixture-cards.mjs, on the Perl of this machine: they are test data)');
    demand('the fixture cards', cardsProblems(await d.makeCards()));
    d.log('preflight:app: the fixture cards are made');
  },
  fuses: () => Promise.resolve(),
  afterFirstStart: linuxAfterFirstStart,
  /** Every run ends with none of the fake programs of its PATH started. */
  afterQuit: async ({ d, step, demand }) => demand(`${step}: the fake programs`, markerProblems(await d.markers())),
  readOnly: () => Promise.resolve(),
  roaming: () => Promise.resolve(),
  atEnd: linuxAtEnd,
};

/** The steps of `platform`: Linux's, and Windows' for every other (the run is built for those two only). */
export const stepsOf = (platform) => (platform === 'linux' ? LINUX_STEPS : WINDOWS_STEPS);
