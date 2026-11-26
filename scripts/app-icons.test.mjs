// Tests for scripts/app-icons.mjs (Task 221, design 6.10): the icon files the Windows packager and the app's window need, rendered from the web's two
// SVG icons. The .ico writer is checked byte for byte; the rendering runs once against a fake renderer (what it asks for) and once for real with
// the workspace's own `sharp` (the two real SVGs come out as pictures of every size). Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ICON_SIZES, ICON_SOURCES, LINUX_ICON_DIR, LINUX_ICON_SIZES, encodeIco, iconFiles, linuxIconFiles, loadSharp, renderIcons, svgSize } from './app-icons.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const config = await import(pathToFileURL(path.join(ROOT, 'apps', 'desktop', 'electron-builder.config.mjs')).href);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-icons-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The entries of an .ico: `{ width, height, bytes, offset }` for each picture (0 in the file means 256). */
function entriesOf(ico) {
  assert.equal(ico.readUInt16LE(0), 0, 'reserved');
  assert.equal(ico.readUInt16LE(2), 1, 'type 1 is an icon');
  const count = ico.readUInt16LE(4);
  return Array.from({ length: count }, (_, i) => {
    const at = 6 + i * 16;
    return { width: ico[at] || 256, height: ico[at + 1] || 256, bytes: ico.readUInt32LE(at + 8), offset: ico.readUInt32LE(at + 12) };
  });
}

describe('the sizes and the sources', () => {
  it('has a 256 picture (the packager refuses an icon below it), and the two web icons as sources', () => {
    assert.ok(ICON_SIZES.includes(256));
    assert.deepEqual(ICON_SIZES, [...ICON_SIZES].toSorted((a, b) => a - b));
    assert.deepEqual(
      ICON_SOURCES.map((s) => [s.name, s.svg]),
      [
        ['icon', 'apps/web/src/app/icon.svg'],
        ['icon-unread', 'apps/web/public/icon-unread.svg'],
      ],
    );
  });

  it('names the four files a build writes', () => {
    assert.deepEqual(iconFiles(), ['icon.ico', 'icon.png', 'icon-unread.ico', 'icon-unread.png']);
  });

  it('names the Linux icon set: a PNG for each size from 16 to 512, <size>x<size>.png in the folder the configuration names (the packager takes such a folder as it is, with no icon tool)', () => {
    assert.deepEqual(LINUX_ICON_SIZES, [16, 24, 32, 48, 64, 128, 256, 512]);
    assert.deepEqual(linuxIconFiles(), LINUX_ICON_SIZES.map((size) => `linux/${size}x${size}.png`));
    assert.equal(LINUX_ICON_DIR, 'linux');
    assert.equal(path.posix.join('icons', LINUX_ICON_DIR), config.LINUX_ICON_FOLDER, 'the configuration and the renderer name one folder');
    for (const name of linuxIconFiles()) assert.match(path.basename(name), /^\d+x\d+\.png$/);
  });

  it('does not load the packager\'s configuration, which reads the release\'s version when it is loaded: the folder\'s name comes from a module that holds constants and nothing else', () => {
    const source = readFileSync(path.join(ROOT, 'scripts', 'app-icons.mjs'), 'utf8');
    assert.doesNotMatch(source, /electron-builder(?:\.linux)?\.config\.mjs/);
    assert.match(source, /from '\.\.\/apps\/desktop\/linux-icons\.mjs'/);
    const constants = readFileSync(path.join(ROOT, 'apps', 'desktop', 'linux-icons.mjs'), 'utf8');
    assert.doesNotMatch(constants.split('\n').filter((line) => !line.startsWith('//')).join('\n'), /\bimport\b|readFileSync|process\.|createConfig/);
    assert.equal(constants.match(/^export const LINUX_ICON_FOLDER = 'icons\/linux';$/m)?.length, 1);
    assert.match(readFileSync(path.join(ROOT, 'apps', 'desktop', 'electron-builder.config.mjs'), 'utf8'), /import \{ LINUX_ICON_FOLDER \} from '\.\/linux-icons\.mjs';/);
  });
});

describe('svgSize', () => {
  it('reads the viewBox, else the width, of an icon', () => {
    assert.equal(svgSize('<svg viewBox="0 0 24 24" width="48" height="48"/>'), 24);
    assert.equal(svgSize('<svg width="32" height="32"/>'), 32);
  });

  it('refuses an svg with neither', () => {
    assert.throws(() => svgSize('<svg/>'), /no viewBox or width/);
  });
});

describe('encodeIco', () => {
  const small = Buffer.from('small');
  const big = Buffer.from('bigger one');
  const ico = encodeIco([
    { size: 16, png: small },
    { size: 256, png: big },
  ]);

  it('writes the header, one 16-byte entry a picture (256 as 0), and the pictures after the entries', () => {
    const entries = entriesOf(ico);
    assert.deepEqual(
      entries.map((e) => [e.width, e.height, e.bytes]),
      [
        [16, 16, small.length],
        [256, 256, big.length],
      ],
    );
    assert.equal(ico[6], 16, 'a 16 picture is stored as 16');
    assert.equal(ico[6 + 16], 0, 'a 256 picture is stored as 0');
    assert.equal(entries[0].offset, 6 + 2 * 16);
    assert.equal(entries[1].offset, entries[0].offset + small.length);
    assert.equal(ico.subarray(entries[0].offset, entries[0].offset + small.length).toString(), 'small');
    assert.equal(ico.subarray(entries[1].offset).toString(), 'bigger one');
  });

  it('says PNG data in the planes and bit count fields the way Windows reads them (1 plane, 32 bits)', () => {
    assert.equal(ico.readUInt16LE(6 + 4), 1);
    assert.equal(ico.readUInt16LE(6 + 6), 32);
  });

  it('refuses nothing to draw and a size no icon entry can hold', () => {
    assert.throws(() => encodeIco([]), /no pictures/);
    assert.throws(() => encodeIco([{ size: 512, png: small }]), /1 to 256/);
  });
});

describe('renderIcons with a fake renderer', () => {
  const calls = [];
  const fakeSharp = (input, options) => ({
    resize: (width, height) => ({
      png: () => ({
        toBuffer: async () => {
          calls.push({ svg: String(input), density: options.density, width, height });
          return Buffer.concat([PNG_SIGNATURE, Buffer.from(`${String(input).length}:${width}`)]);
        },
      }),
    }),
  });

  it('renders every size of each svg at the size asked (the density follows the svg\'s own size), and writes the four files and the Linux set', async () => {
    calls.length = 0;
    const read = (file) => `<svg viewBox="0 0 24 24"><!-- ${path.basename(file)} --></svg>`;
    const written = await renderIcons({ root: ROOT, outDir: path.join(dir, 'icons'), sharp: fakeSharp, read });
    assert.deepEqual(written, [...iconFiles(), ...linuxIconFiles()]);
    assert.deepEqual(readdirSync(path.join(dir, 'icons')).toSorted(), [...iconFiles(), 'linux'].toSorted());
    assert.deepEqual(readdirSync(path.join(dir, 'icons', 'linux')).toSorted(), linuxIconFiles().map((name) => path.basename(name)).toSorted());
    const forIcon = calls.filter((c) => c.svg.includes('icon.svg'));
    assert.deepEqual(forIcon.map((c) => c.width), LINUX_ICON_SIZES, 'the main icon is drawn once at each size of the Linux set (the .ico takes the sizes it holds from the same pictures)');
    assert.ok(forIcon.every((c) => c.width === c.height));
    assert.ok(forIcon.every((c) => c.density === (72 * c.width) / 24), 'rendered at the size, not scaled up from 24');
    assert.ok(calls.some((c) => c.svg.includes('icon-unread.svg')));
    assert.ok(calls.filter((c) => c.svg.includes('icon-unread.svg')).every((c) => ICON_SIZES.includes(c.width)), 'the unread icon is the tray\'s: no Linux set of its own');
    const ico = readFileSync(path.join(dir, 'icons', 'icon.ico'));
    assert.deepEqual(entriesOf(ico).map((e) => e.width), ICON_SIZES);
    assert.equal(readFileSync(path.join(dir, 'icons', 'icon.png')).subarray(0, 8).toString('hex'), PNG_SIGNATURE.toString('hex'));
    for (const name of linuxIconFiles()) assert.equal(readFileSync(path.join(dir, 'icons', ...name.split('/'))).subarray(0, 8).toString('hex'), PNG_SIGNATURE.toString('hex'), name);
  });

  it('empties the Linux folder first: a size an earlier render left is never packaged', async () => {
    mkdirSync(path.join(dir, 'icons', 'linux'), { recursive: true });
    writeFileSync(path.join(dir, 'icons', 'linux', '20x20.png'), 'stale');
    const read = () => '<svg viewBox="0 0 24 24"/>';
    const picture = () => ({ resize: () => ({ png: () => ({ toBuffer: async () => PNG_SIGNATURE }) }) });
    await renderIcons({ root: ROOT, outDir: path.join(dir, 'icons'), sharp: picture, read });
    assert.deepEqual(readdirSync(path.join(dir, 'icons', 'linux')).toSorted(), linuxIconFiles().map((name) => path.basename(name)).toSorted());
  });
});

describe('the real icons, rendered with the workspace\'s sharp', () => {
  it('come out as .ico files with every size and as 256 pixel PNGs, the unread one different from the plain one', async () => {
    const out = path.join(dir, 'real');
    const written = await renderIcons({ root: ROOT, outDir: out, sharp: loadSharp(ROOT) });
    assert.deepEqual(written, [...iconFiles(), ...linuxIconFiles()]);
    for (const name of ['icon', 'icon-unread']) {
      const ico = readFileSync(path.join(out, `${name}.ico`));
      const entries = entriesOf(ico);
      assert.deepEqual(entries.map((e) => e.width), ICON_SIZES, name);
      for (const entry of entries) {
        assert.equal(ico.subarray(entry.offset, entry.offset + 8).toString('hex'), PNG_SIGNATURE.toString('hex'), `${name} ${entry.width}`);
      }
      const png = readFileSync(path.join(out, `${name}.png`));
      assert.equal(png.readUInt32BE(16), 256, `${name}.png is 256 wide`);
      assert.equal(png.readUInt32BE(20), 256, `${name}.png is 256 high`);
    }
    assert.notDeepEqual(readFileSync(path.join(out, 'icon.png')), readFileSync(path.join(out, 'icon-unread.png')));
  });

  it('give the Linux set one picture at each size, each as wide and as high as its name says, the largest 512', async () => {
    const out = path.join(dir, 'real-linux');
    await renderIcons({ root: ROOT, outDir: out, sharp: loadSharp(ROOT) });
    assert.deepEqual(readdirSync(path.join(out, 'linux')).toSorted(), linuxIconFiles().map((name) => path.basename(name)).toSorted());
    for (const size of LINUX_ICON_SIZES) {
      const png = readFileSync(path.join(out, 'linux', `${size}x${size}.png`));
      assert.equal(png.subarray(0, 8).toString('hex'), PNG_SIGNATURE.toString('hex'), String(size));
      assert.equal(png.readUInt32BE(16), size, `${size} wide`);
      assert.equal(png.readUInt32BE(20), size, `${size} high`);
    }
    assert.deepEqual(readFileSync(path.join(out, 'linux', '256x256.png')), readFileSync(path.join(out, 'icon.png')), 'the 256 picture is the one beside the .ico');
  });
});
