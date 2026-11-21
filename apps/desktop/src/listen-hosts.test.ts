// The shell's one rule about listening (design 6.2, 6.7): nothing in the shell listens on an address other than loopback. Windows raises its
// firewall question the first time a program with no rule listens on the wildcard address, even for a moment, and the question belongs to the
// "Other devices" switch, which the supervisor's own `node.exe` answers for, never to AIM.exe at its first start. This reads every source file
// of the shell (tests excepted) so that a later change cannot bring a wildcard listen back.
//
// What a source scan can see: every `.listen(` call, whose first argument must be an object literal with exactly one `host` member that is
// `LOOPBACK` (the constant of `free-port.ts`, imported from there) or the literal '127.0.0.1', and no spread, computed or string-keyed member
// that could override it; the computed form `['listen']`, `.listen.call/.apply/.bind`, a destructured `listen`; and any use of `dgram` (a UDP
// bind raises the same question), `WebSocketServer` or the `ws` package. What it cannot see: a listen reached through an alias or another
// package's own server (`fastify`, `express` are not in the shell and would be new dependencies), a regular expression literal that holds a
// quote or `//` (it is read as a string or a comment up to the end of its line), and a template literal's nested `${ }` strings.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const FREE_PORT = 'free-port.ts';

/** The shell's own sources, relative to src: no test, no folder of tests. */
function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name)
      ? [path.relative(SRC, full)]
      : [];
  });
}

/** What a quoted string that is exactly the loopback address becomes in the skeleton (no real source spells this). */
const LOOPBACK_LITERAL = '__LOOPBACK_LITERAL__';

/** Where the string that starts at `start` ends: at its closing quote, or (single and double quotes) at the end of the line. */
function stringEnd(text: string, start: number): number {
  const quote = text.charAt(start);
  let at = start + 1;
  while (at < text.length) {
    const ch = text.charAt(at);
    if (ch === '\\') at += 2;
    else if (ch === quote) return at + 1;
    else if (ch === '\n' && quote !== '`') return at;
    else at += 1;
  }
  return text.length;
}

/** Where the comment that starts at `at` ends (a line comment stops before its newline), or undefined when none starts there. */
function commentEnd(text: string, at: number): number | undefined {
  if (text.startsWith('//', at)) {
    const newline = text.indexOf('\n', at);
    return newline === -1 ? text.length : newline;
  }
  if (text.startsWith('/*', at)) {
    const close = text.indexOf('*/', at + 2);
    return close === -1 ? text.length : close + 2;
  }
  return undefined;
}

/**
 * The source read once, with strings respected. `stripped`: comments removed, strings kept. `skeleton`: comments removed and each string
 * replaced (by `""`, or by the loopback token when it is exactly the loopback address), so that brackets, commas and words inside a string
 * are never read as code.
 */
function scan(text: string): { stripped: string; skeleton: string } {
  let stripped = '';
  let skeleton = '';
  let at = 0;
  while (at < text.length) {
    const ch = text.charAt(at);
    const endOfComment = commentEnd(text, at);
    if (endOfComment !== undefined) {
      stripped += ' ';
      skeleton += ' ';
      at = endOfComment;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      const end = stringEnd(text, at);
      const literal = text.slice(at, end);
      stripped += literal;
      skeleton += literal.slice(1, -1) === '127.0.0.1' ? LOOPBACK_LITERAL : '""';
      at = end;
    } else {
      stripped += ch;
      skeleton += ch;
      at += 1;
    }
  }
  return { stripped, skeleton };
}

/** The argument text of every `.listen(` call in a skeleton: from the opening parenthesis to its closing one. */
function listenCalls(skeleton: string): string[] {
  const calls: string[] = [];
  for (const found of skeleton.matchAll(/\.listen\s*\(/g)) {
    const open = found.index + found[0].length;
    let depth = 1;
    let at = open;
    while (at < skeleton.length && depth > 0) {
      const ch = skeleton.charAt(at);
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      at += 1;
    }
    calls.push(skeleton.slice(open, at - 1));
  }
  return calls;
}

/** The members of the object literal an argument starts with, trimmed, or undefined when it does not start with one. */
function objectMembers(argument: string): string[] | undefined {
  const text = argument.trim();
  if (!text.startsWith('{')) return undefined;
  const members: string[] = [];
  let depth = 0;
  let from = 1;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text.charAt(at);
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ',' && depth === 1) {
      members.push(text.slice(from, at).trim());
      from = at + 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        members.push(text.slice(from, at).trim());
        return members.filter((member) => member !== '');
      }
    }
  }
  return undefined;
}

/** A member that could override or hide the host: a spread, a computed key or a string key. */
const DISGUISE = /^(?:\.\.\.|\[|"")/;
const HOST_MEMBER = /^host\b/;
const LOOPBACK_HOST = /^host\s*:\s*(?:LOOPBACK|__LOOPBACK_LITERAL__)$/;

/** Whether a listen's argument gives loopback as its host, and nothing in it can change that. */
function hostIsLoopback(argument: string): boolean {
  const members = objectMembers(argument);
  if (members === undefined || members.some((member) => DISGUISE.test(member))) return false;
  const hosts = members.filter((member) => HOST_MEMBER.test(member));
  return hosts.length === 1 && LOOPBACK_HOST.test(hosts[0] ?? '');
}

/** Whether `stripped` (the source of `file`) has the `LOOPBACK` of `free-port.ts`: its own definition there, an import from it elsewhere. */
function loopbackIsTheRealOne(file: string, stripped: string): boolean {
  if (file === FREE_PORT) return stripped.includes("export const LOOPBACK = '127.0.0.1'");
  return [...stripped.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*'\.\/free-port\.ts'/g)].some(
    (found) => /\bLOOPBACK\b/.test(found[1] ?? ''),
  );
}

/** The ways of listening a call-by-call reading would miss, as `[pattern, what]` over the stripped text or the skeleton. */
const OTHER_FORMS: ReadonlyArray<readonly [RegExp, 'stripped' | 'skeleton', string]> = [
  [/\[\s*['"`]listen['"`]\s*\]/, 'stripped', 'a computed listen'],
  [/\blisten\s*\.\s*(?:call|apply|bind)\b/, 'skeleton', 'listen through call, apply or bind'],
  [/\b(?:const|let|var)\s*\{[^}]*\blisten\b/, 'skeleton', 'a destructured listen'],
  [/['"`](?:node:)?dgram['"`]/, 'stripped', 'dgram (a UDP bind raises the same question)'],
  [/\bWebSocketServer\b|\bfrom\s*'ws'/, 'stripped', 'a WebSocket server'],
];

/** What is wrong with one source file about listening: an empty list when nothing is. */
function problemsOf(file: string, text: string): string[] {
  const { stripped, skeleton } = scan(text);
  const problems: string[] = [];
  const calls = listenCalls(skeleton);
  for (const call of calls) {
    if (!hostIsLoopback(call))
      problems.push(`.listen(${call.replaceAll(/\s+/g, ' ')}) has no sole loopback host`);
  }
  if (
    calls.some((call) => /\bhost\s*:\s*LOOPBACK\b/.test(call)) &&
    !loopbackIsTheRealOne(file, stripped)
  ) {
    problems.push("LOOPBACK is not the constant of free-port.ts (import it from './free-port.ts')");
  }
  for (const [pattern, source, what] of OTHER_FORMS) {
    if (pattern.test(source === 'stripped' ? stripped : skeleton)) problems.push(what);
  }
  return problems;
}

describe('what the shell listens on', () => {
  const files = sourceFiles();

  it('finds the shell sources, so the check is not reading nothing', () => {
    expect(files).toEqual(
      expect.arrayContaining(['free-port.ts', 'shell.ts', 'smoke.ts', 'ports.ts']),
    );
    expect(files.some((file) => /\.test\./.test(file))).toBe(false);
  });

  it('finds the places the shell listens (the free-port check and the smoke), so the check below is not reading nothing', () => {
    const calls = files.flatMap((file) =>
      listenCalls(scan(readFileSync(path.join(SRC, file), 'utf8')).skeleton),
    );
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it.each(files)(
    '%s listens only with a sole loopback host and uses no other way of listening',
    (file) => {
      expect(problemsOf(file, readFileSync(path.join(SRC, file), 'utf8'))).toEqual([]);
    },
  );
});

describe('the guard itself (so a pass means something)', () => {
  const IMPORT = "import { LOOPBACK } from './free-port.ts';\n";

  const refused: ReadonlyArray<readonly [string, string]> = [
    ['a wildcard host', "server.listen({ port, host: '0.0.0.0' })"],
    ['no host at all', 'server.listen({ port })'],
    ['a bare port', 'server.listen(port)'],
    ['a host that is a variable', 'server.listen({ port, host })'],
    ['a positional host', "server.listen(port, '127.0.0.1')"],
    ['the IPv6 wildcard', "server.listen({ port, host: '::' })"],
    ['a host from a call', 'server.listen({ port, host: hostOf(config) })'],
    [
      'a glob string before the listen (a "/*" inside a string is not a comment)',
      "const g = '**/*.ts'; server.listen({ port, host: '0.0.0.0' })",
    ],
    [
      'a "//" string before the listen',
      "const u = 'http://x'; server.listen({ port, host: '0.0.0.0' })",
    ],
    ['a spread after the host', `${IMPORT}server.listen({ host: LOOPBACK, ...opts })`],
    ['a spread before the host', `${IMPORT}server.listen({ ...opts, host: LOOPBACK })`],
    [
      'a host that is a conditional',
      `${IMPORT}server.listen({ host: LOOPBACK === x ? '0.0.0.0' : LOOPBACK })`,
    ],
    ['a host named only inside a string', "server.listen({ port, label: 'host: LOOPBACK' })"],
    ['a computed host key', `${IMPORT}server.listen({ ['host']: '0.0.0.0', host: LOOPBACK })`],
    ['two host members', `${IMPORT}server.listen({ host: LOOPBACK, host: '0.0.0.0' })`],
    [
      'a LOOPBACK that is not the constant of free-port.ts',
      "const LOOPBACK = '0.0.0.0';\nserver.listen({ host: LOOPBACK })",
    ],
    ['a computed listen', "server['listen']({ port, host: '127.0.0.1' })"],
    ['listen through call', 'server.listen.call(server, 0)'],
    ['a destructured listen', 'const { listen } = server;'],
    ['a UDP socket', "import dgram from 'node:dgram';"],
    ['a WebSocket server', 'const wss = new WebSocketServer({ port });'],
    ['the ws package', "import { Server } from 'ws';"],
  ];
  it.each(refused)('refuses %s', (_name, source) => {
    expect(problemsOf('other.ts', source)).not.toEqual([]);
  });

  it('sees a listen that follows a string holding comment marks (the call is read, not swallowed)', () => {
    const { skeleton } = scan("const g = '**/*.ts'; server.listen({ port, host: '0.0.0.0' })");
    expect(listenCalls(skeleton)).toHaveLength(1);
  });

  const allowed: ReadonlyArray<readonly [string, string]> = [
    [
      'the constant, imported from free-port.ts',
      `${IMPORT}server.listen({ port, host: LOOPBACK, exclusive: true }, () => {})`,
    ],
    ['the literal address', "server.listen({ port: 0, host: '127.0.0.1' }, () => resolve())"],
    [
      'a glob string before a loopback listen',
      `${IMPORT}const g = '**/*.ts'; server.listen({ port, host: LOOPBACK })`,
    ],
    [
      'a comment that names a wildcard listen',
      "// server.listen({ host: '0.0.0.0' })\n/* server.listen(port) */\nconst url = 'http://127.0.0.1';",
    ],
    [
      'an import among others',
      "import net from 'node:net';\nimport { type Bind, LOOPBACK } from './free-port.ts';\nserver.listen({ port, host: LOOPBACK })",
    ],
  ];
  it.each(allowed)('lets through %s', (_name, source) => {
    expect(problemsOf('other.ts', source)).toEqual([]);
  });

  it('free-port.ts defines LOOPBACK as the loopback address, and is read as the real one', () => {
    const text = readFileSync(path.join(SRC, FREE_PORT), 'utf8');
    expect(loopbackIsTheRealOne(FREE_PORT, scan(text).stripped)).toBe(true);
    expect(loopbackIsTheRealOne(FREE_PORT, "export const LOOPBACK = '0.0.0.0';")).toBe(false);
  });
});
