import path from 'node:path';
import { DefaultExiftoolArgs } from 'exiftool-vendored';
import { describe, expect, it } from 'vitest';
import type { Platform } from '@aim/core/platform';
import { ExiftoolCannotStart, ShippedPerlMissing, exiftoolOptionsFor, prepareExiftool } from './exiftool-options.ts';
import type { ExiftoolSetup } from './exiftool-options.ts';
import type { ResolvedTool, RunnableTool } from './tools.ts';

const SCRIPT = '/opt/aim/worker/node_modules/exiftool-vendored.pl/bin/exiftool';
const HOME = '/opt/aim/tools/perl';
const TRIPLET = 'x86_64-linux-gnu';

/** The shipped Perl as the resolver finds it in the bundled folder, with the run settings its marker gives. */
const perl = (over: Partial<RunnableTool> = {}): RunnableTool => ({
  name: 'perl',
  path: `${HOME}/usr/bin/perl`,
  via: 'bundled',
  runnable: true,
  run: {
    libraryPath: [`${HOME}/usr/lib/${TRIPLET}`, `${HOME}/lib/${TRIPLET}`],
    path: [`${HOME}/usr/bin`],
    env: { PERL5LIB: [`${HOME}/usr/lib/${TRIPLET}/perl-base`, `${HOME}/usr/lib/${TRIPLET}/perl/5.34`, `${HOME}/usr/share/perl/5.34`].join(':') },
  },
  ...over,
});

/** A resolver over one answer that notes what it was asked. */
function resolverOf(answer: ResolvedTool | undefined): { resolve: (program: string) => ResolvedTool | undefined; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    resolve: (program) => {
      asked.push(program);
      return program === 'perl' ? answer : undefined;
    },
  };
}

const optionsOn = (platform: Platform, desktop: boolean, answer: ResolvedTool | undefined) => {
  const { resolve, asked } = resolverOf(answer);
  return { options: () => exiftoolOptionsFor({ platform, desktop, resolve, script: SCRIPT }), asked };
};

describe('exiftoolOptionsFor on a Linux desktop', () => {
  it("starts the shipped perl with the script first, then ExifTool's own stay-open arguments", () => {
    const found = perl();
    const { options, asked } = optionsOn('linux', true, found);
    expect(options()).toEqual({
      exiftoolPath: found.path,
      ignoreShebang: false,
      checkPerl: false,
      exiftoolArgs: [SCRIPT, '-stay_open', 'True', '-@', '-'],
      exiftoolEnv: {
        LD_LIBRARY_PATH: [`${HOME}/usr/lib/${TRIPLET}`, `${HOME}/lib/${TRIPLET}`].join(path.delimiter),
        PATH: `${HOME}/usr/bin`,
        PERL5LIB: found.run?.env?.PERL5LIB,
      },
    });
    expect(asked).toEqual(['perl']);
  });

  it("takes the arguments after the script from exiftool-vendored's own default, so a change there is followed", () => {
    expect(DefaultExiftoolArgs).toEqual(['-stay_open', 'True', '-@', '-']);
    expect(optionsOn('linux', true, perl()).options().exiftoolArgs).toEqual([SCRIPT, ...DefaultExiftoolArgs]);
  });

  it("names no /usr/bin/perl and no bare perl, whatever the machine has: the program and the whole environment are the set's own", () => {
    const { exiftoolPath, exiftoolEnv } = optionsOn('linux', true, perl()).options();
    expect(exiftoolPath).toBe(`${HOME}/usr/bin/perl`);
    expect(Object.keys(exiftoolEnv ?? {}).toSorted()).toEqual(['LD_LIBRARY_PATH', 'PATH', 'PERL5LIB']);
    const entries = Object.values(exiftoolEnv ?? {}).flatMap((value) => (value ?? '').split(/[:;]/));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry.startsWith(HOME), entry).toBe(true);
  });

  it('also takes a perl found in the tools folder, which is the person\'s own copy of it', () => {
    const found = perl({ via: 'tools', path: '/home/me/.config/aim/tools/perl/usr/bin/perl', run: undefined });
    const options = optionsOn('linux', true, found).options();
    expect(options.exiftoolPath).toBe(found.path);
    expect(options.exiftoolEnv).toEqual({});
  });

  it.each([
    ['nowhere', undefined],
    ["on PATH, which is the system's and not the app's own", perl({ via: 'path', path: '/usr/bin/perl' })],
    ['a shim that cannot be started', { name: 'perl', path: `${HOME}/usr/bin/perl.cmd`, via: 'bundled', runnable: false, reason: 'cmd-shim' } as ResolvedTool],
    ["a package's JavaScript entry, which is no program", perl({ entry: true })],
  ] as const)('reports ExifTool missing, never a system Perl, when perl is %s', (_where, answer) => {
    const { options } = optionsOn('linux', true, answer);
    expect(options).toThrow(ShippedPerlMissing);
    expect(options).toThrow(/ExifTool cannot start/);
    expect(options).toThrow(/app's own Perl is missing/);
  });

  it('says what it found instead of the shipped perl, and that a perl of the system is never used', () => {
    expect(optionsOn('linux', true, perl({ via: 'path', path: '/usr/bin/perl' })).options).toThrow(/found only on PATH, at \/usr\/bin\/perl/);
    expect(optionsOn('linux', true, undefined).options).toThrow(/perl was not found/);
    expect(optionsOn('linux', true, undefined).options).toThrow(/Perl of the system is never used/);
  });
});

describe('the ExifTool script on a Linux desktop is the one the app ships', () => {
  it.each(['/usr/bin/exiftool', '/usr/local/bin/exiftool', '/opt/aim/worker/node_modules/exiftool-vendored.pl/bin/other', 'exiftool', ''])(
    "refuses %j, which exiftool-vendored's last-resort lookup on PATH can give: a system script would run on the shipped Perl",
    (script) => {
      const { resolve } = resolverOf(perl());
      const options = () => exiftoolOptionsFor({ platform: 'linux', desktop: true, resolve, script });
      expect(options).toThrow(ExiftoolCannotStart);
      expect(options).toThrow(/not the one the app ships/);
    },
  );

  it('hands the named error over at start, with the perl judged first', async () => {
    const handed: ExiftoolSetup[] = [];
    await prepareExiftool({ platform: 'linux', desktop: true, resolveTool: () => Promise.resolve(perl()), script: () => Promise.resolve('/usr/bin/exiftool'), apply: (setup) => handed.push(setup) });
    expect(handed).toHaveLength(1);
    expect(handed[0]).toBeInstanceOf(ExiftoolCannotStart);
    expect(handed[0]).not.toBeInstanceOf(ShippedPerlMissing);
    const none: ExiftoolSetup[] = [];
    await prepareExiftool({ platform: 'linux', desktop: true, resolveTool: () => Promise.resolve(undefined), script: () => Promise.resolve('/usr/bin/exiftool'), apply: (setup) => none.push(setup) });
    expect(none[0]).toBeInstanceOf(ShippedPerlMissing);
  });

  it('takes the package script with Windows separators, and on a pnpm layout', () => {
    const { resolve } = resolverOf(perl());
    for (const script of ['C:\\app\\node_modules\\exiftool-vendored.pl\\bin\\exiftool', '/opt/aim/node_modules/.pnpm/exiftool-vendored.pl@13.1.0/node_modules/exiftool-vendored.pl/bin/exiftool']) {
      expect(exiftoolOptionsFor({ platform: 'linux', desktop: true, resolve, script }).exiftoolArgs?.[0]).toBe(script);
    }
  });
});

describe('exiftoolOptionsFor elsewhere', () => {
  it.each([
    ['win32', true],
    ['win32', false],
    ['darwin', true],
    ['darwin', false],
    ['linux', false],
  ] as const)('is empty on %s with desktop %s, and asks the resolver nothing', (platform, desktop) => {
    const { options, asked } = optionsOn(platform, desktop, undefined);
    expect(options()).toEqual({});
    expect(asked).toEqual([]);
  });
});

describe('ShippedPerlMissing', () => {
  it('is an Error of a name of its own, so a caller can tell it from a read that failed', () => {
    const error = new ShippedPerlMissing('x');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ShippedPerlMissing');
    expect(new ShippedPerlMissing().message).toMatch(/ExifTool cannot start/);
  });
});

describe('prepareExiftool: the one call the worker makes at start', () => {
  /** What the call hands over, and what it asked for. */
  async function prepare(platform: Platform, desktop: boolean, answer: ResolvedTool | undefined) {
    const handed: ExiftoolSetup[] = [];
    const asked: string[] = [];
    let scripts = 0;
    await prepareExiftool({
      platform,
      desktop,
      resolveTool: (program) => {
        asked.push(program);
        return Promise.resolve(answer);
      },
      script: () => {
        scripts += 1;
        return Promise.resolve(SCRIPT);
      },
      apply: (setup) => handed.push(setup),
    });
    return { handed, asked, scripts };
  }

  it('resolves the perl and the script once and hands the options over', async () => {
    const found = perl();
    const { handed, asked, scripts } = await prepare('linux', true, found);
    expect(asked).toEqual(['perl']);
    expect(scripts).toBe(1);
    expect(handed).toEqual([exiftoolOptionsFor({ platform: 'linux', desktop: true, resolve: () => found, script: SCRIPT })]);
  });

  it.each([undefined, perl({ via: 'path', path: '/usr/bin/perl' })])('hands over the error, and does not throw, when the shipped perl is missing (%#)', async (answer) => {
    const { handed } = await prepare('linux', true, answer);
    expect(handed).toHaveLength(1);
    expect(handed[0]).toBeInstanceOf(ShippedPerlMissing);
  });

  it.each([
    ['win32', true],
    ['linux', false],
    ['darwin', false],
  ] as const)('sets nothing, and looks nothing up, on %s with desktop %s', async (platform, desktop) => {
    const { handed, asked, scripts } = await prepare(platform, desktop, perl());
    expect(handed).toEqual([]);
    expect(asked).toEqual([]);
    expect(scripts).toBe(0);
  });

  /** `prepareExiftool` with a lookup of the perl and a script that may reject; what it handed over, and whether it resolved. */
  async function prepareWith(resolveTool: () => Promise<ResolvedTool | undefined>, script: () => Promise<string>) {
    const handed: ExiftoolSetup[] = [];
    await expect(prepareExiftool({ platform: 'linux', desktop: true, resolveTool, script, apply: (setup) => handed.push(setup) })).resolves.toBeUndefined();
    return handed;
  }

  it('never throws for a script that cannot be found: it hands over the named error with its reason, cut to the first line', async () => {
    const handed = await prepareWith(
      () => Promise.resolve(perl()),
      () => Promise.reject(new Error('Cannot find exiftool-vendored.pl\n    at somewhere (a long stack)')),
    );
    expect(handed).toHaveLength(1);
    expect(handed[0]).toBeInstanceOf(ExiftoolCannotStart);
    expect((handed[0] as Error).message).toMatch(/^ExifTool cannot start: .*Cannot find exiftool-vendored\.pl/);
    expect((handed[0] as Error).message).not.toContain('a long stack');
  });

  it('never throws for a lookup of the perl that rejects: it hands over the named error with its reason', async () => {
    const handed = await prepareWith(
      () => Promise.reject(new Error('EACCES: permission denied, scandir /opt/aim/tools\n    at x')),
      () => Promise.resolve(SCRIPT),
    );
    expect(handed).toHaveLength(1);
    expect(handed[0]).toBeInstanceOf(ShippedPerlMissing);
    expect(handed[0]).toBeInstanceOf(ExiftoolCannotStart);
    expect((handed[0] as Error).message).toMatch(/^ExifTool cannot start: .*EACCES: permission denied, scandir \/opt\/aim\/tools\)/);
    expect((handed[0] as Error).message).not.toContain('at x');
  });

  it('says the perl first when both the perl and the script fail, and takes a thrown value that is no Error for a reason too', async () => {
    const both = await prepareWith(
      () => Promise.resolve(undefined),
      () => Promise.reject(new Error('no script')),
    );
    expect(both[0]).toBeInstanceOf(ShippedPerlMissing);
    const odd = await prepareWith(
      () => Promise.resolve(perl()),
      () => Promise.reject('plain text'), // NOSONAR: a value that is no Error is the case under test
    );
    expect(odd[0]).toBeInstanceOf(ExiftoolCannotStart);
    expect((odd[0] as Error).message).toContain('plain text');
  });

  it('is an Error of a name of its own for a script, and the missing-Perl error is one of the same kind', () => {
    const error = new ExiftoolCannotStart('its script was not found');
    expect(error.name).toBe('ExiftoolCannotStart');
    expect(error.message).toBe('ExifTool cannot start: its script was not found');
    expect(new ShippedPerlMissing()).toBeInstanceOf(ExiftoolCannotStart);
  });
});
