// The shell's one rule about listening (design 6.2, 6.7): nothing in the shell listens on an address other than loopback. Windows raises its
// firewall question the first time a program with no rule listens on the wildcard address, even for a moment, and the question belongs to the
// "Other devices" switch, which the supervisor's own `node.exe` answers for, never to AIM.exe at its first start. This reads every source file
// of the shell (tests excepted) so that a later change cannot bring a wildcard listen back, however it is written.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));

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

/** The text without comments (a `//` after a colon or a quote is part of a URL or a string, not a comment). */
function withoutComments(text: string): string {
  let kept = '';
  let at = 0;
  for (let open = text.indexOf('/*'); open !== -1; open = text.indexOf('/*', at)) {
    kept += text.slice(at, open);
    const close = text.indexOf('*/', open + 2);
    at = close === -1 ? text.length : close + 2;
  }
  kept += text.slice(at);
  return kept.split('\n').map(withoutLineComment).join('\n');
}

/** The line up to its `//` comment, if it has one. */
function withoutLineComment(line: string): string {
  for (let at = line.indexOf('//'); at !== -1; at = line.indexOf('//', at + 1)) {
    if (!/[:'"`]/.test(line.charAt(at - 1))) return line.slice(0, at);
  }
  return line;
}

/** The argument text of every `.listen(` call: from the opening parenthesis to its closing one (parentheses and braces counted). */
function listenCalls(text: string): string[] {
  const calls: string[] = [];
  for (const found of text.matchAll(/\.listen\s*\(/g)) {
    const open = found.index + found[0].length;
    let depth = 1;
    let at = open;
    while (at < text.length && depth > 0) {
      if (text[at] === '(') depth += 1;
      else if (text[at] === ')') depth -= 1;
      at += 1;
    }
    calls.push(text.slice(open, at - 1));
  }
  return calls;
}

/** A listen's argument that names loopback as its host: the `LOOPBACK` constant or the literal address, as the `host` property. */
const LOOPBACK_HOST = /\bhost\s*:\s*(?:LOOPBACK\b|['"`]127\.0\.0\.1['"`])/;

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
      listenCalls(withoutComments(readFileSync(path.join(SRC, file), 'utf8'))),
    );
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it.each(files)(
    'every listen in %s gives loopback as its host (a host that is a variable, or none, is refused: it could be the wildcard address)',
    (file) => {
      const text = withoutComments(readFileSync(path.join(SRC, file), 'utf8'));
      for (const call of listenCalls(text)) {
        expect(
          LOOPBACK_HOST.test(call),
          `${file}: .listen(${call.replaceAll(/\s+/g, ' ')}) has no loopback host`,
        ).toBe(true);
      }
    },
  );

  it('the patterns do catch each way of listening beyond loopback (so a pass means something)', () => {
    const bad = [
      "server.listen({ port, host: '0.0.0.0' })",
      'server.listen(port)',
      'server.listen({ port })',
      'server.listen({ port, host })',
      "server.listen(port, '127.0.0.1')",
      "server.listen({ port, host: '::' })",
      "server.listen({ port, host: '[::]' })",
      'server.listen({ port, host: hostOf(config) })',
    ];
    for (const line of bad) {
      const text = withoutComments(line);
      expect(
        listenCalls(text).some((call) => !LOOPBACK_HOST.test(call)),
        line,
      ).toBe(true);
    }
  });

  it('the patterns let the two forms the shell uses through', () => {
    const good = [
      'server.listen({ port, host: LOOPBACK, exclusive: true }, () => {})',
      "server.listen({ port: 0, host: '127.0.0.1' }, () => resolve())",
    ];
    for (const line of good) {
      const text = withoutComments(line);
      expect(
        listenCalls(text).every((call) => LOOPBACK_HOST.test(call)),
        line,
      ).toBe(true);
    }
  });

  it('a comment that names a listen is not one (the comments of free-port.ts say why the wildcard address is not asked)', () => {
    const text = withoutComments(
      "// the wildcard 0.0.0.0\n/* and server.listen(port) */\nconst url = 'http://127.0.0.1';",
    );
    expect(text).not.toContain('wildcard');
    expect(listenCalls(text)).toEqual([]);
    expect(text).toContain("'http://127.0.0.1'");
  });
});
