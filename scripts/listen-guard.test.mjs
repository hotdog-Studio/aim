// The repository's one rule about listening, for every test and script (Task w3listen): NOTHING that the gate or a lane runs listens on an address beyond loopback.
// Windows raises its firewall question ("Windows Security", PickerHost, class Shell_SystemDialog) when a program that has no firewall rule listens on 0.0.0.0, `::` or a LAN
// address, even for a moment, and the question stays on the desktop until a person answers it. The development PC's node.exe has a rule, so nothing shows there; the
// Windows build agent is ONE shared desktop for every project, and on 2026-11-25 such a dialog left by a test of AIM broke another project's GUI tests. A real listen of
// ours is therefore on a loopback host that is written out (never Node's default, which is every address), or it is a pipe or an msw `listen`, or it is a NAMED exception
// below with its reason. The shell's own sources have the stricter sibling of this test (apps/desktop/src/listen-hosts.test.ts); both read the text with scripts/listen-scan.mjs.
//
// What it sees, in every tracked ts/tsx/mts/cts/js/mjs/cjs file (this test and the shell's guard excepted: they quote the forms to refuse; so are the shell's own non-test sources, which
// apps/desktop/src/listen-hosts.test.ts reads under a stricter rule): every `.listen(` call whose host is not written as a loopback literal (`127.x.y.z` or `::1`) in an object
// (`{ host: '127.0.0.1' }`, the only `host` member, no spread or computed key) or as the second positional argument; the same inside a STRING or template literal (a stand-in
// server's source that a test starts as its own process); the forms a call-by-call reading would miss (a computed `['listen']`, `.listen.call/.apply/.bind`, a destructured
// `listen`); `dgram` (a UDP bind raises the same question); `WebSocketServer` and the `ws` package.
// What it cannot see: a listen reached through an alias or a helper that takes the host (`serveHandlers(handlers, { host })` ends in a `.listen` of its own, which is read there, and the
// CALLERS' hosts are not); a program a test starts that listens by its own flags (`rclone rcd --rc-addr`, `rclone serve --addr`: the tests that start one pin the loopback address in their
// own arguments, and nothing here reads those); a regular expression literal that holds a quote or `//` (read as a string or a comment up to the end of its line); the strings
// nested inside a template literal's `${ }`. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { listFiles } from './list-files.mjs';
import { LOOPBACK_LITERAL, argumentsOf, lineAt, listenSites, objectMembers, scan } from './listen-scan.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

/** The environment variable that says "this machine may be asked the firewall question": the gated cases run only with it (docs/testing.md). */
const WILDCARD_VARIABLE = 'AIM_TEST_WILDCARD_LISTEN';

/** Files that quote the forms to refuse (self-tests of the two guards) and so are not read. */
const NOT_READ = new Set(['apps/desktop/src/listen-hosts.test.ts', 'scripts/listen-guard.test.mjs']);

/** The shell's own sources (tests excepted): apps/desktop/src/listen-hosts.test.ts holds them to the stricter rule (the `LOOPBACK` constant of free-port.ts). */
const isShellSource = (file) => file.startsWith('apps/desktop/src/') && !/\.test\./.test(file);

const SOURCE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

// The addresses of this machine itself: all of 127.0.0.0/8 (127.0.0.2 stands in for "a second address" in the door's tests) and the IPv6 loopback.
const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/;
const isLoopbackLiteral = (content) => content === '::1' || LOOPBACK_V4.test(content);

/** A member that could override or hide the host: a spread, a computed key or a string key. */
const DISGUISE = /^(?:\.\.\.|\[|"")/;
const HOST_MEMBER = /^host\b/;
const LOOPBACK_HOST = new RegExp(String.raw`^host\s*:\s*${LOOPBACK_LITERAL}$`);
const MSW_MEMBER = /^onUnhandledRequest\b/;
const SOCKET_MEMBER = /^(?:host|port|path)\b/;
const PIPE_MEMBER = /^path\b/;

/** Why the object a listen is given does not put it on loopback alone, or undefined when it does (or is msw's setting, or a pipe's path). */
function objectProblem(members) {
  if (members.some((member) => DISGUISE.test(member))) return 'a spread, computed or string-keyed member could set the host';
  const hosts = members.filter((member) => HOST_MEMBER.test(member));
  if (hosts.length === 0) {
    if (members.some((member) => MSW_MEMBER.test(member)) && !members.some((member) => SOCKET_MEMBER.test(member))) return undefined; // msw's `server.listen({ onUnhandledRequest })`: no socket
    if (members.some((member) => PIPE_MEMBER.test(member))) return undefined; // `{ path }`: a pipe or a Unix socket
    return 'an object with no host listens on every address';
  }
  if (hosts.length > 1) return 'two host members';
  return LOOPBACK_HOST.test(hosts[0]) ? undefined : `the host is not a loopback literal (${hosts[0]})`;
}

/** Why the arguments of one `.listen(` (the skeleton text between its parentheses) do not name a loopback host, or undefined when they do. */
export function listenProblem(args) {
  const [first, second] = argumentsOf(args);
  if (first === undefined) return 'listen() with no argument listens on every address';
  if (first.startsWith('{')) {
    const members = objectMembers(first);
    return members === undefined ? 'the options object could not be read' : objectProblem(members);
  }
  return second === LOOPBACK_LITERAL ? undefined : 'the host is not written as a loopback literal (a bare port or a variable listens on every address)';
}

/** The ways of listening that a call-by-call reading would miss, as `[form, pattern, which text]`. */
const OTHER_FORMS = [
  ['computed-listen', /\[\s*['"`]listen['"`]\s*\]/, 'stripped'],
  ['listen-call-apply-bind', /\blisten\s*\.\s*(?:call|apply|bind)\b/, 'skeleton'],
  ['destructured-listen', /\b(?:const|let|var)\s*\{[^}]*\blisten\b/, 'skeleton'],
  ['dgram', /['"`](?:node:)?dgram['"`]/, 'stripped'],
  ['websocket-server', /\bWebSocketServer\b|\bfrom\s*'ws'/, 'stripped'],
];

/** Undoes the escapes that a quote needs in a string that holds source text, so the nested text reads as the code it is. */
const unescaped = (text) => text.replaceAll(/\\(['"`\\])/g, '$1');

/** The ways of listening that a call-by-call reading misses, found in a text that is read already, as `{ line, key, why }`. */
function formProblems({ stripped, skeleton }, firstLine) {
  const problems = [];
  for (const [form, pattern, source] of OTHER_FORMS) {
    const searched = source === 'stripped' ? stripped : skeleton;
    const at = searched.search(pattern);
    if (at !== -1) problems.push({ line: firstLine + lineAt(searched, at) - 1, key: form, why: form });
  }
  return problems;
}

/**
 * Everything a source text does about listening that the rule does not allow, as `{ line, key, why }` (`key`: what an exception names: the arguments of the call in the skeleton's
 * spelling, or the form). Strings that hold source (a stand-in's script) are read as code, to `depth` levels.
 */
export function problemsOf(text, { depth = 2, firstLine = 1 } = {}) {
  const read = scan(text, isLoopbackLiteral);
  const problems = formProblems(read, firstLine);
  for (const { args, line } of listenSites(read.skeleton)) {
    const why = listenProblem(args);
    if (why !== undefined) problems.push({ line: firstLine + line - 1, key: args.replaceAll(/\s+/g, ' ').trim(), why });
  }
  const holdingSource = depth > 0 ? read.strings.filter((string) => /\.listen\b|\blisten\s*\.|WebSocketServer/.test(string.text)) : [];
  for (const { text: inner, line } of holdingSource) {
    for (const found of problemsOf(unescaped(inner), { depth: depth - 1, firstLine: firstLine + line - 1 })) {
      problems.push({ ...found, why: `${found.why} (inside a string: a stand-in's source)` });
    }
  }
  return problems;
}

/**
 * The listens that stay as they are, each with its reason (an exception is a decision, not a convenience: a new one needs its reason written and a reviewer's eye).
 * `file`: its path; `key`: the arguments of the call as the skeleton spells them (a string is `""`), or the form's name; `count`: how many times the file has it (default 1: a
 * stale entry, or a second place that would hide behind it, is a failure); `prefix`: `key` is only the start of the arguments (a long callback); `gated`: the file must hold the
 * wildcard variable's gate, because the call is a real wildcard holder that only runs when the machine may be asked.
 */
const PIPE = 'a named pipe (Windows) or a Unix socket path, never a TCP address: no firewall question';
const WRAPPER = "not a socket: a method named listen of this file's own wrapper object, whose one real socket is on 127.0.0.1 (the call written out in the same file)";
const EXCEPTIONS = [
  { file: 'apps/desktop/src/free-port.test.ts', key: '{ port: 0, host }, ready', gated: true, reason: 'the holder of a WILDCARD address that proves a program on every address, or on the dual-stack default, is seen as taken; it refuses to listen unless the wildcard variable is set, and its cases are skipped without it' },
  { file: 'apps/desktop/src/lock-reader.test.ts', key: 'name, resolve', reason: PIPE },
  { file: 'apps/desktop/src/port-holder-system.test.ts', key: 'lockPipeName(token), resolve', reason: PIPE },
  { file: 'apps/desktop/src/port-holder.test.ts', key: 'dgram', reason: "a string in the list of modules that port-holder.ts must never import ('node:dgram'): text, not a UDP socket" },
  { file: 'apps/desktop/src/port-holder-linux.test.ts', key: 'dgram', reason: "a string in the list of modules that port-holder-linux.ts must never import ('node:dgram'): text, not a UDP socket" },
  { file: 'apps/worker/src/app.ts', key: '{ port: opts.port ?? 8001, host: opts.host ?? __LOOPBACK_LITERAL__ }', reason: "the worker's API: its host defaults to 127.0.0.1 and nothing passes another (the supervisor, the shell and every test give none)" },
  { file: 'apps/worker/src/config-dir.ts', key: 'name, () => { listening = true; server.unref(); resolve(stop); }', reason: PIPE },
  { file: 'apps/worker/src/config-dir.ts', key: 'token, (error) => ops.log("")', reason: "not a socket: the `listen` of the lock's named-pipe proof (config-dir.ts), which listens on a pipe" },
  { file: 'apps/worker/src/config-dir.test.ts', key: 'token', count: 3, reason: "not a socket: the `listen` of the lock's named-pipe proof, called from its tests" },
  { file: 'apps/worker/src/uploads/registry.ts', key: 'listener', reason: 'not a socket: an upload job adds a chunk listener' },
  { file: 'apps/worker/test/msw/serve.ts', key: 'listen.port ?? 0, listen.host ?? __LOOPBACK_LITERAL__, resolve', reason: "msw's real listener for a demo or a test: the host defaults to 127.0.0.1; scripts/demo/services.mjs passes the wildcard only for the demo's own container (its test passes 127.0.0.1)" },
  { file: 'scripts/lan-door-live.test.mjs', key: 'm.port, host, resolve', reason: 'the host is each of the two loopback literals of the line above it' },
  { file: 'scripts/lan-door-live.test.mjs', key: '{ host: entry.address, port: listenPort', reason: "a string the test searches the door's source for (a pin on the text): it is not run" },
  { file: 'scripts/lan-door.mjs', key: '{ host: entry.address, port: listenPort }', prefix: true, reason: "the door itself: it listens on the machine's private addresses by design. No test or smoke starts it on a real address (its tests give it loopback addresses or an empty list of interfaces; the supervisor's tests replace its command)" },
  { file: 'scripts/preflight-app.mjs', key: 'run.webPort', reason: WRAPPER },
  { file: 'scripts/preflight-app.mjs', key: 'LIMITS.standinMs', count: 2, reason: WRAPPER },
  { file: 'scripts/preflight-app.test.mjs', key: 'port', count: 3, reason: WRAPPER },
  { file: 'scripts/preflight-app.test.mjs', key: '20_000', reason: WRAPPER },
  { file: 'scripts/app-linux.test.mjs', key: '10_000', count: 3, reason: WRAPPER },
];

const files = listFiles(ROOT).filter((file) => SOURCE.test(file) && !file.endsWith('.d.ts') && !file.endsWith('.d.mts') && !NOT_READ.has(file) && !isShellSource(file));

/** Every problem of every file, as `{ file, line, key, why }`. */
function allProblems() {
  return files.flatMap((file) => problemsOf(readFileSync(path.join(ROOT, file), 'utf8')).map((problem) => ({ file, ...problem })));
}

const covers = (exception, problem) => exception.file === problem.file && (exception.prefix ? problem.key.startsWith(exception.key) : exception.key === problem.key);

describe('what the repository listens on (a real listen beyond loopback raises the firewall question on the shared Windows desktop)', () => {
  it('reads the repository, so the check below is not reading nothing', () => {
    assert.ok(files.length > 400, `${files.length} files`);
    assert.ok(files.includes('apps/desktop/src/free-port.test.ts'));
    assert.ok(files.includes('scripts/lan-door.mjs'));
    assert.ok(!files.includes('scripts/listen-guard.test.mjs'));
    const listens = files.flatMap((file) => listenSites(scan(readFileSync(path.join(ROOT, file), 'utf8'), isLoopbackLiteral).skeleton));
    assert.ok(listens.length > 60, `${listens.length} listens read`);
  });

  it('has every listen on a written loopback host, a pipe, msw, or a named exception', () => {
    const left = allProblems().filter((problem) => !EXCEPTIONS.some((exception) => covers(exception, problem)));
    assert.deepEqual(
      left.map((problem) => `${problem.file}:${problem.line} .listen(${problem.key}): ${problem.why}`),
      [],
    );
  });

  it('keeps no exception that matches nothing, or fewer or more places than it says (a stale entry would hide the next listen of its kind)', () => {
    const found = allProblems();
    const wrong = EXCEPTIONS.flatMap((exception) => {
      const matched = found.filter((problem) => covers(exception, problem)).length;
      return matched === (exception.count ?? 1) ? [] : [`${exception.file} (${exception.key}): ${matched} found, ${exception.count ?? 1} expected`];
    });
    assert.deepEqual(wrong, []);
  });

  it('gives every exception a reason, and holds the gated ones to the wildcard variable (named in the file, so a real wildcard holder never runs unasked)', () => {
    for (const exception of EXCEPTIONS) {
      assert.ok(exception.reason.length > 20, `${exception.file}: a reason`);
      if (exception.gated) {
        const text = readFileSync(path.join(ROOT, exception.file), 'utf8');
        assert.ok(text.includes(WILDCARD_VARIABLE), `${exception.file} does not name ${WILDCARD_VARIABLE}`);
        assert.match(text, /skipIf\(!WILDCARD_LISTEN\)/, `${exception.file} skips its wildcard cases without the variable`);
        assert.match(text, /throw new Error\([^)]*WILDCARD/, `${exception.file}'s holder refuses to listen without the variable, whatever calls it`);
      }
    }
  });
});

// The addresses that listen on everything or on a LAN, spelled once. NOSONAR S1313: they are the inputs this guard exists to refuse, never an address the code connects to.
const WILDCARD_V4 = '0.0.0.0'; // NOSONAR S1313: see above
const WILDCARD_V6 = '::'; // NOSONAR S1313: see above
const LAN_ADDRESS = '192.168.0.3'; // NOSONAR S1313: see above

describe('the guard itself (so a pass means something)', () => {
  const refused = [
    ['a bare port', 'server.listen(0)'],
    ['a port in a variable', 'server.listen(port)'],
    ['a port and a callback', 'server.listen(0, () => resolve())'],
    ['an object with only a port', 'server.listen({ port })'],
    ['an object with a port and a callback', 'server.listen({ port: 0 }, resolve)'],
    ['no argument', 'server.listen()'],
    ['the wildcard host, positional', `server.listen(port, '${WILDCARD_V4}', resolve)`],
    ['the wildcard host, in an object', `server.listen({ port, host: '${WILDCARD_V4}' })`],
    ['the IPv6 wildcard', `server.listen({ port, host: '${WILDCARD_V6}' })`],
    ['a LAN address', `server.listen(port, '${LAN_ADDRESS}', resolve)`],
    ['a host in a variable', 'server.listen({ port, host })'],
    ['a host from a call', 'server.listen({ port, host: hostOf(config) })'],
    ['a host that falls back to loopback but can be given', "server.listen({ port, host: opts.host ?? '127.0.0.1' })"],
    ['a spread after the host', "server.listen({ host: '127.0.0.1', ...opts })"],
    ['a spread before the host', "server.listen({ ...opts, host: '127.0.0.1' })"],
    ['a computed host key', `server.listen({ ['host']: '${WILDCARD_V4}', host: '127.0.0.1' })`],
    ['two host members', `server.listen({ host: '127.0.0.1', host: '${WILDCARD_V4}' })`],
    ['a chain that ends in a listen with no host', 'http.createServer(handler).listen(Number(process.env.PORT))'],
    ['a listen after a string that holds comment marks', `const g = '**/*.ts'; server.listen({ port, host: '${WILDCARD_V4}' })`],
    ["a stand-in's source in a template literal", "const script = `require('node:net').createServer().listen(0, () => {})`;"],
    ["a stand-in's source in a single-quoted string", String.raw`const script = 'require(\'node:net\').createServer().listen(port)';`],
    ["a stand-in's source with a wildcard host", `const script = "net.createServer().listen({ port: 1, host: '${WILDCARD_V4}' })";`],
    ['a computed listen', "server['listen'](0)"],
    ['an optional call', 'server.listen?.(0)'],
    ['an optional call on an optional receiver', 'server?.listen?.(0, () => {})'],
    ['a non-null assertion call', 'server.listen!(port)'],
    ['a parenthesised method', '(server.listen)(0)'],
    ['a parenthesised method with a wildcard host', `(server.listen)(port, '${WILDCARD_V4}')`],
    ['an optional call inside a stand-in string', "const script = `net.createServer().listen?.(0)`;"],
    ['listen through call', 'server.listen.call(server, 0)'],
    ['a destructured listen', 'const { listen } = server;'],
    ['a UDP socket', "import dgram from 'node:dgram';"],
    ['a WebSocket server', 'const wss = new WebSocketServer({ port });'],
    ['the ws package', "import { Server } from 'ws';"],
  ];
  for (const [name, source] of refused) {
    it(`refuses ${name}`, () => {
      assert.notDeepEqual(problemsOf(source), [], source);
    });
  }

  const allowed = [
    ['loopback as the second argument', "server.listen(0, '127.0.0.1', () => resolve())"],
    ['an optional call on loopback', "server.listen?.(0, '127.0.0.1')"],
    ['a non-null assertion call on loopback', "server.listen!({ port, host: '127.0.0.1' })"],
    ['a parenthesised method on loopback', "(server.listen)(0, '127.0.0.1')"],
    ['loopback in an object', "server.listen({ port: 0, host: '127.0.0.1' }, resolve)"],
    ['loopback with exclusive', "server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {})"],
    ['another address of 127.0.0.0/8', "probe.listen(port, '127.0.0.2', resolve)"],
    ['the IPv6 loopback', "probe.listen({ port: 0, host: '::1' }, () => probe.close())"],
    ['loopback after a multi-line callback body', "server.listen(\n  0,\n  '127.0.0.1',\n  () => {\n    ready();\n  },\n)"],
    ["msw's listen", "beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));"],
    ['a named pipe given as a path', 'server.listen({ path: pipeName })'],
    ['a stand-in whose source listens on loopback', "const script = \"require('node:net').createServer().listen({ port: 1, host: '127.0.0.1' })\";"],
    ['a stand-in in a template literal on loopback', "const script = `http.createServer(h).listen(Number(process.env.PORT), '127.0.0.1')`;"],
    ['a comment that names a wildcard listen', `// server.listen({ host: '${WILDCARD_V4}' })\n/* server.listen(port) */\nconst url = 'http://127.0.0.1';`],
    ['a string that only talks about listening', "const text = 'the server listens on every address';"],
  ];
  for (const [name, source] of allowed) {
    it(`lets through ${name}`, () => {
      assert.deepEqual(problemsOf(source), [], source);
    });
  }

  it('reads the arguments of each form of call, so a host written after them is found', () => {
    assert.deepEqual(listenSites(scan("a.listen?.(0, '127.0.0.1'); b.listen!(1); (c.listen)(2);", isLoopbackLiteral).skeleton).map((site) => site.args), [`0, ${LOOPBACK_LITERAL}`, '1', '2']);
  });

  it('says the line of a listen, in a file with comments and strings that span lines', () => {
    const source = '/* a\n comment */\nconst a = `x\ny`;\n\nserver.listen(0);\n';
    assert.deepEqual(problemsOf(source).map((problem) => problem.line), [6]);
  });

  it('says the line of a listen inside a stand-in string that starts on a later line', () => {
    const source = 'const a = 1;\nconst script = `\nserver.listen(0);\n`;\n';
    assert.deepEqual(problemsOf(source).map((problem) => problem.line), [3]);
  });

  it('knows an exception only by its file and its arguments: the same call in another file, or with another host, is refused', () => {
    const exception = { file: 'a.test.ts', key: 'name, resolve' };
    assert.equal(covers(exception, { file: 'a.test.ts', key: 'name, resolve' }), true);
    assert.equal(covers(exception, { file: 'b.test.ts', key: 'name, resolve' }), false);
    assert.equal(covers(exception, { file: 'a.test.ts', key: 'name, "", resolve' }), false);
    assert.equal(covers({ ...exception, prefix: true }, { file: 'a.test.ts', key: 'name, resolve, extra' }), true);
  });
});
