// Tests for scripts/tools-manifest.json and scripts/tools-manifest.mjs: every entry says everything the fetch and the
// notices need, the versions agree with the Dockerfile's pins where it has one, no URL is plain http, every host is on a short allow-list.
// Each rule has a mutation in the "refuses" test, so a rule that stopped biting would fail here. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { URL } from 'node:url';
import { git } from './git.mjs';
import { ascmhlVersion, dockerfilePin } from './lane-tools.mjs';
import { fetchedToolsDir, LICENCE_MAX_BYTES, licenceTextPaths, loadManifest, manifestProblems, MARKER, nodeOf, nodePinProblems, pinProblems, platformKey, runtimeFileName, safeRelative, SNAPSHOT_HOSTS, toolsOf, vendorToolsDir } from './tools-manifest.mjs';
import { probesFor } from './lane-tools.mjs';
import { LANE_PROGRAMS, SYSTEM_PROGRAMS } from './tools-set-programs.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const manifest = loadManifest();
const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
const requirements = readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8');
const { structuredClone } = globalThis;
const win = () => structuredClone(manifest);

describe('the tools manifest', () => {
  it('is valid, and says win32-x64, linux-x64 and linux-arm64', () => {
    assert.deepEqual(manifestProblems(manifest), []);
    assert.deepEqual(Object.keys(manifest.platforms), ['win32-x64', 'linux-x64', 'linux-arm64']);
    assert.deepEqual(Object.keys(toolsOf(manifest, 'win32-x64')), ['ffmpeg', 'rclone', 'restic', 'dnglab', 'hugin', 'ascmhl']);
    assert.equal(platformKey('win32', 'x64'), 'win32-x64');
  });

  describe('Node: pinned beside the tools, and not one of them', () => {
    const pinned = () => nodeOf(manifest, 'win32-x64');
    const mutateNode = (change) => {
      const m = win();
      change(nodeOf(m, 'win32-x64'), m);
      return manifestProblems(m).join('\n');
    };

    it('is the official zip of the .node-version major, from nodejs.org, with its hash, and keeps node.exe and the licence', () => {
      const node = pinned();
      const nodeVersion = readFileSync(path.join(ROOT, '.node-version'), 'utf8');
      const wanted = nodeVersion.trim().replace(/^v/, '').split('.')[0];
      assert.equal(node.version.split('.')[0], wanted, `the pinned Node ${node.version} and .node-version ${wanted} are one major`);
      assert.deepEqual(nodePinProblems(manifest, nodeVersion), []);
      assert.equal(node.version, '24.22.3');
      assert.equal(node.url, 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip');
      assert.match(node.sha256, /^[0-9a-f]{64}$/);
      assert.equal(node.kind, 'zip');
      assert.deepEqual(node.provides, ['node']);
      assert.deepEqual(node.files.map((f) => f.to), ['node.exe', 'LICENSE']);
      assert.ok(node.url.includes(node.version) && node.file.includes(node.version));
      assert.ok(node.size <= node.maxBytes);
    });

    it("is not a tool: toolsOf and the tools the worker offers for fetching never list it", async () => {
      assert.ok(!Object.hasOwn(toolsOf(manifest, 'win32-x64'), 'node'));
      assert.ok(!Object.values(toolsOf(manifest, 'win32-x64')).some((t) => t.provides.includes('node')));
      const needs = await import(new URL('../apps/worker/src/tool-needs.ts', import.meta.url).href);
      assert.ok(!needs.toolNames().includes('node'), 'the worker asks for no program named node');
      for (const key of Object.keys(manifest.platforms)) assert.ok(!needs.fetchedToolsFor(key).includes('node'), `node is not offered as a fetched tool on ${key}`);
    });

    it("refuses a major that is not .node-version's, and a .node-version that has no major", () => {
      assert.match(nodePinProblems(manifest, '22\n').join('\n'), /win32-x64's Node is 24\.22\.3 but \.node-version says 22/);
      assert.deepEqual(nodePinProblems(manifest, 'v24.0.0\n'), []);
      assert.match(nodePinProblems(manifest, 'lts').join('\n'), /no major version/);
      assert.deepEqual(nodePinProblems({ platforms: { 'win32-x64': { tools: {} } } }, '24'), [], 'a platform with no Node pins none');
    });

    it("refuses a Node from any host but nodejs.org (a host on the tools' list included), and a hash, https or archive that is wrong", () => {
      assert.match(mutateNode((n) => (n.url = 'https://github.com/nodejs/node/releases/download/v24.22.3/node.zip')), /Node is fetched from nodejs\.org only, not github\.com/);
      assert.match(mutateNode((n) => (n.url = 'https://nodejs.org.evil.example/node.zip')), /host nodejs\.org\.evil\.example is not on the allow-list/);
      assert.match(mutateNode((n) => (n.url = 'https://example.org/node.zip')), /host example\.org/);
      assert.match(mutateNode((n) => (n.url = n.url.replace('https:', 'http:'))), /is not https/);
      assert.match(mutateNode((n) => delete n.sha256), /sha256/);
      assert.match(mutateNode((n) => (n.sha256 = 'ABC')), /sha256/);
      assert.match(mutateNode((n) => (n.kind = 'msi-admin')), /kind is zip/);
      assert.match(mutateNode((n) => delete n.version), /no version/);
      assert.match(mutateNode((n) => delete n.licence), /no licence/);
      assert.match(mutateNode((_, m) => (m.allowedHosts = ['github.com'])), /node\.url: host nodejs\.org is not on the allow-list/);
    });

    it('refuses the mark put the wrong way: a tool named node, a tool that provides node, a Node that provides more or is marked as a tool, a Node that keeps no program or no licence', () => {
      assert.match(mutateNode((_, m) => (toolsOf(m, 'win32-x64').node = structuredClone(toolsOf(m, 'win32-x64').rclone))), /a tool named node is refused/);
      assert.match(mutateNode((_, m) => (toolsOf(m, 'win32-x64').rclone.provides = ['rclone', 'node'])), /rclone provides node/);
      assert.match(mutateNode((n) => (n.provides = ['node', 'npm'])), /provides is exactly \["node"\]/);
      assert.match(mutateNode((n) => (n.ships = true)), /is not a tool: it has no ships field/);
      assert.match(mutateNode((n) => (n.files = n.files.filter((f) => f.to !== 'node.exe'))), /keeps no node\.exe/);
      assert.match(mutateNode((n) => (n.files = n.files.filter((f) => f.to !== 'LICENSE'))), /keeps no LICENSE/);
    });

    it('refuses alsoChecks on Node (the fetch would fail at the unpack for a program the archive does not keep), and a node entry that is not an object, as a message and not a throw', () => {
      assert.match(mutateNode((n) => (n.alsoChecks = ['npm'])), /node\.alsoChecks is refused/);
      for (const bad of [null, 'node', 24, ['node'], true]) {
        const m = win();
        m.platforms['win32-x64'].node = bad;
        let problems;
        assert.doesNotThrow(() => (problems = manifestProblems(m)), JSON.stringify(bad));
        assert.match(problems.join('\n'), /win32-x64\/node is an object \(the Node entry\)/, JSON.stringify(bad));
        assert.doesNotThrow(() => nodePinProblems(m, '24'), JSON.stringify(bad));
      }
    });

    it("looks for the fetched Node by the worker's own rule for the bundled tools folder: the same answers for every AIM_BUNDLED_TOOLS_DIR case (set, set to nothing, unset)", async () => {
      const { bundledDirOf } = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
      const root = mkdtempSync(path.join(tmpdir(), 'aim-bundled-rule-'));
      try {
        const folder = vendorToolsDir(root, 'win32-x64');
        mkdirSync(folder, { recursive: true });
        const fromDir = path.join(root, 'apps', 'worker', 'src');
        const cases = [{ AIM_BUNDLED_TOOLS_DIR: path.join(root, 'elsewhere', 'win32-x64') }, { AIM_BUNDLED_TOOLS_DIR: '' }, {}];
        for (const env of cases) {
          assert.equal(fetchedToolsDir(root, 'win32-x64', env), bundledDirOf(env, 'win32', fromDir, 'x64'), JSON.stringify(env));
        }
        assert.equal(fetchedToolsDir(root, 'win32-x64', {}), folder, "unset: the checkout's own vendor/tools/<platform>-<arch>");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('gives every entry every field the fetch and the notices need', () => {
    const common = ['provides', 'version', 'kind', 'ships', 'licence', 'sourceUrl', 'builtBy', 'builtByNote', 'readOn', 'sources'];
    for (const [name, tool] of Object.entries(toolsOf(manifest, 'win32-x64'))) {
      for (const field of common) assert.ok(tool[field] !== undefined && tool[field] !== '', `${name} has no ${field}`);
      assert.ok(['zip', 'msi-admin', 'pip-venv'].includes(tool.kind), `${name}: kind ${tool.kind}`);
      assert.equal(typeof tool.builtBy.thirdParty, 'boolean', `${name}: builtBy.thirdParty`);
      assert.ok(tool.builtBy.name && tool.builtBy.url, `${name}: builtBy`);
      assert.match(tool.readOn, /^\d{4}-\d{2}-\d{2}$/);
      if (tool.kind !== 'pip-venv') {
        for (const field of ['url', 'file', 'sha256', 'maxBytes', 'limits']) assert.ok(tool[field] !== undefined, `${name} has no ${field}`);
        assert.match(tool.sha256, /^[0-9a-f]{64}$/);
        assert.ok('size' in tool, `${name}: size must be there (a number, or null when the publisher gives none)`);
      }
    }
  });

  it('says in the notes which build is third-party and which is a GPL build (ffmpeg is both, and says so)', () => {
    const tools = toolsOf(manifest, 'win32-x64');
    assert.equal(tools.ffmpeg.builtBy.thirdParty, true);
    assert.match(tools.ffmpeg.builtByNote, /third-party/i);
    assert.match(tools.ffmpeg.builtByNote, /GPL/);
    assert.match(tools.ffmpeg.licence, /GPL/);
    assert.equal(tools.ffmpeg.variant, 'essentials');
    for (const name of ['rclone', 'restic', 'dnglab', 'hugin', 'ascmhl']) assert.equal(tools[name].builtBy.thirdParty, false, name);
  });

  it('pins the versions the Dockerfile pins (rclone, restic, dnglab) and the ASC MHL requirements pin, from one source of truth each', () => {
    assert.deepEqual(pinProblems(manifest, dockerfile, requirements), []);
    const tools = toolsOf(manifest, 'win32-x64');
    assert.equal(tools.rclone.version, dockerfilePin(dockerfile, 'RCLONE_VERSION'));
    assert.equal(tools.restic.version, dockerfilePin(dockerfile, 'RESTIC_VERSION'));
    assert.equal(tools.dnglab.version, dockerfilePin(dockerfile, 'DNGLAB_VERSION'));
    assert.equal(tools.ascmhl.version, ascmhlVersion(requirements));
  });

  it('names the release in the URL and the file of every download', () => {
    for (const [name, tool] of Object.entries(toolsOf(manifest, 'win32-x64'))) {
      if (tool.kind === 'pip-venv') continue;
      assert.ok(tool.url.includes(tool.version) && tool.file.includes(tool.version), `${name}: url and file must carry ${tool.version}`);
    }
  });

  it('has no http URL anywhere, and every download host is on the short allow-list', () => {
    const text = readFileSync(path.join(import.meta.dirname, 'tools-manifest.json'), 'utf8');
    assert.doesNotMatch(text, /http:\/\//);
    assert.deepEqual(manifest.allowedHosts, ['github.com', 'sourceforge.net', 'nodejs.org', 'snapshot.debian.org', 'snapshot.ubuntu.com']);
    for (const tool of Object.values(toolsOf(manifest, 'win32-x64'))) {
      if (tool.url === undefined) continue;
      const { protocol, hostname } = new URL(tool.url);
      assert.equal(protocol, 'https:');
      assert.ok(manifest.allowedHosts.some((h) => hostname === h || hostname.endsWith(`.${h}`)), hostname);
    }
    assert.ok(manifest.redirectHosts.length <= 5, 'the redirect allow-list is meant to be short');
  });

  it('lands every tool in a folder of its own and every file at a safe relative path', () => {
    for (const [name, tool] of Object.entries(toolsOf(manifest, 'win32-x64'))) {
      assert.match(name, /^[a-z][a-z0-9-]*$/);
      for (const file of tool.files ?? []) assert.ok(safeRelative(file.to), `${name}: ${file.to}`);
      if (tool.root !== undefined) assert.ok(safeRelative(tool.root.containing));
    }
  });

  it('takes the programs AIM and the lane gate ask for: every probe of the Windows list is provided by exactly one tool', async () => {
    const { probesForHost, WINDOWS_TOOL_GROUPS } = await import('./lane-tools.mjs');
    const provided = Object.values(toolsOf(manifest, 'win32-x64')).flatMap((t) => t.provides);
    assert.equal(new Set(provided).size, provided.length, 'a program is provided twice');
    const probes = probesForHost({}, 'win32').map((p) => p.cmd).filter((cmd) => cmd !== 'immich');
    for (const cmd of probes) assert.ok(provided.includes(cmd), `${cmd} is provided by no tool`);
    for (const name of provided) assert.ok(WINDOWS_TOOL_GROUPS.some((g) => g.names.includes(name)), `${name} is in no install group`);
  });

  describe('refuses a manifest that breaks a rule (each rule has its mutation)', () => {
    const mutate = (change) => {
      const m = win();
      change(m, toolsOf(m, 'win32-x64'));
      return manifestProblems(m).join('\n');
    };
    it('http URL, host off the list, missing field, bad hash, size above the cap, unsafe path, two tools providing one program', () => {
      assert.match(mutate((_, t) => (t.rclone.url = t.rclone.url.replace('https:', 'http:'))), /https/);
      assert.match(mutate((_, t) => (t.rclone.url = 'https://example.org/rclone.zip')), /host example\.org/);
      assert.match(mutate((_, t) => (t.rclone.url = 'https://evilgithub.com/x.zip')), /host evilgithub\.com/);
      assert.match(mutate((_, t) => (t.rclone.url = 'https://user:pw@github.com/x.zip')), /credentials/);
      assert.match(mutate((_, t) => delete t.restic.licence), /licence/);
      assert.match(mutate((_, t) => delete t.restic.builtBy), /builtBy/);
      assert.match(mutate((_, t) => (t.restic.sha256 = 'ABC')), /sha256/);
      assert.match(mutate((_, t) => (t.restic.size = t.restic.maxBytes + 1)), /maxBytes/);
      assert.match(mutate((_, t) => (t.restic.files[0].to = '../restic.exe')), /safe relative path/);
      assert.match(mutate((_, t) => (t.restic.files[0].to = 'C:/restic.exe')), /safe relative path/);
      assert.match(mutate((_, t) => (t.restic.files[0].from = 'a\\b.exe')), /safe relative path/);
      assert.match(mutate((_, t) => (t.dnglab.files[0].from = 'x/dnglab.exe')), /exactly one of from and find/);
      assert.match(mutate((_, t) => (t.restic.provides = ['rclone'])), /provided by both/);
      assert.match(mutate((m) => (m.platforms['plan9-mips'] = {})), /platform key/);
      assert.match(mutate((_, t) => (t['../evil'] = t.restic)), /tool name/);
      assert.match(mutate((_, t) => (t.restic.kind = 'tar')), /kind/);
      assert.match(mutate((m) => (m.redirectHosts = ['http://x'])), /redirectHosts/);
    });

    it('a tool without a boolean ships (the rule moved from the description to the tool: it still bites)', () => {
      assert.match(mutate((_, t) => delete t.rclone.ships), /rclone\.ships is true or false/);
      assert.match(mutate((_, t) => (t.rclone.ships = 'yes')), /rclone\.ships is true or false/);
      assert.match(mutate((_, t) => (t.ascmhl.ships = 1)), /ascmhl\.ships is true or false/);
    });

    it('a pin that differs from the Dockerfile, in any of the four places', () => {
      const bump = (name) => {
        const m = win();
        toolsOf(m, 'win32-x64')[name].version = '0.0.1';
        return pinProblems(m, dockerfile, requirements).join('\n');
      };
      for (const name of ['rclone', 'restic', 'dnglab', 'ascmhl']) assert.match(bump(name), new RegExp(`${name}.*0\\.0\\.1`));
      assert.match(pinProblems(win(), dockerfile.replace(/ARG RCLONE_VERSION=.*/, 'ARG RCLONE_VERSION=9.9.9'), requirements).join('\n'), /rclone/);
      assert.match(pinProblems(win(), dockerfile, 'nothing').join('\n'), /ascmhl/);
    });
  });

  describe('where the tools land: a folder git and Docker both ignore, started by one command', () => {
    it('has the rule in the files themselves: .gitignore ignores /vendor/ (nothing negates it) and .dockerignore has vendor, read as text (no git needed: the Linux lane tests a tree without .git)', () => {
      const rules = (file) => readFileSync(path.join(ROOT, file), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
      const ignore = rules('.gitignore');
      assert.ok(ignore.includes('/vendor/'), '.gitignore has no /vendor/ line');
      assert.deepEqual(ignore.filter((l) => l.startsWith('!') && /vendor/.test(l)), [], 'a rule un-ignores something under vendor');
      assert.ok(rules('.dockerignore').includes('vendor'), '.dockerignore has no vendor line');
    });

    // The convention of the other tests that need git (scripts/list-files.test.mjs): the git half runs where there is a repository, and is skipped where there is none.
    it('is vendor/tools/<platform>-<arch> in the checkout, which git ignores: nothing under it can be committed', { skip: !existsSync(path.join(ROOT, '.git')) }, () => {
      for (const file of ['vendor/tools/win32-x64/ffmpeg/bin/ffmpeg.exe', 'vendor/tools/win32-x64/hugin/bin/enfuse.exe', 'vendor/tools/win32-x64/ascmhl-env/Scripts/python.exe', 'vendor/tools/win32-x64/.aim-tool.json']) {
        assert.equal(git(ROOT, ['check-ignore', '-q', file], { okCodes: [0, 1] }), '', file);
        assert.equal(git(ROOT, ['check-ignore', file], { okCodes: [0, 1] }).trim(), file, `git does not ignore ${file}`);
      }
      assert.equal(git(ROOT, ['ls-files', 'vendor']).trim(), '', 'a file under vendor is tracked');
    });

    it('stays out of the Docker build context (a Windows build is no use in a Linux layer, and is hundreds of MB)', () => {
      const ignore = readFileSync(path.join(ROOT, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim());
      assert.ok(ignore.includes('vendor'), '.dockerignore has no vendor line');
    });

    it('is fetched by corepack pnpm tools:fetch, which is the script and not part of preflight, build or test', () => {
      const scripts = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
      assert.equal(scripts['tools:fetch'], 'node scripts/tools-fetch.mjs');
      for (const [name, line] of Object.entries(scripts)) assert.ok(name === 'tools:fetch' || !line.includes('tools-fetch') && !line.includes('tools:fetch'), `${name} runs the fetch`);
    });
  });

  it('pins the size of the Hugin MSI (50,442,240 bytes, the Content-Length of the mirrors read on 2026-11-13) and checks nona too, which hugin_executor starts', () => {
    const hugin = toolsOf(manifest, 'win32-x64').hugin;
    assert.equal(hugin.size, 50_442_240);
    assert.ok(hugin.maxBytes >= hugin.size);
    assert.deepEqual(hugin.alsoChecks, ['nona']);
    assert.ok(!hugin.provides.includes('nona'), 'a program that is checked but not provided has no probe, no group and no row');
  });

  it('refuses an alsoChecks that is not a list of program names, or repeats a provided one', () => {
    const bad = (value) => {
      const x = win();
      toolsOf(x, 'win32-x64').hugin.alsoChecks = value;
      return manifestProblems(x).join('\n');
    };
    assert.match(bad('nona'), /alsoChecks/);
    assert.match(bad(['../nona']), /alsoChecks/);
    assert.match(bad(['enfuse']), /alsoChecks.*enfuse/);
  });

  it('says nothing in its notes that an installer registers nothing: what Windows Installer writes outside the folder is not known', () => {
    const text = readFileSync(path.join(import.meta.dirname, 'tools-manifest.json'), 'utf8');
    assert.doesNotMatch(text, /registers nothing|no registration|registers? no/i);
    assert.match(toolsOf(manifest, 'win32-x64').hugin.builtByNote, /steps of its own with the user's rights/);
  });

  it('keeps the two lists of the worker of fetched things in step with the manifest: the platforms that have a bundled place, and the programs offered for fetching on each', async () => {
    const tools = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
    const needs = await import(new URL('../apps/worker/src/tool-needs.ts', import.meta.url).href);
    assert.equal(tools.TOOL_MARKER, MARKER, 'the worker reads the marker file the fetch writes');
    assert.deepEqual([...tools.BUNDLED_PLATFORM_KEYS].toSorted((a, b) => a.localeCompare(b)), Object.keys(manifest.platforms).toSorted((a, b) => a.localeCompare(b)));
    const asked = new Set(needs.toolNames());
    for (const key of Object.keys(manifest.platforms)) {
      const provided = Object.entries(toolsOf(manifest, key)).filter(([, t]) => t.ships).flatMap(([, t]) => t.provides);
      assert.deepEqual([...needs.fetchedToolsFor(key)].toSorted((a, b) => a.localeCompare(b)), provided.filter((p) => asked.has(p)).toSorted((a, b) => a.localeCompare(b)), `the worker's list of fetched programs is what ${key} fetches`);
      for (const need of needs.allNeeds().filter((n) => n.windows === 'when-found')) assert.ok(Object.hasOwn(toolsOf(manifest, key), need.fetchedBy), `${need.typeId} names a tool ${key} has`);
    }
  });

  it('keeps the list of system programs a set may not carry (the fetch\'s) in step with the worker\'s table: every program the worker asks for by name that no key fetches', async () => {
    const needs = await import(new URL('../apps/worker/src/tool-needs.ts', import.meta.url).href);
    // The table's names, and the programs AIM starts only when the system has them (OPTIONAL_PROGRAMS: no row, but a fetched set may not carry them either).
    const fetchedSomewhere = new Set(Object.keys(manifest.platforms).flatMap((key) => needs.fetchedToolsFor(key)));
    const everyName = [...needs.toolNames(), ...needs.OPTIONAL_PROGRAMS];
    const asked = everyName.filter((name) => !fetchedSomewhere.has(name));
    assert.deepEqual([...SYSTEM_PROGRAMS].toSorted((a, b) => a.localeCompare(b)), asked.toSorted((a, b) => a.localeCompare(b)));
    // Every name the worker asks for is fetched by some key or is the system's, never both.
    for (const name of everyName) assert.equal(fetchedSomewhere.has(name) !== SYSTEM_PROGRAMS.includes(name), true, `${name} is fetched by some key or is a system program, not both and not neither`);
    for (const key of Object.keys(manifest.platforms)) {
      const provided = new Set(Object.values(toolsOf(manifest, key)).flatMap((t) => [...t.provides, ...(t.alsoChecks ?? [])]));
      for (const name of SYSTEM_PROGRAMS) assert.equal(provided.has(name), false, `${key} provides ${name}, which a set may not carry: it is the system's`);
    }
  });

  it('fetches gphoto2 for both Linux keys and not for win32-x64, in the manifest and in the worker\'s lists, and is no system program', async () => {
    const needs = await import(new URL('../apps/worker/src/tool-needs.ts', import.meta.url).href);
    for (const key of ['linux-x64', 'linux-arm64']) {
      assert.deepEqual(toolsOf(manifest, key).gphoto2.provides, ['gphoto2'], key);
      assert.ok(needs.fetchedToolsFor(key).includes('gphoto2'), key);
    }
    assert.equal(Object.hasOwn(toolsOf(manifest, 'win32-x64'), 'gphoto2'), false);
    assert.equal(needs.fetchedToolsFor('win32-x64').includes('gphoto2'), false);
    assert.equal(SYSTEM_PROGRAMS.includes('gphoto2'), false, 'gphoto2 is fetched, so it is no system program');
  });

  it('keeps the list of programs the lane\'s suites ask for that no key fetches in step with the lane\'s probes (scripts/lane-tools.mjs): every probe that is neither fetched nor in the worker\'s table', () => {
    // (the refusal is for the sets of Debian packages, which only the Linux keys have: what the Windows key fetches, ascmhl, is no program of a Linux set)
    const fetched = new Set(Object.keys(manifest.platforms).filter((key) => key.startsWith('linux-')).flatMap((key) => Object.values(toolsOf(manifest, key)).flatMap((t) => t.provides)));
    const probed = probesFor({}).map((p) => p.cmd).filter((cmd) => !fetched.has(cmd) && !SYSTEM_PROGRAMS.includes(cmd));
    assert.deepEqual([...LANE_PROGRAMS].toSorted((a, b) => a.localeCompare(b)), probed.toSorted((a, b) => a.localeCompare(b)));
    assert.deepEqual([...LANE_PROGRAMS].filter((name) => SYSTEM_PROGRAMS.includes(name)), [], 'no name is on both lists');
  });

  it('is left alone by the linter: eslint ignores vendor, where a fetched install may hold script files', () => {
    assert.match(readFileSync(path.join(ROOT, 'eslint.config.js'), 'utf8'), /'vendor\/\*\*'/);
  });

  it('safeRelative: forward-slash relative paths only', () => {
    for (const ok of ['a', 'bin/ffmpeg.exe', 'a/b/c.dll']) assert.equal(safeRelative(ok), true, ok);
    for (const bad of ['', '/a', '../a', 'a/../b', 'a/./b', 'a//b', 'a\\b', 'C:/a', 'C:a', 'a/b/', 'a\u0000b', 'a/b ', 'a/b.', 'a:b', 'nul', 'NUL.dll', 'bin/COM1', 'a/lpt9.txt', 'aux', 'Con.exe', 'prn']) assert.equal(safeRelative(bad), false, JSON.stringify(bad));
  });
});

describe("the Visual C++ runtime files Hugin's own installer carries (a Windows PC with nothing but Windows has none of them)", () => {
  const hugin = () => toolsOf(manifest, 'win32-x64').hugin;
  const mutate = (change) => {
    const m = win();
    change(toolsOf(m, 'win32-x64'), m);
    return manifestProblems(m).join('\n');
  };

  it('names the four files, where they land, whose they are and where their licence is read', () => {
    const { runtime } = hugin();
    assert.equal(runtime.into, 'bin');
    assert.deepEqual(runtime.files, ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'vcomp140.dll']);
    assert.equal(runtime.name, 'Microsoft Visual C++ Runtime 2015-2022');
    assert.equal(runtime.licenceUrl, 'https://visualstudio.microsoft.com/license-terms/vs2022-cruntime/');
    assert.match(runtime.note, /Microsoft/);
    assert.match(runtime.note, /Microsoft_VC143_CRT_x64\.msm/);
    assert.match(runtime.note, /Microsoft_VC143_OpenMP_x64\.msm/);
    assert.match(runtime.note, /the MSI this entry pins was unpacked/, 'says what was seen: the unpacked installer');
    assert.match(runtime.note, /on the Jenkins agent only/, 'says where it was seen, and that nowhere else was');
    assert.match(runtime.note, /folder System64 of the unpacked image/, 'says where the four files lay');
    assert.doesNotMatch(runtime.note, /very probably|not been (seen|looked at)/, 'no longer says that the installer was not looked at');
    assert.doesNotMatch(runtime.note, /carries them: its source|because of them/, 'no firmer than what was measured');
    assert.deepEqual(manifestProblems(manifest), []);
  });

  it('refuses a runtime entry that is not plain: a path, a parent, another extension, a device name, a repeat, nothing, a folder outside the tool', () => {
    const bad = (change) => mutate((tools) => change(tools.hugin.runtime));
    assert.match(bad((r) => { r.files = ['sub/vcruntime140.dll']; }), /runtime\.files.*sub\/vcruntime140\.dll.*plain/);
    assert.match(bad((r) => { r.files = ['..\vcruntime140.dll']; }), /runtime\.files/);
    assert.match(bad((r) => { r.files = ['..']; }), /runtime\.files/);
    assert.match(bad((r) => { r.files = ['a..b.dll']; }), /runtime\.files/);
    assert.match(bad((r) => { r.files = ['vcruntime140.exe']; }), /runtime\.files.*\.dll/);
    assert.match(bad((r) => { r.files = ['nul.dll']; }), /runtime\.files/);
    assert.match(bad((r) => { r.files = ['msvcp140.dll', 'MSVCP140.DLL']; }), /runtime\.files.*twice/);
    assert.match(bad((r) => { r.files = []; }), /runtime\.files is a non-empty list/);
    assert.match(bad((r) => { r.files = 'vcruntime140.dll'; }), /runtime\.files is a non-empty list/);
    assert.match(bad((r) => { r.into = '../bin'; }), /runtime\.into/);
    assert.match(bad((r) => { r.into = 'C:/bin'; }), /runtime\.into/);
    assert.match(bad((r) => { r.into = ''; }), /runtime\.into/);
  });

  it('wants its note, its name and an https licence page', () => {
    const bad = (change) => mutate((tools) => change(tools.hugin.runtime));
    assert.match(bad((r) => { delete r.note; }), /runtime\.note/);
    assert.match(bad((r) => { delete r.name; }), /runtime\.name/);
    assert.match(bad((r) => { r.licenceUrl = 'http://visualstudio.microsoft.com/license-terms/vs2022-cruntime/'; }), /runtime\.licenceUrl.*not https/);
    assert.match(bad((r) => { delete r.licenceUrl; }), /runtime\.licenceUrl/);
    assert.match(mutate((tools) => { tools.hugin.runtime = 'bin'; }), /runtime is an object/);
  });

  it('keeps the installer form for an installer (msi-admin): a zip or a pip tool that carries one of its own is refused, and so is a borrowing entry on an installer', () => {
    const entry = { into: '.', files: ['vcruntime140.dll'], name: 'x', licenceUrl: 'https://example.org/licence', note: 'x' };
    assert.match(mutate((tools) => { tools.rclone.runtime = entry; }), /rclone\.runtime.*installer form is only for kind msi-admin/);
    assert.match(mutate((tools) => { tools.ascmhl.runtime = entry; }), /ascmhl\.runtime is only for kind msi-admin or a zip that borrows/);
    assert.match(mutate((tools) => { tools.hugin.runtime.fromTool = 'dnglab'; }), /hugin\.runtime: an installer carries its files, it borrows none \(no fromTool\)/);
  });

  it('refuses a runtime entry on a key that is not win32-* whatever the kind (the files are Windows DLLs)', () => {
    const entry = { into: '.', files: ['vcruntime140.dll'], name: 'x', licenceUrl: 'https://example.org/licence', note: 'x' };
    const onLinux = (change) => {
      const m = JSON.parse(JSON.stringify(loadManifest()));
      change(toolsOf(m, 'linux-x64'));
      return manifestProblems(m).join('\n');
    };
    assert.match(onLinux((tools) => { tools.dnglab.runtime = { ...entry, fromTool: 'hugin' }; }), /linux-x64\/dnglab\.runtime is only for a win32 key/);
    assert.match(onLinux((tools) => { tools.hugin.runtime = entry; }), /linux-x64\/hugin\.runtime is only for a win32 key/);
    assert.match(onLinux((tools) => { tools.rclone.runtime = entry; }), /linux-x64\/rclone\.runtime is only for a win32 key/);
    assert.deepEqual(manifestProblems(loadManifest()), [], 'the manifest as it is has none');
  });

  it('keeps the node entry free of one too (it is not a tool and carries or borrows nothing)', () => {
    const m = win();
    nodeOf(m, 'win32-x64').runtime = { into: '.', files: ['vcruntime140.dll'], fromTool: 'hugin', name: 'x', licenceUrl: 'https://example.org/licence', note: 'x' };
    assert.match(manifestProblems(m).join('\n'), /node\.runtime is refused: Node is not a tool/);
  });
});

describe('a tool that borrows a runtime file from another tool (dnglab and the one Hugin carries)', () => {
  const mutate = (change) => {
    const m = win();
    change(toolsOf(m, 'win32-x64'));
    return manifestProblems(m).join('\n');
  };
  const dnglab = () => toolsOf(manifest, 'win32-x64').dnglab;

  it("names vcruntime140.dll, from hugin, which carries that very file in its own entry, and no tool has a knownNeeds any more", () => {
    const { runtime } = dnglab();
    assert.equal(runtime.fromTool, 'hugin');
    assert.equal(runtime.into, '.');
    assert.deepEqual(runtime.files, ['vcruntime140.dll']);
    assert.equal(runtime.name, toolsOf(manifest, 'win32-x64').hugin.runtime.name);
    assert.equal(runtime.licenceUrl, toolsOf(manifest, 'win32-x64').hugin.runtime.licenceUrl);
    assert.match(runtime.note, /dnglab\.exe/);
    assert.ok(toolsOf(manifest, 'win32-x64').hugin.runtime.files.includes('vcruntime140.dll'));
    for (const tool of Object.values(toolsOf(manifest, 'win32-x64'))) assert.equal(tool.knownNeeds, undefined, 'the guard has no acceptance mechanism');
    assert.doesNotMatch(readFileSync(path.join(import.meta.dirname, 'tools-manifest.json'), 'utf8'), /knownNeeds/);
    assert.deepEqual(manifestProblems(manifest), []);
  });

  it('refuses an unknown tool, itself, a tool of another platform, a file the source does not list, and a chain', () => {
    const bad = (change) => mutate((tools) => change(tools.dnglab.runtime, tools));
    assert.match(bad((r) => { r.fromTool = 'nothing'; }), /dnglab\.runtime\.fromTool "nothing" is no tool of win32-x64/);
    assert.match(bad((r) => { r.fromTool = 'dnglab'; }), /dnglab\.runtime\.fromTool is another tool, not dnglab itself/);
    assert.match(bad((r) => { r.fromTool = 'node'; }), /dnglab\.runtime\.fromTool "node" is no tool of win32-x64/);
    assert.match(bad((r) => { r.files = ['vcruntime140.dll', 'zlib1.dll']; }), /dnglab\.runtime\.files: hugin's runtime does not list zlib1\.dll/);
    assert.equal(bad((r) => { r.files = ['VCRUNTIME140.DLL']; }), '', 'any case of a listed file is the same file');
    assert.match(bad((r, tools) => { tools.rclone.runtime = { into: '.', files: ['vcruntime140.dll'], fromTool: 'dnglab', name: 'x', licenceUrl: 'https://example.org/licence', note: 'x' }; r.fromTool = 'rclone'; }), /dnglab\.runtime\.fromTool "rclone" borrows itself: a chain/);
  });

  it('refuses a borrowing entry whose source is a zip or has no runtime, and one with a missing note, name or licence page, a bad file name or folder', () => {
    const bad = (change) => mutate((tools) => change(tools.dnglab.runtime, tools));
    assert.match(bad((r, tools) => { delete tools.hugin.runtime; }), /dnglab\.runtime\.fromTool "hugin" carries no runtime/);
    assert.match(bad((r) => { r.fromTool = 'restic'; }), /dnglab\.runtime\.fromTool "restic" carries no runtime/);
    assert.match(bad((r) => { delete r.note; }), /dnglab\.runtime\.note/);
    assert.match(bad((r) => { r.licenceUrl = 'http://example.org/x'; }), /dnglab\.runtime\.licenceUrl.*not https/);
    assert.match(bad((r) => { r.files = ['../vcruntime140.dll']; }), /dnglab\.runtime\.files.*plain/);
    assert.match(bad((r) => { r.into = '../x'; }), /dnglab\.runtime\.into/);
    assert.match(bad((r) => { r.files = []; }), /dnglab\.runtime\.files is a non-empty list/);
  });
});

describe('names Windows treats as devices, and lengths', () => {
  it('safeRelative refuses COM and LPT with a superscript digit, as it refuses the ASCII ones, and a segment of more than 255 characters', () => {
    for (const name of ['COM1', 'com\u00b9', 'COM\u00b2.txt', 'LPT\u00b3', 'bin/COM\u00b9']) assert.equal(safeRelative(name), false, name);
    assert.equal(safeRelative('a'.repeat(255)), true);
    assert.equal(safeRelative('a'.repeat(256)), false);
    assert.equal(safeRelative(`bin/${'b'.repeat(256)}`), false);
    assert.equal(safeRelative('COM\u2074'), true, 'only the three Windows names the superscripts of COM and LPT');
  });

  it('runtimeFileName takes no name of more than 255 characters, a device name or a superscript device name', () => {
    assert.equal(runtimeFileName('vcruntime140.dll'), true);
    assert.equal(runtimeFileName(`${'a'.repeat(251)}.dll`), true);
    assert.equal(runtimeFileName(`${'a'.repeat(252)}.dll`), false);
    assert.equal(runtimeFileName('nul.dll'), false);
    assert.equal(runtimeFileName('com1.dll'), false);
  });
});

describe('the sets of Ubuntu packages: two snapshot hosts for the parts of a set, one at a time, and the environment of a run', () => {
  /** The real manifest, with its Linux Hugin set (Ubuntu's packages) and the settings of its run, for a test to break. */
  const problemsAfter = (change) => {
    const m = win();
    change(m.platforms['linux-x64'].tools.hugin, m);
    return manifestProblems(m).join('\n');
  };
  /** Moves a part from the host its URL is on to `host`. */
  const onHost = (part, host) => (part.url = part.url.replace(new URL(part.url).hostname, host));
  /** The opening of a placeholder and the placeholder of the tool's folder, spelled in two pieces so that no plain string looks like a forgotten template. */
  const OPEN = '$' + '{';
  const DIR = `${OPEN}dir}`;

  it('names the two hosts, in this order, and allows both for the download and for a redirect', () => {
    assert.deepEqual(SNAPSHOT_HOSTS, ['snapshot.debian.org', 'snapshot.ubuntu.com']);
    for (const host of SNAPSHOT_HOSTS) {
      assert.ok(manifest.allowedHosts.includes(host), `allowedHosts has ${host}`);
      assert.ok(manifest.redirectHosts.includes(host), `redirectHosts has ${host}`);
    }
  });

  it('accepts the parts of a set from either host, and a set whose parts are all on the one host', () => {
    assert.deepEqual(manifestProblems(manifest), [], "the manifest as it is: Ubuntu's host");
    assert.equal(problemsAfter((hugin) => hugin.parts.forEach((p) => onHost(p, 'snapshot.debian.org'))), '');
  });

  it('refuses a part on a third host, naming the two it may come from, even when the host is allowed for downloads', () => {
    const text = problemsAfter((hugin, m) => {
      m.allowedHosts.push('example.org');
      hugin.parts[3].url = 'https://example.org/archive/debian/pool/x.deb';
    });
    assert.match(text, /parts\[3\]\.url: a package comes from snapshot\.debian\.org or snapshot\.ubuntu\.com only/);
  });

  it('refuses a set whose parts name both hosts, naming both once for the set', () => {
    const text = problemsAfter((hugin) => onHost(hugin.parts[10], 'snapshot.debian.org'));
    assert.match(text, /hugin: the parts come from both snapshot\.debian\.org and snapshot\.ubuntu\.com: a set takes all its packages from one snapshot/);
    assert.equal(text.split('come from both').length, 2, 'said once for the set, not once per part');
    assert.match(problemsAfter((hugin) => onHost(hugin.parts[0], 'snapshot.debian.org')), /come from both/);
  });

  it('refuses the Ubuntu host when it is off the allow-list, as it refuses any host that is', () => {
    const text = problemsAfter((_, m) => {
      m.allowedHosts = m.allowedHosts.filter((h) => h !== 'snapshot.ubuntu.com');
    });
    assert.match(text, /host snapshot\.ubuntu\.com is not on the allow-list/);
  });

  describe('run.env', () => {
    const envOf = (env) => problemsAfter((hugin) => (hugin.run.env = env));

    it("takes names to strings, with the tool's folder as the one placeholder, and an empty object", () => {
      assert.equal(envOf({ LANG: 'C', PERL5LIB: `${DIR}/usr/share/perl5:${DIR}/usr/lib/perl5`, GCONV_PATH: DIR, A1_B2: 'x' }), '');
      assert.equal(envOf({}), '');
      assert.equal(envOf({ EMPTY: '' }), '');
    });

    it('refuses what is not an object of names to strings', () => {
      for (const env of [[], null, 'LANG=C', 7, [['LANG', 'C']]]) assert.match(envOf(env), /hugin\.run\.env is an object of names to strings/, JSON.stringify(env));
      for (const value of [1, null, true, ['C'], { x: 1 }]) assert.match(envOf({ LANG: value }), /hugin\.run\.env\.LANG is a string/, JSON.stringify(value));
    });

    it('refuses a name that is not upper-case letters, digits and underscores starting with a letter', () => {
      for (const name of ['lang', 'Lang', '1LANG', '_LANG', 'LA-NG', 'LA NG', 'LANG=', '', 'L\u00c4NG']) assert.match(envOf({ [name]: 'C' }), /hugin\.run\.env: .* is not a variable name/, JSON.stringify(name));
    });

    it("refuses PATH, LD_LIBRARY_PATH and every LD_ name: the set's two lists are how a tool says those", () => {
      for (const name of ['PATH', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'LD_AUDIT', 'LD_BIND_NOW', 'LD_']) assert.match(envOf({ [name]: 'x' }), new RegExp(`hugin\\.run\\.env: ${name} is set by the set's lists or never allowed`), name);
      assert.equal(envOf({ LDFLAGS: 'x', OLD_PATH: 'x', PATHEXT: 'x' }), '', 'a name that only starts like one is fine');
    });

    it("refuses any placeholder but the tool's folder: another name, a bare opener, an unclosed one", () => {
      for (const value of [`${DIR}/x:${OPEN}other}`, `${OPEN}HOME}/x`, `${OPEN}}`, `${OPEN}dir`, `${DIR}${OPEN}`, `${OPEN}dirx}`, `${OPEN}DIR}`, `${OPEN} dir }`]) {
        assert.match(envOf({ LANG: value }), /hugin\.run\.env\.LANG: .* may carry \$\{dir\} and no other \$\{\.\.\.\}/, JSON.stringify(value));
      }
      assert.equal(envOf({ A: '$HOME', B: `${DIR}${DIR}/x`, C: '$' }), '', 'a dollar sign alone, and the placeholder twice, are fine');
    });

    it('refuses a value with a NUL (an environment cannot hold one)', () => {
      assert.match(envOf({ LANG: 'C\u0000x' }), /hugin\.run\.env\.LANG: .* NUL/);
    });

    it('counts its entries with the two lists toward the 32 the worker reads', () => {
      const names = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`V${i}`, 'x']));
      const used = (h) => h.run.libraryPath.length + h.run.path.length;
      assert.equal(problemsAfter((h) => (h.run.env = names(32 - used(h)))), '');
      assert.match(problemsAfter((h) => (h.run.env = names(33 - used(h)))), /hugin\.run: .* 33 entries, more than 32/);
    });

    it('does not stand in for the two lists: a set with an env and no lists is still refused', () => {
      const text = problemsAfter((hugin) => {
        hugin.run = { env: { LANG: 'C' } };
      });
      assert.match(text, /hugin\.run\.libraryPath is a non-empty list/);
      assert.match(text, /hugin\.run\.path is a non-empty list/);
    });

    it('leaves a set without env as it was: nothing is asked for it', () => {
      assert.equal(problemsAfter((hugin) => delete hugin.run.env), '');
    });
  });
});

describe('a set whose run is not an object gives sentences and never throws', () => {
  const problemsWith = (run) => {
    const m = win();
    m.platforms['linux-x64'].tools.hugin.run = run;
    return manifestProblems(m);
  };
  const absent = () => {
    const m = win();
    delete m.platforms['linux-x64'].tools.hugin.run;
    return manifestProblems(m);
  };

  it('gives a null run the very sentences an absent run gives', () => {
    const sentences = problemsWith(null);
    assert.ok(sentences.length > 0);
    assert.deepEqual(sentences, absent());
    assert.match(sentences.join('\n'), /hugin\.run says the library path and the PATH entries of the set/);
  });

  it('gives a run that is a string, a number, a list or true one sentence: it is an object', () => {
    for (const run of ['x', 7, [], ['usr/bin'], true]) {
      const sentences = problemsWith(run);
      assert.equal(sentences.length, 1, JSON.stringify(run));
      assert.match(sentences[0], /hugin\.run is an object with libraryPath, path and env/, JSON.stringify(run));
    }
  });
});

describe('the licence text of every shipped program (licenceFiles)', () => {
  const KEYS = ['win32-x64', 'linux-x64', 'linux-arm64'];
  const FFMPEG = 'https://github.com/FFmpeg/FFmpeg/raw/946fcce07b6dcd0331c8cc609192aeff5e1924f8';
  /** The texts the fetch downloads, each as the manifest pins it (the date they were read is the same for all). */
  const TEXTS = {
    rclone: { url: 'https://github.com/rclone/rclone/raw/v1.75.2/COPYING', sha256: '8cd2e9e750b90a04b7d82dbbca3930c696ae0309d7c10464f90a44f45754cd04', size: 1095, to: 'COPYING', readOn: '2026-12-29' },
    restic: { url: 'https://github.com/restic/restic/raw/v0.19.1/LICENSE', sha256: '6f08a01a9fab5b24e139a09f15cc24a73087c7bc09e3bacf099fdf2d767bf897', size: 1345, to: 'LICENSE', readOn: '2026-12-29' },
    dnglab: { url: 'https://github.com/dnglab/dnglab/raw/v0.8.0/LICENSE', sha256: '20c17d8b8c48a600800dfd14f95d5cb9ff47066a9641ddeab48dc54aec96e331', size: 26526, to: 'LICENSE', readOn: '2026-12-29' },
    gpl: { url: `${FFMPEG}/COPYING.GPLv3`, sha256: '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903', size: 35147, to: 'COPYING.GPLv3', readOn: '2026-12-29' },
    md: { url: `${FFMPEG}/LICENSE.md`, sha256: '2e1d16c72fd74e12063776371da757322f8b77589386532f4fd8634bde7de1af', size: 4346, to: 'LICENSE.md', readOn: '2026-12-29' },
  };
  const COMMON = 'usr/share/common-licenses';
  /** The problems of the manifest after `change(tools, manifest)` has broken the tools of `key`. */
  const after = (key, change) => {
    const m = win();
    change(toolsOf(m, key), m);
    return manifestProblems(m).join('\n');
  };

  it('is a megabyte at most for one text, and the real manifest has no problem', () => {
    assert.equal(LICENCE_MAX_BYTES, 1_048_576);
    assert.deepEqual(manifestProblems(manifest), []);
  });

  it('gives every shipped tool of the three platforms its licence text: a list for a tool, the packages\' copyright files and the common texts for a set, and none for a tool that is not shipped', () => {
    let shipped = 0;
    for (const key of KEYS) {
      for (const [name, tool] of Object.entries(toolsOf(manifest, key))) {
        if (tool.ships !== true) {
          assert.equal(tool.licenceFiles, undefined, `${key}/${name} is not shipped and needs no text`);
          continue;
        }
        shipped += 1;
        if (tool.kind === 'deb-set') {
          assert.equal(tool.licenceFiles, undefined, `${key}/${name}: a set has no licenceFiles`);
          assert.equal(tool.keepCopyright, true, `${key}/${name} keeps its copyright files`);
          assert.ok(tool.parts.some((p) => p.keep?.includes(COMMON)), `${key}/${name} has a part that keeps ${COMMON}`);
        } else {
          assert.ok(Array.isArray(tool.licenceFiles) && tool.licenceFiles.length > 0, `${key}/${name} has licenceFiles`);
        }
      }
    }
    assert.equal(shipped, 5 + 7 + 7, 'five shipped tools on Windows, seven on each Linux key');
    assert.equal(toolsOf(manifest, 'win32-x64').ascmhl.ships, false);
  });

  it('names Windows ffmpeg\'s two texts (FFmpeg\'s, at the commit the entry\'s sourceUrl names), rclone\'s, restic\'s and dnglab\'s, and keeps Hugin\'s own two', () => {
    const tools = toolsOf(manifest, 'win32-x64');
    assert.deepEqual(tools.ffmpeg.licenceFiles, [TEXTS.gpl, TEXTS.md]);
    assert.ok(tools.ffmpeg.sourceUrl.endsWith('/commit/946fcce07b'), 'the texts are read at the commit the source link names');
    assert.ok(TEXTS.gpl.url.includes('/raw/946fcce07b'), 'the commit in the URL starts with the short one in sourceUrl');
    assert.deepEqual(tools.rclone.licenceFiles, [TEXTS.rclone]);
    assert.deepEqual(tools.restic.licenceFiles, [TEXTS.restic]);
    assert.deepEqual(tools.dnglab.licenceFiles, [TEXTS.dnglab]);
    assert.deepEqual(tools.hugin.licenceFiles, [{ kept: 'doc/hugin/COPYING.txt' }, { kept: 'doc/panotools/COPYING' }]);
    assert.equal(tools.ascmhl.licenceFiles, undefined);
  });

  it('has no text for Node, whose own licence the entry keeps with its program', () => {
    for (const key of KEYS) {
      assert.equal(nodeOf(manifest, key).licenceFiles, undefined, key);
      assert.ok(nodeOf(manifest, key).files.some((f) => f.to === 'LICENSE'), key);
    }
  });

  it('says in the top-level note that a version bump re-reads the licence texts with the programs, and in the Windows ffmpeg note why its texts are FFmpeg\'s', () => {
    assert.match(manifest.note, /A version bump re-reads the licence texts with the programs: each text's URL names its version or commit, so a bump reads each text again at its new URL and checks its sha256 and size again; they change only when the text does\./);
    const { builtByNote } = toolsOf(manifest, 'win32-x64').ffmpeg;
    assert.match(builtByNote, /Its two licence texts are FFmpeg's, at the commit its sourceUrl names, because the zip's own licence file is not known here\./);
  });

  describe('refuses a list that breaks a rule (each rule has its mutation, each its sentence)', () => {
    const text = (change) => after('win32-x64', (tools) => change(tools.rclone.licenceFiles[0], tools.rclone, tools));

    it('an http URL, a host off the list, a URL that is none, and credentials', () => {
      assert.match(text((e) => (e.url = e.url.replace('https:', 'http:'))), /win32-x64\/rclone\.licenceFiles\[0\]\.url: http:\/\/github\.com\/.* is not https/);
      assert.match(text((e) => (e.url = 'https://example.org/COPYING')), /win32-x64\/rclone\.licenceFiles\[0\]\.url: host example\.org is not on the allow-list/);
      assert.match(text((e) => (e.url = 'https://raw.githubusercontent.com/rclone/rclone/v1.75.2/COPYING')), /host raw\.githubusercontent\.com is not on the allow-list/);
      assert.match(text((e) => delete e.url), /rclone\.licenceFiles\[0\]\.url: undefined is not a URL/);
      assert.match(text((e) => (e.url = 'https://user:pw@github.com/rclone/rclone/raw/v1.75.2/COPYING')), /carries credentials/);
    });

    it('a sha256 that is not 64 lower-case hex digits', () => {
      for (const bad of ['ABC', TEXTS.rclone.sha256.toUpperCase(), TEXTS.rclone.sha256.slice(1), undefined]) {
        assert.match(text((e) => (e.sha256 = bad)), /rclone\.licenceFiles\[0\]\.sha256 is not 64 lower-case hex digits/, String(bad));
      }
    });

    it('a size that is not a positive whole number, and one above LICENCE_MAX_BYTES', () => {
      assert.match(text((e) => (e.size = LICENCE_MAX_BYTES + 1)), /rclone\.licenceFiles\[0\]\.size 1048577 is above the most a licence text may be \(1048576 bytes\)/);
      assert.equal(text((e) => (e.size = LICENCE_MAX_BYTES)), '', 'exactly the most is allowed');
      for (const bad of [0, -5, 1.5, '1095', null, undefined]) assert.match(text((e) => (e.size = bad)), /rclone\.licenceFiles\[0\]\.size is a positive whole number of bytes/, String(bad));
    });

    it('a readOn that is not a date', () => {
      for (const bad of ['yesterday', '2026-12-29T00:00:00Z', undefined]) assert.match(text((e) => (e.readOn = bad)), /rclone\.licenceFiles\[0\]\.readOn is a date \(YYYY-MM-DD\)/, String(bad));
    });

    it('two downloaded texts of one tool with one file name in different folders, letter case aside (--from would read one file for both), and not the same name in another tool or a kept file', () => {
      const same = after('win32-x64', (tools) => tools.ffmpeg.licenceFiles.push({ ...TEXTS.md, to: 'doc/LICENSE.md' }));
      assert.match(same, /ffmpeg\.licenceFiles\[2\]\.to "doc\/LICENSE\.md" has the file name "LICENSE\.md", as licenceFiles\[1\]\.to "LICENSE\.md" has, letter case aside: --from reads each text as <tool>-<file name>, so the two would read one file/);
      assert.match(after('win32-x64', (tools) => tools.ffmpeg.licenceFiles.push({ ...TEXTS.md, to: 'doc/license.MD' })), /ffmpeg\.licenceFiles\[2\]\.to "doc\/license\.MD" has the file name "license\.MD"/);
      assert.equal(after('win32-x64', (tools) => tools.ffmpeg.licenceFiles.push({ ...TEXTS.md, to: 'doc/OTHER.md' })), '', 'two names are two files');
      assert.doesNotMatch(after('win32-x64', (tools) => tools.ffmpeg.licenceFiles.push({ ...TEXTS.md, to: 'LICENSE.md' })), /has the file name/, 'the same path is the other check\'s sentence');
      assert.equal(after('win32-x64', (tools) => { tools.hugin.licenceFiles = [{ kept: 'doc/hugin/COPYING.txt' }, { kept: 'doc/panotools/COPYING.txt' }]; }), '', 'kept files are not read from --from');
    });

    it('an unsafe to, one that is a kept file\'s, the program a bz2 tool unpacks, another text\'s, or a kept path', () => {
      for (const bad of ['../COPYING', '/COPYING', 'C:/COPYING', 'a\\COPYING', 'a//b', '', undefined, 7]) {
        assert.match(text((e) => (e.to = bad)), /rclone\.licenceFiles\[0\]\.to .* is not a safe relative path/, String(bad));
      }
      assert.match(text((e) => (e.to = 'rclone.exe')), /rclone\.licenceFiles\[0\]\.to "rclone\.exe" is the path of a file the tool keeps/);
      assert.match(after('linux-x64', (tools) => (tools.restic.licenceFiles[0].to = 'restic')), /linux-x64\/restic\.licenceFiles\[0\]\.to "restic" is the program the tool unpacks/);
      assert.match(after('win32-x64', (tools) => tools.ffmpeg.licenceFiles.push({ ...TEXTS.md, to: 'COPYING.GPLv3' })), /ffmpeg\.licenceFiles\[2\]\.to "COPYING\.GPLv3" is the path of another entry/);
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc/hugin/COPYING.txt' }, { ...TEXTS.md, to: 'doc/hugin/COPYING.txt' }])), /hugin\.licenceFiles\[1\]\.to "doc\/hugin\/COPYING\.txt" is the path of another entry/);
    });

    it('an entry that is both a download and a kept file, one that is neither, one that carries a field no entry has, and one that is no object', () => {
      assert.match(text((e) => (e.kept = 'rclone.exe')), /rclone\.licenceFiles\[0\]: an entry is a download \(url, sha256, size, to and readOn\) or a kept file \(kept alone\), not both/);
      assert.match(after('win32-x64', (tools) => (tools.rclone.licenceFiles = [{ kept: 'rclone.exe', to: 'COPYING' }])), /rclone\.licenceFiles\[0\]: an entry is a download .* or a kept file .*, not both/);
      assert.match(text((e) => (e.licence = 'MIT')), /rclone\.licenceFiles\[0\]: licence is no field of a licence entry/);
      assert.match(after('win32-x64', (tools) => (tools.rclone.licenceFiles = [{}])), /rclone\.licenceFiles\[0\]\.url: undefined is not a URL/);
      for (const bad of [null, 'COPYING', 7, ['COPYING']]) assert.match(after('win32-x64', (tools) => (tools.rclone.licenceFiles = [bad])), /rclone\.licenceFiles\[0\] is an object/, JSON.stringify(bad));
    });

    it('a kept path that is no file the tool keeps, one that is not safe, a second one, and a kept path on a tool that keeps nothing', () => {
      assert.match(text((_, rclone) => (rclone.licenceFiles = [{ kept: 'COPYING' }])), /rclone\.licenceFiles\[0\]\.kept "COPYING" is none of the files the tool keeps \(rclone\.exe\)/);
      assert.equal(text((_, rclone) => (rclone.licenceFiles = [{ kept: 'rclone.exe' }])), '', 'a file the tool keeps is one it may keep as its text');
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: '../COPYING.txt' }])), /hugin\.licenceFiles\[0\]\.kept "\.\.\/COPYING\.txt" is not a safe relative path/);
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'a\\b' }])), /hugin\.licenceFiles\[0\]\.kept .* is not a safe relative path/);
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc/hugin/COPYING.txt' }, { kept: 'doc/hugin/COPYING.txt' }])), /hugin\.licenceFiles\[1\]\.kept "doc\/hugin\/COPYING\.txt" is named twice/);
      assert.match(after('win32-x64', (tools) => (tools.ascmhl.licenceFiles = [{ kept: 'LICENSE' }])), /ascmhl\.licenceFiles\[0\]\.kept "LICENSE": the tool keeps no files/);
      assert.equal(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'any/where/at-all.txt' }])), '', 'the fetch checks a path in a whole kept folder');
    });

    it('a bz2 tool, which unpacks one program, cannot keep a text', () => {
      assert.match(after('linux-x64', (tools) => (tools.restic.licenceFiles = [{ kept: 'restic' }])), /linux-x64\/restic\.licenceFiles\[0\]\.kept "restic": a bz2 tool unpacks one program and keeps no other file/);
      assert.match(after('linux-arm64', (tools) => (tools.restic.licenceFiles = [{ kept: 'LICENSE' }])), /linux-arm64\/restic\.licenceFiles\[0\]\.kept .*: a bz2 tool unpacks one program/);
    });

    it('a shipped tool with no licenceFiles, and a list that is empty or no list', () => {
      for (const key of KEYS) {
        assert.match(after(key, (tools) => delete tools.rclone.licenceFiles), new RegExp(`${key}/rclone ships with no licence text: give it licenceFiles \\(a text it downloads, or one its folder keeps\\)`), key);
      }
      assert.match(after('win32-x64', (tools) => delete tools.hugin.licenceFiles), /win32-x64\/hugin ships with no licence text/);
      assert.match(after('win32-x64', (tools) => (tools.rclone.licenceFiles = [])), /win32-x64\/rclone\.licenceFiles is a non-empty list/);
      assert.match(after('win32-x64', (tools) => (tools.rclone.licenceFiles = 'COPYING')), /win32-x64\/rclone\.licenceFiles is a non-empty list/);
      assert.match(after('win32-x64', (tools) => (tools.rclone.licenceFiles = { kept: 'rclone.exe' })), /win32-x64\/rclone\.licenceFiles is a non-empty list/);
      assert.equal(after('win32-x64', (tools) => delete tools.ascmhl.licenceFiles), '', 'a tool that is not shipped needs none');
      assert.match(after('win32-x64', (tools) => (tools.ascmhl.licenceFiles = [])), /ascmhl\.licenceFiles is a non-empty list/);
    });

    it('a text twice at one path, and Node with a list of its own', () => {
      assert.match(after('win32-x64', (tools) => tools.rclone.licenceFiles.push({ ...TEXTS.md, to: 'COPYING' })), /rclone\.licenceFiles\[1\]\.to "COPYING" is the path of another entry/);
      assert.match(after('win32-x64', (_, m) => (nodeOf(m, 'win32-x64').licenceFiles = [TEXTS.rclone])), /win32-x64\/node\.licenceFiles is refused: Node keeps its own LICENSE with its program/);
      assert.match(after('linux-arm64', (_, m) => (nodeOf(m, 'linux-arm64').licenceFiles = [{ kept: 'LICENSE' }])), /linux-arm64\/node\.licenceFiles is refused/);
    });

    it('a download or a kept path named like the marker at the top of the tool folder, in any letter case; the same name in a subfolder is allowed', () => {
      const MARKER_SENTENCE = (field) => new RegExp(`${field} names the marker \\(\\.aim-tool\\.json\\), which the fetch writes last to say the tool is complete: give the text another name`);
      for (const name of [MARKER, '.AIM-TOOL.JSON', '.Aim-Tool.Json']) {
        assert.match(text((e) => (e.to = name)), MARKER_SENTENCE('win32-x64/rclone\\.licenceFiles\\[0\\]\\.to'), name);
        assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: name }])), MARKER_SENTENCE('win32-x64/hugin\\.licenceFiles\\[0\\]\\.kept'), name);
        assert.match(after('win32-x64', (tools) => (tools.restic.licenceFiles = [{ kept: name }])), MARKER_SENTENCE('win32-x64/restic\\.licenceFiles\\[0\\]\\.kept'), name);
      }
      for (const name of [`share/${MARKER}`, `doc/${MARKER.toUpperCase()}`, `${MARKER}.txt`, `x${MARKER}`]) {
        assert.equal(text((e) => (e.to = name)), '', name);
        assert.equal(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: name }])), '', name);
      }
    });

    it('paths compared as Windows compares them: twins in another letter case, whether two texts, a text and a kept file, a bz2 tool\'s program or a kept text', () => {
      assert.match(after('win32-x64', (tools) => tools.rclone.licenceFiles.push({ ...TEXTS.md, to: 'copying' })), /rclone\.licenceFiles\[1\]\.to "copying" is the same file as another licence text "COPYING", letter case aside: on Windows LICENSE and license are one file/);
      assert.match(text((e) => (e.to = 'RCLONE.EXE')), /rclone\.licenceFiles\[0\]\.to "RCLONE\.EXE" is the path of a file the tool keeps \(files\[\]\.to\), letter case aside \(on Windows LICENSE and license are one file\)/);
      assert.match(after('linux-x64', (tools) => (tools.restic.licenceFiles[0].to = 'Restic')), /linux-x64\/restic\.licenceFiles\[0\]\.to "Restic" is the program the tool unpacks \(output\), letter case aside/);
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc/hugin/COPYING.txt' }, { ...TEXTS.md, to: 'DOC/hugin/copying.txt' }])), /hugin\.licenceFiles\[1\]\.to "DOC\/hugin\/copying\.txt" is the same file as another licence text "doc\/hugin\/COPYING\.txt"/);
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ ...TEXTS.md, to: 'COPYING' }, { kept: 'copying' }])), /hugin\.licenceFiles\[1\]\.kept "copying" is the same file as another licence text "COPYING"/);
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc/a' }, { kept: 'DOC/A' }])), /hugin\.licenceFiles\[1\]\.kept "DOC\/A" is the same file as another licence text "doc\/a"/);
      assert.equal(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc/a' }, { kept: 'doc/b' }])), '', 'two names that differ are two files');
    });

    it('a folder above another licence path: a file cannot also be a folder (either order, any letter case)', () => {
      const FOLDER = /is a folder above or inside another licence text "[^"]+": a file cannot also be a folder/;
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc' }, { kept: 'doc/COPYING' }])), new RegExp(`hugin\\.licenceFiles\\[1\\]\\.kept "doc/COPYING" ${FOLDER.source}`));
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc/COPYING' }, { kept: 'doc' }])), new RegExp(`hugin\\.licenceFiles\\[1\\]\\.kept "doc" ${FOLDER.source}`));
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc/hugin/COPYING.txt' }, { ...TEXTS.md, to: 'DOC' }])), new RegExp(`hugin\\.licenceFiles\\[1\\]\\.to "DOC" ${FOLDER.source}`));
      assert.match(after('win32-x64', (tools) => (tools.ffmpeg.licenceFiles = [{ ...TEXTS.gpl, to: 'legal' }, { ...TEXTS.md, to: 'LEGAL/LICENSE.md' }])), new RegExp(`ffmpeg\\.licenceFiles\\[1\\]\\.to "LEGAL/LICENSE\\.md" ${FOLDER.source}`));
      assert.equal(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ kept: 'doc' }, { kept: 'docs/COPYING' }])), '', 'a name that only starts like a folder is another name');
    });

    it('a text that lands where the tool\'s runtime places a file, in any letter case', () => {
      const RUNTIME = /licenceFiles\[0\]\.to "[^"]+" is a file the tool's runtime places \(runtime\.into with runtime\.files\)/;
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ ...TEXTS.md, to: 'bin/vcruntime140.dll' }])), /hugin\.licenceFiles\[0\]\.to "bin\/vcruntime140\.dll" is a file the tool's runtime places \(runtime\.into with runtime\.files\)$/m);
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ ...TEXTS.md, to: 'BIN/VCRUNTIME140.DLL' }])), /hugin\.licenceFiles\[0\]\.to "BIN\/VCRUNTIME140\.DLL" is a file the tool's runtime places \(runtime\.into with runtime\.files\), letter case aside/);
      assert.match(after('win32-x64', (tools) => (tools.dnglab.licenceFiles[0].to = 'VCRuntime140.dll')), RUNTIME, 'a runtime into the folder top');
      assert.equal(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ ...TEXTS.md, to: 'bin/other.dll' }])), '');
      assert.equal(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ ...TEXTS.md, to: 'vcruntime140.dll' }])), '', 'the file is placed in bin, not at the top');
    });

    it('a text is no folder above or inside a file the tool places: the sentence names what it meets (the kept file, the program\'s file, the runtime file)', () => {
      const MEETS = (what, path) => `is a folder above or inside ${what} "${path}": a file cannot also be a folder`;
      const folder = (name, rest) => new RegExp(`licenceFiles\\[0\\]\\.to "${name}" ${rest.replaceAll('.', '\\.')}`);
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ ...TEXTS.md, to: 'bin' }])), folder('bin', MEETS('the runtime file', 'bin/vcruntime140.dll')));
      assert.match(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ ...TEXTS.md, to: 'BIN/vcruntime140.dll/x' }])), folder('BIN/vcruntime140\\.dll/x', MEETS('the runtime file', 'bin/vcruntime140.dll')));
      assert.match(after('win32-x64', (tools) => (tools.ffmpeg.licenceFiles = [{ ...TEXTS.md, to: 'bin' }])), folder('bin', MEETS('the kept file', 'bin/ffmpeg.exe')), 'above a kept file');
      assert.match(after('win32-x64', (tools) => (tools.rclone.licenceFiles = [{ ...TEXTS.rclone, to: 'rclone.exe/COPYING' }])), folder('rclone\\.exe/COPYING', MEETS('the kept file', 'rclone.exe')), 'inside a kept file');
      assert.match(after('linux-x64', (tools) => (tools.restic.licenceFiles = [{ ...TEXTS.restic, to: 'restic/LICENSE' }])), folder('restic/LICENSE', MEETS("the program's file", 'restic')), 'inside the program a bz2 tool unpacks');
      assert.match(after('win32-x64', (tools) => (tools.dnglab.licenceFiles = [{ ...TEXTS.dnglab, to: 'vcruntime140.dll/LICENSE' }])), folder('vcruntime140\\.dll/LICENSE', MEETS('the runtime file', 'vcruntime140.dll')), 'inside a runtime file at the folder top');
      assert.match(after('win32-x64', (tools) => tools.ffmpeg.licenceFiles.push({ ...TEXTS.md, to: 'copying.gplv3' })), /licenceFiles\[2\]\.to "copying\.gplv3" is the same file as another licence text "COPYING\.GPLv3", letter case aside/);
      assert.equal(after('win32-x64', (tools) => (tools.rclone.licenceFiles = [{ ...TEXTS.rclone, to: 'rclone.exe.txt' }])), '', 'a name that only starts like a kept file');
      assert.equal(after('win32-x64', (tools) => (tools.hugin.licenceFiles = [{ ...TEXTS.md, to: 'binary/COPYING' }])), '', 'a name that only starts like a runtime folder');
    });

    it('gives a sentence and never throws for a files entry or a part that is not an object, whatever the kind of the tool', () => {
      for (const bad of [null, 'x', 5, ['x'], undefined]) {
        for (const [key, name, list] of [['win32-x64', 'rclone', 'files'], ['linux-x64', 'ffmpeg', 'files'], ['linux-x64', 'dnglab', 'files'], ['linux-x64', 'hugin', 'parts'], ['linux-x64', 'gphoto2', 'parts']]) {
          let problems;
          assert.doesNotThrow(() => (problems = after(key, (tools) => (tools[name][list][1] = bad))), `${key}/${name}.${list}[1] = ${String(bad)}`);
          assert.match(problems, new RegExp(`${key}/${name}\\.${list}\\[1\\] is not an object`), `${key}/${name}.${list}[1] = ${String(bad)}`);
        }
      }
      for (const [list, name] of [['files', 'rclone'], ['parts', 'hugin']]) {
        const problems = after(name === 'hugin' ? 'linux-x64' : 'win32-x64', (tools) => {
          tools[name][list] = [null, null];
        });
        assert.match(problems, new RegExp(`${name}\\.${list}\\[0\\] is not an object`));
        assert.match(problems, new RegExp(`${name}\\.${list}\\[1\\] is not an object`));
      }
      assert.doesNotThrow(() => after('linux-x64', (tools) => {
        tools.hugin.parts = tools.hugin.parts.map(() => null);
      }));
    });

    it('gives sentences and never throws when a files entry has no string to (the kept-file lists the licence checks read)', () => {
      for (const bad of [undefined, 5, null, ['COPYING'], {}]) {
        let problems;
        assert.doesNotThrow(() => (problems = after('win32-x64', (tools) => {
          if (bad === undefined) delete tools.rclone.files[0].to;
          else tools.rclone.files[0].to = bad;
        })), String(bad));
        assert.match(problems, /rclone\.files\[0\]: to .* is not a safe relative path/, String(bad));
        assert.doesNotThrow(() => after('win32-x64', (tools) => {
          tools.rclone.files[0].to = bad;
          tools.rclone.licenceFiles = [{ kept: 'rclone.exe' }];
        }), `a kept path, ${String(bad)}`);
      }
      assert.doesNotThrow(() => after('win32-x64', (tools) => (tools.rclone.runtime = { into: 5, files: [7, null, 'x.dll'] })));
    });

    it('a text with the same URL in two tools is no problem: each tool says its own', () => {
      assert.equal(after('win32-x64', (tools) => (tools.restic.licenceFiles = [{ ...TEXTS.rclone, to: 'LICENSE' }])), '');
    });
  });
});

describe('a platform, its tools and a tool that are not objects give sentences and never throw', () => {
  const problemsAfter = (change) => {
    const m = win();
    change(m);
    return manifestProblems(m);
  };

  it('a platform entry that is not an object, on any key', () => {
    for (const bad of [null, 'x', 5, ['x'], true]) {
      let problems;
      assert.doesNotThrow(() => (problems = problemsAfter((m) => (m.platforms['linux-x64'] = bad))), JSON.stringify(bad));
      assert.deepEqual(problems, ['linux-x64 is not an object (its node and its tools)'], JSON.stringify(bad));
    }
  });

  it('a tools map that is not an object, and a tool of the map that is not', () => {
    for (const bad of [null, 'x', 5, ['x'], true]) {
      let problems;
      assert.doesNotThrow(() => (problems = problemsAfter((m) => (m.platforms['win32-x64'].tools = bad))), JSON.stringify(bad));
      assert.deepEqual(problems, ['win32-x64.tools is not an object (tool names to their entries)'], JSON.stringify(bad));
      assert.doesNotThrow(() => (problems = problemsAfter((m) => (m.platforms['linux-arm64'].tools.rclone = bad))), JSON.stringify(bad));
      assert.deepEqual(problems, ['linux-arm64.tools.rclone is not an object'], JSON.stringify(bad));
    }
    assert.deepEqual(problemsAfter((m) => (m.platforms['win32-x64'].tools.ffmpeg = null)), ['win32-x64.tools.ffmpeg is not an object'], 'the one sentence, and nothing of it is read by the other tools');
  });

  it('a manifest with no tools for a key, or no platforms, is still no problem of this kind', () => {
    assert.deepEqual(problemsAfter((m) => delete m.platforms['linux-x64'].tools), []);
    assert.deepEqual(problemsAfter((m) => (m.platforms = {})), []);
  });
});

/** The bad values the walk puts at each place of the manifest, each with the way a failure names it. */
const BAD_VALUES = [
  ['null', null],
  ['5', 5],
  ['"x"', 'x'],
  ['["x"]', ['x']],
  ['{}', {}],
];

/**
 * What breaks the check's contract on `m`: a phrase when `manifestProblems` throws or gives anything but a list of strings, undefined when it keeps it.
 * @returns {string | undefined}
 */
function contractBreak(m) {
  try {
    const result = manifestProblems(m);
    return Array.isArray(result) && result.every((problem) => typeof problem === 'string') ? undefined : `gave ${JSON.stringify(result)}, not a list of sentences`;
  } catch (error) {
    return `threw ${error.name}: ${error.message}`;
  }
}

/** The name of the place `key` of `holder`, the holder being at `at`: `platforms.linux-x64.tools.hugin.parts[1]`. */
function placeName(holder, key, at) {
  if (Array.isArray(holder)) return `${at}[${key}]`;
  return at === '' ? key : `${at}.${key}`;
}

/**
 * Puts each bad value at each place of `m` in turn (every field of every object and every entry of every list), checks the contract each time and puts
 * the value back. A place inside one platform is checked on the top-level fields and that platform alone: `manifestProblems` checks each platform by
 * itself, from its own entry and the top-level fields, and the other platforms are unchanged (this keeps the walk to about a second).
 * @returns {{ places: number, failures: string[] }} how many places were tried, and one line per break: the place, the value and what happened
 */
function walkWithBadValues(m) {
  const failures = [];
  let places = 0;
  const visit = (holder, at, checked) => {
    for (const key of Object.keys(holder)) {
      const place = placeName(holder, key, at);
      const value = holder[key];
      places += 1;
      for (const [shown, bad] of BAD_VALUES) {
        holder[key] = bad;
        const broken = contractBreak(checked);
        if (broken !== undefined) failures.push(`${place} = ${shown} ${broken}`);
      }
      holder[key] = value;
      if (value === null || typeof value !== 'object') continue;
      visit(value, place, at === 'platforms' ? { ...m, platforms: { [key]: value } } : checked);
    }
  };
  visit(m, '', m);
  return { places, failures };
}

describe('the check gives sentences and never throws, whatever one value of the manifest is', () => {
  const outcome = (change) => {
    const m = win();
    change(m);
    try {
      return manifestProblems(m);
    } catch (error) {
      return `threw ${error.name}: ${error.message}`;
    }
  };

  /** The values that are no object, each with the way a failure names it. */
  const NO_OBJECTS = [...BAD_VALUES.filter(([shown]) => shown !== '{}'), ['true', true]];

  it('a tool another tool borrows its runtime from, when it is not an object: the borrower says so', () => {
    assert.equal(manifest.platforms['win32-x64'].tools.dnglab.runtime.fromTool, 'hugin');
    for (const [shown, bad] of NO_OBJECTS) {
      const after = outcome((m) => {
        m.platforms['win32-x64'].tools.hugin = bad;
      });
      assert.deepEqual(after, ['win32-x64/dnglab.runtime.fromTool names "hugin", which is not an object', 'win32-x64.tools.hugin is not an object'], shown);
    }
  });

  it("an entry of Node's files that is not an object", () => {
    for (const [shown, bad] of NO_OBJECTS) {
      const windows = outcome((m) => {
        m.platforms['win32-x64'].node.files[0] = bad;
      });
      assert.deepEqual(windows, ['win32-x64/node.files[0] is not an object (a files entry has from or find, and to)', "win32-x64/node.files keeps no node.exe (the program and Node's licence travel together)"], shown);
      const linux = outcome((m) => {
        m.platforms['linux-x64'].node.files[1] = bad;
      });
      assert.deepEqual(linux, ['linux-x64/node.files[1] is not an object (a files entry has from, and to)', "linux-x64/node.files keeps no LICENSE (the program and Node's licence travel together)"], shown);
    }
  });

  it('an allowedHosts that is not a list gives its one sentence and no other', () => {
    for (const [shown, bad] of [['null', null], ['5', 5], ['"github.com"', 'github.com'], ['{}', {}], ['true', true]]) {
      const after = outcome((m) => {
        m.allowedHosts = bad;
      });
      assert.deepEqual(after, ['allowedHosts is a non-empty list of host names (no scheme, no path)'], shown);
    }
  });

  it('a provides that is not a list gives its sentence, on a tool with alsoChecks and on the bz2 tool', () => {
    for (const [shown, bad] of [['5', 5], ['{}', {}], ['true', true], ['null', null], ['"restic"', 'restic']]) {
      const hugin = outcome((m) => {
        m.platforms['win32-x64'].tools.hugin.provides = bad;
      });
      assert.deepEqual(hugin, ['win32-x64/hugin.provides is a non-empty list of program names'], shown);
      const restic = outcome((m) => {
        m.platforms['linux-x64'].tools.restic.provides = bad;
      });
      assert.deepEqual(restic, ['linux-x64/restic.provides is a non-empty list of program names'], shown);
    }
  });

  it('walks the manifest, putting each bad value at each place in turn: every time the result is a list of sentences', () => {
    // Each set keeps its first two parts (base-files with its keep, and one other): its long list repeats one shape, and every call reads all of it.
    const m = win();
    for (const platform of Object.values(m.platforms)) {
      for (const tool of Object.values(platform.tools)) if (tool.kind === 'deb-set') tool.parts = tool.parts.slice(0, 2);
    }
    assert.deepEqual(manifestProblems(m), [], 'the shortened sets are still sound');
    const { places, failures } = walkWithBadValues(m);
    assert.deepEqual(failures, []);
    assert.ok(places > 500, `${places} places walked`);
    assert.deepEqual(manifestProblems(m), [], 'every value was put back');
  });
});

describe('licenceTextPaths: where a tool\'s licence texts are in its folder', () => {
  it('gives each entry\'s to or kept, in the manifest\'s order, and a set\'s folder of common texts', () => {
    const tools = toolsOf(manifest, 'win32-x64');
    assert.deepEqual(licenceTextPaths(tools.ffmpeg), ['COPYING.GPLv3', 'LICENSE.md']);
    assert.deepEqual(licenceTextPaths(tools.rclone), ['COPYING']);
    assert.deepEqual(licenceTextPaths(tools.hugin), ['doc/hugin/COPYING.txt', 'doc/panotools/COPYING']);
    assert.deepEqual(licenceTextPaths(toolsOf(manifest, 'linux-x64').ffmpeg), ['LICENSE.txt']);
    for (const key of ['linux-x64', 'linux-arm64']) {
      for (const name of ['hugin', 'gphoto2', 'perl']) assert.deepEqual(licenceTextPaths(toolsOf(manifest, key)[name]), ['usr/share/common-licenses'], `${key}/${name}`);
    }
  });

  it('gives nothing for a tool with no licenceFiles (Node, a test-only tool) and never throws on a malformed entry', () => {
    assert.deepEqual(licenceTextPaths(nodeOf(manifest, 'win32-x64')), []);
    assert.deepEqual(licenceTextPaths({ licenceFiles: [{ kept: 'a' }, null, 5, { to: 7 }, { to: 'b' }, { url: 'x' }] }), ['a', 'b']);
    assert.deepEqual(licenceTextPaths({ licenceFiles: 'LICENSE' }), []);
    assert.deepEqual(licenceTextPaths(undefined), []);
  });
});
