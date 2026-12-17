import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { MAX_FILE_CHARS, MAX_LINE_BYTES, MAX_MEMBERS, MAX_NAME_CHARS, STATUS_PREFIX, UNNAMED_INTERFACE, createLineReader, createStatusReader, fileText, interfaceText, isAddressOf, isDoorAddress, parseStatusLine } from './status-lines.ts';
import type { StatusLine } from './status-lines.ts';

const PORT = 8000;
const line = (object: unknown): string => `${STATUS_PREFIX}${JSON.stringify(object)}`;
const held = (address: string, name = 'Ethernet', family: 4 | 6 = 4): unknown => ({ address, family, interface: name });

describe('parseStatusLine: the lines of the protocol', () => {
  it('reads each line the supervisor writes (design 6.7)', () => {
    const cases: Array<[unknown, StatusLine]> = [
      [{ type: 'web', state: 'ended' }, { type: 'web', state: 'ended' }],
      [{ type: 'stopping' }, { type: 'stopping' }],
      [{ type: 'door', state: 'off' }, { type: 'door', state: 'off' }],
      [{ type: 'door', state: 'down' }, { type: 'door', state: 'down' }],
      [
        { type: 'door', state: 'refused', reason: 'login-off' },
        { type: 'door', state: 'refused', reason: 'login-off' },
      ],
      [
        { type: 'door', state: 'on', port: PORT, held: [held('192.168.0.3')], failed: [{ address: 'fd7a:115c:a1e0::1', family: 6, interface: 'Tailscale', code: 'EADDRINUSE' }] },
        {
          type: 'door',
          state: 'on',
          port: PORT,
          held: [{ address: '192.168.0.3', family: 4, interface: 'Ethernet' }],
          failed: [{ address: 'fd7a:115c:a1e0::1', family: 6, interface: 'Tailscale', code: 'EADDRINUSE' }],
        },
      ],
      [
        { type: 'door', state: 'on', port: PORT, held: [], failed: [] },
        { type: 'door', state: 'on', port: PORT, held: [], failed: [] },
      ],
    ];
    for (const [object, status] of cases) expect(parseStatusLine(line(object), PORT), JSON.stringify(object)).toEqual({ kind: 'status', status });
  });

  it('is the supervisor\'s own text: a line the real `statusLine` writes parses, and the exit code is the one the shell knows (scripts/start.mjs)', async () => {
    const start = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/start.mjs');
    const supervisor = (await import(/* @vite-ignore */ pathToFileURL(start).href)) as { STATUS_PREFIX: string; statusLine: (object: unknown) => string };
    expect(supervisor.STATUS_PREFIX).toBe(STATUS_PREFIX);
    const written = supervisor.statusLine({ type: 'door', state: 'on', port: PORT, held: [held('10.0.0.2')], failed: [] });
    expect(written.endsWith('\n')).toBe(true);
    expect(parseStatusLine(written.slice(0, -1), PORT)).toMatchObject({ kind: 'status', status: { type: 'door', state: 'on' } });
    expect(parseStatusLine(supervisor.statusLine({ type: 'web', state: 'ended' }).slice(0, -1), PORT)).toEqual({ kind: 'status', status: { type: 'web', state: 'ended' } });
  });

  it.each([
    ['no prefix', '{"type":"web","state":"ended"}'],
    ['the prefix without its space', '@aim{"type":"web","state":"ended"}'],
    ['a prefix in another case', '@AIM {"type":"web","state":"ended"}'],
    ['a prefix after a space', ' @aim {"type":"web","state":"ended"}'],
    ['plain output', 'listening on 8000'],
    ['an empty line', ''],
    ['a type this release does not know', '@aim {"type":"newer"}'],
    ['a type that is not text', '@aim {"type":1}'],
    ['a web state this release does not know', '@aim {"type":"web","state":"restarting"}'],
    ['a door state this release does not know', '@aim {"type":"door","state":"paused"}'],
  ])('drops %s without a word', (_name, text) => {
    expect(parseStatusLine(text, PORT)).toEqual({ kind: 'other' });
  });

  it.each([
    ['text that is not JSON', '@aim {not json'],
    ['an empty body', '@aim '],
    ['JSON that is a list', '@aim [1]'],
    ['JSON that is null', '@aim null'],
    ['JSON that is a number', '@aim 7'],
    ['a web line whose state is not text', '@aim {"type":"web","state":3}'],
    ['a door line with no state', '@aim {"type":"door"}'],
    ['a refusal with no reason', '@aim {"type":"door","state":"refused"}'],
    ['a refusal whose reason is a number', '@aim {"type":"door","state":"refused","reason":1}'],
    ['a report whose port is text', line({ type: 'door', state: 'on', port: '8000', held: [], failed: [] })],
    ['a report whose port is not whole', line({ type: 'door', state: 'on', port: 8000.5, held: [], failed: [] })],
    ['a report with no held list', line({ type: 'door', state: 'on', port: PORT, failed: [] })],
    ['a report whose held list is an object', line({ type: 'door', state: 'on', port: PORT, held: {}, failed: [] })],
    ['a report with no failed list', line({ type: 'door', state: 'on', port: PORT, held: [] })],
    ['a member that is text', line({ type: 'door', state: 'on', port: PORT, held: ['10.0.0.2'], failed: [] })],
    ['a member with no address', line({ type: 'door', state: 'on', port: PORT, held: [{ family: 4, interface: 'x' }], failed: [] })],
    ['a member whose family is 5', line({ type: 'door', state: 'on', port: PORT, held: [{ address: '10.0.0.2', family: 5, interface: 'x' }], failed: [] })],
    ['a member whose family is text', line({ type: 'door', state: 'on', port: PORT, held: [{ address: '10.0.0.2', family: '4', interface: 'x' }], failed: [] })],
    ['a member whose interface is a number', line({ type: 'door', state: 'on', port: PORT, held: [{ address: '10.0.0.2', family: 4, interface: 7 }], failed: [] })],
    ['a failed member with no code', line({ type: 'door', state: 'on', port: PORT, held: [], failed: [held('10.0.0.2')] })],
  ])('drops %s as malformed', (_name, text) => {
    expect(parseStatusLine(text, PORT).kind).toBe('malformed');
  });

  it('ignores a report for a port that is not the web\'s, and one on the right port is read', () => {
    const report = (port: number): string => line({ type: 'door', state: 'on', port, held: [held('10.0.0.2')], failed: [] });
    expect(parseStatusLine(report(8001), PORT).kind).toBe('ignored');
    expect(parseStatusLine(report(0), PORT).kind).toBe('ignored');
    expect(parseStatusLine(report(PORT), PORT).kind).toBe('status');
  });
});

describe('parseStatusLine: what a member may hold', () => {
  const heldOf = (members: unknown[], failed: unknown[] = []): Extract<StatusLine, { state: 'on' }> => {
    const parsed = parseStatusLine(line({ type: 'door', state: 'on', port: PORT, held: members, failed }), PORT);
    if (parsed.kind !== 'status' || parsed.status.type !== 'door' || parsed.status.state !== 'on') throw new Error(`not a report: ${JSON.stringify(parsed)}`);
    return parsed.status;
  };

  it('leaves out a member whose address is not an address of its family, and keeps the others', () => {
    const report = heldOf([
      held('192.168.0.3'),
      held('not an address'),
      held('999.1.1.1'),
      held('10.0.0.2', 'x', 6),
      held('fd00::1', 'x', 4),
      held('fe80::1%eth0', 'x', 6),
      held('http://evil.example/', 'x'),
      held('10.0.0.5/8'),
      held(''),
      held('fd7a:115c:a1e0::1', 'Tailscale', 6),
      held('::ffff:10.0.0.9', 'mapped', 6),
    ]);
    expect(report.held.map((member) => member.address)).toEqual(['192.168.0.3', 'fd7a:115c:a1e0::1']);
  });

  it('leaves out a failed member whose address is not one, too', () => {
    const report = heldOf([], [{ address: 'evil', family: 4, interface: 'x', code: 'EADDRINUSE' }, { address: '10.0.0.7', family: 4, interface: 'x', code: 'EADDRINUSE' }]);
    expect(report.failed.map((member) => member.address)).toEqual(['10.0.0.7']);
  });

  it('looks at no more than 16 members of a list', () => {
    const many = Array.from({ length: 40 }, (_unused, index) => held(`10.0.0.${index + 1}`));
    expect(heldOf(many).held).toHaveLength(MAX_MEMBERS);
    expect(heldOf(many).held.at(-1)?.address).toBe('10.0.0.16');
  });

  it('keeps an interface\'s name as bounded text: no control or invisible character, no more than 64 characters', () => {
    const rlo = String.fromCodePoint(0x202e);
    const report = heldOf([held('10.0.0.2', `Eth\u0000er
net${rlo} ${'x'.repeat(200)}`), held('10.0.0.3', `  ${rlo}
 `), held('10.0.0.4', '<script>alert(1)</script>')]);
    const [first, second, third] = report.held.map((member) => member.interface);
    expect(first).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect([...(first ?? '')].length).toBeLessThanOrEqual(MAX_NAME_CHARS);
    expect(first?.startsWith('Eth er net')).toBe(true);
    expect(second).toBe(UNNAMED_INTERFACE);
    // Markup stays what it is: text. The page sets it as text and never as markup.
    expect(third).toBe('<script>alert(1)</script>');
  });

  it('keeps a refusal\'s reason bounded and a failed code bounded', () => {
    const refused = parseStatusLine(line({ type: 'door', state: 'refused', reason: 'x'.repeat(500) }), PORT);
    expect(refused.kind === 'status' && refused.status.type === 'door' && refused.status.state === 'refused' ? refused.status.reason.length : -1).toBe(32);
    expect(heldOf([], [{ address: '10.0.0.7', family: 4, interface: 'x', code: 'E'.repeat(400) }]).failed[0]?.code).toHaveLength(32);
  });

  it('does not read a member\'s extra keys, and a polluted key changes nothing', () => {
    const text = '@aim {"type":"door","state":"on","port":8000,"held":[{"address":"10.0.0.2","family":4,"interface":"x","extra":1,"__proto__":{"polluted":true}}],"failed":[]}';
    const parsed = parseStatusLine(text, PORT);
    expect(parsed.kind === 'status' && parsed.status.type === 'door' && parsed.status.state === 'on' ? parsed.status.held : undefined).toEqual([{ address: '10.0.0.2', family: 4, interface: 'x' }]);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe('isAddressOf and interfaceText', () => {
  it('accepts a plain address of the stated family and nothing else', () => {
    expect(isAddressOf('192.168.0.3', 4)).toBe(true);
    expect(isAddressOf('fd00::1', 6)).toBe(true);
    expect(isAddressOf('192.168.0.3', 6)).toBe(false);
    expect(isAddressOf('fd00::1', 4)).toBe(false);
    expect(isAddressOf('fe80::1%1', 6)).toBe(false);
    expect(isAddressOf('01.2.3.4', 4)).toBe(false);
  });

  it('cuts by characters, not by bytes: an emoji is one', () => {
    expect([...interfaceText('😀'.repeat(100))]).toHaveLength(MAX_NAME_CHARS);
  });
});

describe('createLineReader', () => {
  function read(chunks: Array<string | Uint8Array>, max?: number) {
    const lines: string[] = [];
    const tooLong = vi.fn();
    const reader = createLineReader((text) => lines.push(text), tooLong, max);
    for (const chunk of chunks) reader.push(chunk);
    return { lines, tooLong };
  }

  it('cuts lines at the line feed, whatever the chunks', () => {
    expect(read(['one\ntw', 'o\n', '\nthree\n']).lines).toEqual(['one', 'two', '', 'three']);
  });

  it('keeps a line that has no end yet until it has one', () => {
    const { lines } = read(['abc', 'def']);
    expect(lines).toEqual([]);
    expect(read(['abc', 'def\n']).lines).toEqual(['abcdef']);
  });

  it('decodes UTF-8 that a chunk cuts in the middle of a character', () => {
    const bytes = Buffer.from('é\n', 'utf8');
    expect(read([bytes.subarray(0, 1), bytes.subarray(1)]).lines).toEqual(['é']);
  });

  it('reads a line of exactly the limit and drops one byte more, without keeping it', () => {
    const limit = 100;
    expect(read(['a'.repeat(limit), '\n'], limit)).toEqual({ lines: ['a'.repeat(limit)], tooLong: expect.any(Function) });
    const over = read(['a'.repeat(limit + 1), '\n', 'next\n'], limit);
    expect(over.lines).toEqual(['next']);
    expect(over.tooLong).toHaveBeenCalledTimes(1);
  });

  it('drops a line whose bytes arrive in many chunks as soon as it is over the limit, and skips the rest of it up to its end', () => {
    const limit = 100;
    const chunks = [...Array.from({ length: 50 }, () => 'b'.repeat(10)), '\nok\n'];
    const over = read(chunks, limit);
    expect(over.lines).toEqual(['ok']);
    expect(over.tooLong).toHaveBeenCalledTimes(1);
  });

  it('counts bytes, not characters', () => {
    const over = read(['é'.repeat(60), '\n'], 100);
    expect(over.lines).toEqual([]);
    expect(over.tooLong).toHaveBeenCalledTimes(1);
  });

  it('never holds more than one line: a flood without a line feed is dropped at the limit', () => {
    const over = read(Array.from({ length: 2000 }, () => 'z'.repeat(1000)), 4096);
    expect(over.lines).toEqual([]);
    expect(over.tooLong).toHaveBeenCalledTimes(1);
  });

  it('has a default limit of 64 KiB', () => {
    expect(MAX_LINE_BYTES).toBe(65_536);
    expect(read(['a'.repeat(MAX_LINE_BYTES), '\n']).lines).toHaveLength(1);
    expect(read(['a'.repeat(MAX_LINE_BYTES + 1), '\n']).lines).toHaveLength(0);
  });
});

describe('createStatusReader', () => {
  function reader() {
    const statuses: StatusLine[] = [];
    const log = vi.fn<(message: string) => void>();
    const made = createStatusReader({ webPort: PORT, onStatus: (status) => statuses.push(status), log });
    return { statuses, log, push: made.push };
  }

  it('passes each status on, in order, and nothing else', () => {
    const { statuses, push, log } = reader();
    push(`some output\n${line({ type: 'door', state: 'off' })}\nmore\n${line({ type: 'web', state: 'ended' })}\n`);
    expect(statuses).toEqual([{ type: 'door', state: 'off' }, { type: 'web', state: 'ended' }]);
    expect(log).not.toHaveBeenCalled();
  });

  it('logs a dropped line once for the whole read, however many come: a JSON that does not parse, a wrong type, another port, one too long', () => {
    const { statuses, push, log } = reader();
    push('@aim {broken\n');
    push(`${line({ type: 'door', state: 'on', port: 1, held: [], failed: [] })}\n`);
    push(`${line({ type: 'door', state: 'on', port: 'x', held: [], failed: [] })}\n`);
    push(`${'q'.repeat(MAX_LINE_BYTES + 5)}\n`);
    for (let i = 0; i < 1000; i++) push('@aim [\n');
    expect(statuses).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('survives a flood of status lines and of lines that are not ours', () => {
    const { statuses, push, log } = reader();
    const flood = `${line({ type: 'door', state: 'off' })}\nnoise\n`.repeat(5000);
    push(flood);
    expect(statuses).toHaveLength(5000);
    expect(log).not.toHaveBeenCalled();
  });

  it('logs a listener that throws and goes on reading', () => {
    const log = vi.fn<(message: string) => void>();
    const seen: StatusLine[] = [];
    const made = createStatusReader({
      webPort: PORT,
      onStatus: (status) => {
        seen.push(status);
        if (seen.length === 1) throw new Error('the handler broke');
      },
      log,
    });
    made.push(`${line({ type: 'door', state: 'off' })}\n${line({ type: 'door', state: 'down' })}\n`);
    expect(seen).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain('the handler broke');
  });
});

/** One table of addresses for the shell's range check and the door's own (scripts/lan-door.mjs `addressRange`): [address, family, in a range the door may listen in]. */
const RANGES: Array<[string, 4 | 6, boolean]> = [
  ['10.0.0.0', 4, true],
  ['10.255.255.255', 4, true],
  ['9.255.255.255', 4, false],
  ['11.0.0.0', 4, false],
  ['172.15.255.255', 4, false],
  ['172.16.0.0', 4, true],
  ['172.31.255.255', 4, true],
  ['172.32.0.0', 4, false],
  ['192.167.255.255', 4, false],
  ['192.168.0.0', 4, true],
  ['192.168.255.255', 4, true],
  ['192.169.0.0', 4, false],
  ['100.63.255.255', 4, false],
  ['100.64.0.0', 4, true],
  ['100.127.255.255', 4, true],
  ['100.128.0.0', 4, false],
  ['0.0.0.0', 4, false],
  ['127.0.0.1', 4, false],
  ['127.255.255.254', 4, false],
  ['8.8.8.8', 4, false],
  ['169.254.1.1', 4, false],
  ['255.255.255.255', 4, false],
  ['224.0.0.1', 4, false],
  ['fd00::', 6, true],
  ['fd00::1', 6, true],
  ['fd7a:115c:a1e0::1', 6, true],
  ['fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 6, true],
  ['FD00::1', 6, true],
  ['fc00::1', 6, false],
  ['fe00::1', 6, false],
  ['fe80::1', 6, false],
  ['::', 6, false],
  ['::1', 6, false],
  ['::ffff:10.0.0.1', 6, false],
  ['::ffff:192.168.0.1', 6, false],
  ['2001:db8::1', 6, false],
  ['2606:4700::1111', 6, false],
  ['ff02::1', 6, false],
  ['00fd::1', 6, false],
  ['10.0.0.1', 6, false],
  ['fd00::1', 4, false],
  ['not an address', 4, false],
  ['', 6, false],
];

describe('isDoorAddress: the ranges the door listens in (design 6.7)', () => {
  it.each(RANGES)('%s as IPv%i: %s', (address, family, inRange) => {
    expect(isDoorAddress(address, family)).toBe(inRange);
  });

  it('says the same as the function of the door itself on the whole table (scripts/lan-door.mjs, read by importing it)', async () => {
    const door = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/lan-door.mjs');
    const { addressRange } = (await import(/* @vite-ignore */ pathToFileURL(door).href)) as { addressRange: (address: string, family: 4 | 6) => string | undefined };
    for (const [address, family, inRange] of RANGES) {
      expect(addressRange(address, family) !== undefined, `the door, ${address}`).toBe(inRange);
      expect(isDoorAddress(address, family), `the shell, ${address}`).toBe(addressRange(address, family) !== undefined);
    }
  });

  it('keeps only such addresses of a report, held and failed alike', () => {
    const four = ['10.0.0.2', '0.0.0.0', '127.0.0.1', '8.8.8.8', '255.255.255.255', '172.20.1.1', '192.168.1.1', '100.100.1.1'];
    const six = ['fd00::2', '::', '::1', '::ffff:10.0.0.1', 'fe80::1', '2001:db8::1'];
    const all = [...four.map((address) => ({ address, family: 4 as const, interface: 'x', code: 'EADDRINUSE' })), ...six.map((address) => ({ address, family: 6 as const, interface: 'x', code: 'EADDRINUSE' }))];
    const parsed = parseStatusLine(line({ type: 'door', state: 'on', port: PORT, held: all, failed: all }), PORT);
    if (parsed.kind !== 'status' || parsed.status.type !== 'door' || parsed.status.state !== 'on') throw new Error('not a report');
    expect(parsed.status.held.map((member) => member.address)).toEqual(['10.0.0.2', '172.20.1.1', '192.168.1.1', '100.100.1.1', 'fd00::2']);
    expect(parsed.status.failed.map((member) => member.address)).toEqual(['10.0.0.2', '172.20.1.1', '192.168.1.1', '100.100.1.1', 'fd00::2']);
  });
});

describe('parseStatusLine: the finishing line (D154, D155)', () => {
  const finishing = { type: 'finishing', file: 'BIG_0001.MOV', bytesDone: 3_200_000_000, bytesTotal: 8_000_000_000, files: 1 };

  it('reads what the supervisor writes while a file is being finished, and is the supervisor\'s own text', async () => {
    expect(parseStatusLine(line(finishing), PORT)).toEqual({ kind: 'status', status: finishing });
    expect(parseStatusLine(line({ ...finishing, bytesTotal: null }), PORT)).toEqual({ kind: 'status', status: { ...finishing, bytesTotal: null } });
    const start = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts/start.mjs');
    const supervisor = (await import(/* @vite-ignore */ pathToFileURL(start).href)) as { statusLine: (object: unknown) => string };
    expect(parseStatusLine(supervisor.statusLine(finishing).slice(0, -1), PORT)).toEqual({ kind: 'status', status: finishing });
  });

  it.each([
    ['no file member', { ...finishing, file: undefined }],
    ['a file that is not text', { ...finishing, file: 7 }],
    ['bytes done that are not a whole number', { ...finishing, bytesDone: 1.5 }],
    ['bytes done below zero', { ...finishing, bytesDone: -1 }],
    ['bytes done as text', { ...finishing, bytesDone: '3' }],
    ['a total that is neither a count nor null', { ...finishing, bytesTotal: 'big' }],
    ['a total below zero', { ...finishing, bytesTotal: -5 }],
    ['no total member', { ...finishing, bytesTotal: undefined }],
    ['no files in flight', { ...finishing, files: 0 }],
    ['a file count that is not a whole number', { ...finishing, files: 1.5 }],
    ['a count beyond the safe integers', { ...finishing, bytesDone: 2 ** 60 }],
  ])('drops, as malformed, a line with %s', (_name, object) => {
    expect(parseStatusLine(line(object), PORT).kind).toBe('malformed');
  });

  it('keeps the file name as text: no control or invisible character, and not more than MAX_FILE_CHARS characters, cut by characters', () => {
    const hostile = parseStatusLine(line({ ...finishing, file: 'A\u202Eb\u0000c\nd\te' }), PORT);
    expect(hostile).toMatchObject({ kind: 'status', status: { file: 'A b c d e' } });
    const long = parseStatusLine(line({ ...finishing, file: `${'x'.repeat(300)}.MOV` }), PORT);
    expect(long.kind === 'status' && long.status.type === 'finishing' ? [...long.status.file].length : -1).toBe(MAX_FILE_CHARS);
    const shown = long.kind === 'status' && long.status.type === 'finishing' ? long.status.file : '';
    expect(shown).toBe(`${'x'.repeat(MAX_FILE_CHARS - 1 - 10)}…${'x'.repeat(6)}.MOV`);
    expect(fileText('😀'.repeat(MAX_FILE_CHARS + 5))).toBe(`${'😀'.repeat(MAX_FILE_CHARS - 1 - 10)}…${'😀'.repeat(10)}`);
    expect(parseStatusLine(line({ ...finishing, file: '\u0000\u0001' }), PORT)).toMatchObject({ kind: 'status', status: { file: '' } });
  });

  it('cuts a long name in the middle, so that its end and extension stay, however long it is', () => {
    const name = `${'a'.repeat(5000)}_0001.MOV`;
    const shown = fileText(name);
    expect([...shown]).toHaveLength(MAX_FILE_CHARS);
    expect(shown.endsWith('_0001.MOV')).toBe(true);
    expect(shown.startsWith('aaaa')).toBe(true);
    expect(shown).toContain('…');
    expect(fileText('short.MOV')).toBe('short.MOV');
    expect(fileText('x'.repeat(MAX_FILE_CHARS))).toBe('x'.repeat(MAX_FILE_CHARS));
  });

  it('does not read a member it does not know', () => {
    expect(parseStatusLine(line({ ...finishing, extra: 'x' }), PORT)).toEqual({ kind: 'status', status: finishing });
  });
});
