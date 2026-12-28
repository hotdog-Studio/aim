import { readFileSync } from 'node:fs';
import {
  FORBIDDEN_GPHOTO2_ARGS,
  assertSafeArgs,
  isBusyError,
  parseAutoDetect,
  parseListFiles,
  parseListFolders,
  parseSummaryLabel,
  parseSummaryModel,
  parseSummarySerial,
  stripStore,
} from './gphoto2-parse.ts';

function fixture(name: string): string {
  const url = new URL(`../../../../test/fixtures/gphoto2/${name}.txt`, import.meta.url);
  return readFileSync(url, 'utf8');
}

/** One `--list-files` file line, padded the way gphoto2 prints it. */
function fileLine(n: number, name: string, tail: string): string {
  return `#${String(n).padEnd(5)} ${name.padEnd(27)}${tail}`;
}

describe('parseAutoDetect', () => {
  it('reads the model and port of the attached camera', () => {
    expect(parseAutoDetect(fixture('auto-detect'))).toEqual([
      { model: 'Nikon Z 6_2', port: 'usb:001,004' },
    ]);
  });

  it('returns nothing when no camera is attached', () => {
    expect(parseAutoDetect(fixture('auto-detect-empty'))).toEqual([]);
  });

  it('keeps a model wider than its column and skips blank lines', () => {
    const out = [
      `${'Model'.padEnd(30)} Port`,
      '-'.repeat(58),
      'Canon EOS 5D Mark IV (PTP mode) usb:002,007',
      '',
      `${'Apple iPhone'.padEnd(30)} usb:002,009     `,
    ].join('\n');
    expect(parseAutoDetect(out)).toEqual([
      { model: 'Canon EOS 5D Mark IV (PTP mode)', port: 'usb:002,007' },
      { model: 'Apple iPhone', port: 'usb:002,009' },
    ]);
  });
});

describe('parseSummarySerial', () => {
  it('reads the serial number', () => {
    expect(parseSummarySerial(fixture('summary'))).toBe('6012345');
  });

  it('returns undefined when the summary has no serial number', () => {
    expect(parseSummarySerial(fixture('summary-no-serial'))).toBeUndefined();
  });

  it('returns undefined for an empty serial number', () => {
    expect(parseSummarySerial('Model: Z 6_2\n  Serial Number: \n')).toBeUndefined();
  });
});

describe('parseSummaryModel', () => {
  it("puts the maker's first word before a model that does not start with it", () => {
    expect(parseSummaryModel(fixture('summary'))).toBe('Nikon Z 6_2');
  });

  it('leaves a model that already starts with the maker alone', () => {
    expect(parseSummaryModel('Manufacturer: Canon Inc.\nModel: Canon EOS R5\n')).toBe('Canon EOS R5');
  });

  it('reads the model alone when the summary names no maker', () => {
    expect(parseSummaryModel('Model: ILCE-7M4\n')).toBe('ILCE-7M4');
  });

  it('returns undefined when the summary prints no model', () => {
    expect(parseSummaryModel('Camera summary:\nManufacturer: Sony Corporation\n')).toBeUndefined();
  });
});

describe('parseSummaryLabel', () => {
  it("is the maker's name without its company suffix before a model that does not start with it", () => {
    expect(parseSummaryLabel(fixture('summary'))).toBe('Nikon Z 6_2');
    expect(parseSummaryLabel('Manufacturer: Sony Corporation\nModel: ZV-E10\n')).toBe('Sony ZV-E10');
  });

  it.each([
    ['Canon Inc.', 'Canon'],
    ['FUJIFILM Corp.', 'FUJIFILM'],
    ['Olympus Co., Ltd.', 'Olympus'],
    ['Eastman Kodak Company', 'Eastman Kodak'],
    ['Panasonic', 'Panasonic'],
  ])('drops the suffix of "%s"', (maker, name) => {
    expect(parseSummaryLabel(`Manufacturer: ${maker}\nModel: X1\n`)).toBe(`${name} X1`);
  });

  it('does not repeat the make when the model already starts with it', () => {
    expect(parseSummaryLabel('Manufacturer: Canon Inc.\nModel: Canon EOS R5\n')).toBe('Canon EOS R5');
  });

  it('is the model alone when the summary names no maker, and undefined without a model', () => {
    expect(parseSummaryLabel('Model: ILCE-7M4\n')).toBe('ILCE-7M4');
    expect(parseSummaryLabel('Camera summary:\nManufacturer: Sony Corporation\n')).toBeUndefined();
  });
});

describe('parseListFolders', () => {
  it('names every folder a header prints, empty ones too, in order and as printed', () => {
    expect(parseListFolders(fixture('list-files'))).toEqual([
      '/',
      '/store_00010001',
      '/store_00010001/DCIM',
      '/store_00010001/DCIM/100NIKON',
      '/store_00010001/DCIM/101NIKON',
    ]);
  });

  it('reads the "There is no file" and "There is 1 file" headers and ignores file lines', () => {
    const out = "There is no file in folder '/store_00010001/DCIM'.\nThere is 1 file in folder '/store_00010001/Download'.\n#1     a.jpg    rd 1 KB\n";
    expect(parseListFolders(out)).toEqual(['/store_00010001/DCIM', '/store_00010001/Download']);
    expect(parseListFolders('')).toEqual([]);
  });
});

describe('stripStore', () => {
  it('drops the leading store segment', () => {
    expect(stripStore('/store_00010001/DCIM/100NIKON')).toBe('DCIM/100NIKON');
    expect(stripStore('/store_00010001')).toBe('');
  });

  it('drops just the leading slash when there is no store segment', () => {
    expect(stripStore('/DCIM/100CANON')).toBe('DCIM/100CANON');
    expect(stripStore('/')).toBe('');
  });
});

describe('parseListFiles', () => {
  it('lists the files of every folder with size = KB × 1024 and mtime 0', () => {
    const files = parseListFiles(fixture('list-files'));
    expect(files).toHaveLength(3 + 3);
    expect(files[0]).toEqual({
      relpath: 'DCIM/100NIKON/DSC_0001.JPG',
      size: 4629504,
      mtime: 0,
      folder: '/store_00010001/DCIM/100NIKON',
      index: 1,
      name: 'DSC_0001.JPG',
    });
    expect(files.map((f) => f.relpath)).toEqual([
      'DCIM/100NIKON/DSC_0001.JPG',
      'DCIM/100NIKON/DSC_0002.JPG',
      'DCIM/100NIKON/DSC_0003.NEF',
      'DCIM/101NIKON/DSC_0101.MOV',
      'DCIM/101NIKON/DSC_0102.JPG',
      'DCIM/101NIKON/DSC_0103.NEF',
    ]);
  });

  it('numbers each file within its own folder, not by the printed number', () => {
    const files = parseListFiles(fixture('list-files'));
    // The second folder's first file prints as #4.
    expect(files[3]).toMatchObject({
      folder: '/store_00010001/DCIM/101NIKON',
      name: 'DSC_0101.MOV',
      index: 1,
    });
    expect(files.map((f) => f.index)).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it('reads the size of a line without dimensions or mime type', () => {
    const files = parseListFiles(fixture('list-files'));
    expect(files[3]?.size).toBe(98304 * 1024);
    expect(files[5]?.size).toBe(29011 * 1024);
  });

  it('reads a name with a space and a name that fills its column', () => {
    const out = [
      "There are 2 files in folder '/store_00010001/DCIM/Camera'.",
      fileLine(1, 'IMG 0001.JPG', 'rd  2048 KB 4000x3000 image/jpeg'),
      fileLine(2, 'IMG_20261030_101500_123.jpg', 'rd  3072 KB 4000x3000 image/jpeg'),
    ].join('\n');
    expect(parseListFiles(out).map((f) => [f.relpath, f.size])).toEqual([
      ['DCIM/Camera/IMG 0001.JPG', 2048 * 1024],
      ['DCIM/Camera/IMG_20261030_101500_123.jpg', 3072 * 1024],
    ]);
  });

  it('accepts the singular and zero-file wordings and CRLF line ends', () => {
    const out = [
      "There are 0 files in folder '/'.",
      "There is 1 file in folder '/DCIM/100CANON'.",
      fileLine(1, 'IMG_0001.JPG', 'rd  5120 KB 6720x4480 image/jpeg'),
      "There is no file in folder '/DCIM/101CANON'.",
      '',
    ].join('\r\n');
    expect(parseListFiles(out)).toEqual([
      {
        relpath: 'DCIM/100CANON/IMG_0001.JPG',
        size: 5120 * 1024,
        mtime: 0,
        folder: '/DCIM/100CANON',
        index: 1,
        name: 'IMG_0001.JPG',
      },
    ]);
    expect(parseListFiles('')).toEqual([]);
  });

  it('reports a file listed without a size as a read error and keeps the numbering', () => {
    const out = [
      "There are 3 files in folder '/store_00010001/DCIM/100NIKON'.",
      fileLine(1, 'DSC_0001.JPG', 'rd  4521 KB 6000x4000 image/jpeg'),
      '#2     DSC_0002.JPG',
      fileLine(3, 'DSC_0003.JPG', 'rd  4388 KB 6000x4000 image/jpeg'),
    ].join('\n');
    const files = parseListFiles(out);
    expect(files[1]).toEqual({
      relpath: 'DCIM/100NIKON/DSC_0002.JPG',
      size: 0,
      mtime: 0,
      folder: '/store_00010001/DCIM/100NIKON',
      index: 2,
      name: 'DSC_0002.JPG',
      readError: 'gphoto2 listed no size for this file',
    });
    expect(files.map((f) => f.index)).toEqual([1, 2, 3]);
  });
});

describe('isBusyError', () => {
  it('recognises a camera another program has claimed', () => {
    expect(isBusyError(fixture('busy'))).toBe(true);
    expect(isBusyError('')).toBe(false);
  });

  it('recognises each busy phrase and nothing else', () => {
    for (const stderr of [
      '*** Error: Could not claim the USB device ***',
      '*** Error (-7: PTP I/O Error) ***',
      '*** Error: Could not lock the device ***',
      "*** Error (-110: 'I/O in progress') ***",
    ]) {
      expect(isBusyError(stderr)).toBe(true);
    }
    expect(isBusyError('*** Error: No camera found. ***')).toBe(false);
  });
});

describe('assertSafeArgs', () => {
  it('lets listing and download arguments through', () => {
    expect(() => assertSafeArgs(['--get-file', '1'])).not.toThrow();
    expect(() =>
      assertSafeArgs([
        '--port',
        'usb:001,004',
        '--folder',
        '/store_00010001/DCIM/100NIKON',
        '--get-file',
        '1-3',
        '--filename',
        '%f.%C',
      ]),
    ).not.toThrow();
  });

  it('refuses a forbidden flag, also with a value or a longer name', () => {
    expect(() => assertSafeArgs(['--delete-all-files'])).toThrow('forbidden gphoto2 argument');
    for (const arg of [
      ...FORBIDDEN_GPHOTO2_ARGS,
      '--delete-file=1',
      '--capture-image-and-download',
      '--set-config-value=iso=100',
    ]) {
      expect(() => assertSafeArgs(['--port', 'usb:001,004', arg])).toThrow(
        'forbidden gphoto2 argument',
      );
    }
  });

  it('refuses upload, directory and tethered or sound capture flags', () => {
    expect(() => assertSafeArgs(['--upload-file', '/w/DSC_0001.JPG'])).toThrow(
      'forbidden gphoto2 argument',
    );
    expect(() => assertSafeArgs(['--folder', '/store_00010001/DCIM', '-r', '100NIKON'])).toThrow(
      'forbidden gphoto2 argument',
    );
    expect(() => assertSafeArgs(['--capture-tethered'])).toThrow('forbidden gphoto2 argument');
  });

  it('refuses event waiting, --no-keep, the shell and a hook script, which delete captures or run anything', () => {
    for (const arg of ['--wait-event-and-download', '--wait-event=5s', '--no-keep', '--shell', '--hook-script=/tmp/x.sh']) {
      expect(() => assertSafeArgs(['--port', 'usb:001,004', arg])).toThrow('forbidden gphoto2 argument');
    }
  });

  it('refuses a cluster of short options, which could hide a forbidden one', () => {
    for (const arg of ['-qD', '-Ld', '-LR']) {
      expect(() => assertSafeArgs(['--port', 'usb:001,004', arg])).toThrow('forbidden gphoto2 argument');
    }
    expect(() => assertSafeArgs(['-L', '-q'])).not.toThrow();
  });

  it('does not mistake a value for a short forbidden flag', () => {
    expect(() =>
      assertSafeArgs([
        '--port',
        'usb:001,004',
        '--folder',
        '/store_00010001/DCIM/100NIKON',
        '--get-file',
        '1',
        '--filename',
        '/w/DCIM/100NIKON/DSC_0001.JPG',
      ]),
    ).not.toThrow();
  });
});
