import { CSV_HEADER, manifestToCsv, parseManifestCsv } from './manifest-csv.ts';
import type { JobManifest, ManifestFile } from './manifest-data.ts';

const entry = (more: Partial<ManifestFile> = {}): ManifestFile => ({
  relpath: 'DCIM/100AIM/AIM00001.JPG',
  size: 1234,
  mtime: '2026-10-23T14:30:12.000Z',
  kind: 'photo',
  hashes: {},
  locations: [],
  ...more,
});

const documentOf = (files: ManifestFile[], id = 12): JobManifest => ({
  schema_version: 1,
  job: { id, volume_id: 'vol', card: 'Card', started_at: '2026-10-23T14:30:12.000Z', host: 'aim', app_version: '1', idempotency_key: 'k' },
  files,
});

describe('the manifest CSV', () => {
  it('starts with the header, one row per entry, CRLF line ends and a final one (RFC 4180)', () => {
    const text = manifestToCsv(documentOf([entry(), entry({ relpath: 'DCIM/100AIM/AIM00002.JPG' })]));
    const lines = text.split('\r\n');
    expect(lines[0]).toBe(CSV_HEADER);
    expect(CSV_HEADER).toBe('job_id,relpath,size,mtime,taken_at,kind,variant,derived_from,xxh128,sha1,locations');
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe('');
    expect(lines[1]).toBe('12,DCIM/100AIM/AIM00001.JPG,1234,2026-10-23T14:30:12.000Z,,photo,,,,,');
  });

  it('writes every field of an entry, the locations as exporter=status[:verified][@location] joined by semicolons', () => {
    const text = manifestToCsv(
      documentOf([
        entry({
          taken_at: '2026-10-23T14:30:12',
          variant: 'proxy',
          derived_from: 'DCIM/100AIM/AIM00001.MP4',
          kind: 'video',
          hashes: { xxh128: 'a'.repeat(32), sha1: 'b'.repeat(40) },
          locations: [
            { exporter_id: 'nas', status: 'done', location: '/photos/a.jpg', verified: true },
            { exporter_id: 'hook', status: 'skipped' },
            { exporter_id: 'cloud', status: 'failed', verified: false },
          ],
        }),
      ]),
    );
    expect(text.split('\r\n')[1]).toBe(
      `12,DCIM/100AIM/AIM00001.JPG,1234,2026-10-23T14:30:12.000Z,2026-10-23T14:30:12,video,proxy,DCIM/100AIM/AIM00001.MP4,${'a'.repeat(32)},${'b'.repeat(40)},nas=done:verified@/photos/a.jpg;hook=skipped;cloud=failed:unverified`,
    );
  });

  it('quotes a field with a comma, a quote or a line break, doubling the quotes', () => {
    const text = manifestToCsv(documentOf([entry({ relpath: 'DCIM/a,"b"\nc.JPG' })]));
    expect(text.split('\r\n').slice(1).join('\r\n')).toBe(`12,"DCIM/a,""b""\nc.JPG",1234,2026-10-23T14:30:12.000Z,,photo,,,,,\r\n`);
  });

  it('reads back exactly the entries it wrote, the characters that delimit a field included', () => {
    const files = [
      entry(),
      entry({
        relpath: 'DCIM/we,ird "name"\r\nwith breaks.JPG',
        taken_at: '2026-10-23T14:30:12',
        hashes: { xxh128: 'c'.repeat(32) },
        locations: [
          { exporter_id: 'a;b=c%d', status: 'done', location: '/x/y;z%41@w,"q".jpg', verified: true },
          { exporter_id: 'plain', status: 'failed', verified: false },
          { exporter_id: 'third', status: 'skipped', location: 'https://h/p?q=1;2' },
        ],
      }),
      entry({ relpath: 'DCIM/100AIM/AIM00001.JPG', variant: 'proxy', derived_from: 'DCIM/100AIM/AIM00001.MP4', kind: 'video', size: 0 }),
    ];
    expect(parseManifestCsv(manifestToCsv(documentOf(files, 31)))).toEqual({ jobId: 31, files });
  });

  it('writes a cell that a spreadsheet would run as a formula with a leading quote, in a quoted field (R614)', () => {
    const lines = manifestToCsv(
      documentOf([
        entry({ relpath: '=SUM(1)' }),
        entry({ relpath: '-1.JPG' }),
        entry({ relpath: '+x' }),
        entry({ relpath: '@x' }),
        entry({ relpath: '\tx' }),
        entry({ relpath: "'=x" }),
        entry({ relpath: 'a=b' }),
      ]),
    ).split('\r\n');
    expect(lines.slice(1, 8).map((l) => l.split(',')[1])).toEqual([`"'=SUM(1)"`, `"'-1.JPG"`, `"'+x"`, `"'@x"`, `"'\tx"`, `"''=x"`, 'a=b']);
  });

  it('escapes every text column, not the relpath alone, and leaves the numbers alone', () => {
    const text = manifestToCsv(
      documentOf([
        entry({
          relpath: '=a',
          taken_at: '-2026',
          variant: '+proxy',
          derived_from: '@src',
          hashes: { xxh128: '=x', sha1: '-y' },
          locations: [{ exporter_id: '-nas', status: 'done', location: '=/x' }],
        }),
      ]),
    );
    expect(text.split('\r\n')[1]).toBe(
      `12,"'=a",1234,2026-10-23T14:30:12.000Z,"'-2026",photo,"'+proxy","'@src","'=x","'-y","'-nas=done@=/x"`,
    );
  });

  it('reads the escaped cells back as they were, a value that starts with a quote included', () => {
    const files = [
      entry({ relpath: '=SUM(1)' }),
      entry({ relpath: '-1.JPG', derived_from: '@x', variant: '+v', taken_at: '\t1' }),
      entry({ relpath: "'=x" }),
      entry({ relpath: "''-x" }),
      entry({ relpath: "'plain" }),
      entry({
        hashes: { xxh128: '=h', sha1: '-s' },
        locations: [
          { exporter_id: '-nas', status: 'done', location: '=/x;y' },
          { exporter_id: '@b', status: 'failed' },
        ],
      }),
    ];
    expect(parseManifestCsv(manifestToCsv(documentOf(files)))).toEqual({ jobId: 12, files });
  });

  it('reads a file with plain line feeds, and one without the final line end', () => {
    const text = manifestToCsv(documentOf([entry()])).replaceAll('\r\n', '\n').trimEnd();
    expect(parseManifestCsv(text)).toEqual({ jobId: 12, files: [entry()] });
  });

  it.each([
    ['not a manifest', 'hello\nworld'],
    ['a header only', CSV_HEADER],
    ['a row of the wrong width', `${CSV_HEADER}\n12,a,1`],
    ['a size that is no number', `${CSV_HEADER}\n12,a,big,2026-10-23T14:30:12.000Z,,photo,,,,,`],
    ['a kind that is none', `${CSV_HEADER}\n12,a,1,2026-10-23T14:30:12.000Z,,document,,,,,`],
    ['a status that is none', `${CSV_HEADER}\n12,a,1,2026-10-23T14:30:12.000Z,,photo,,,,,nas=maybe`],
    ['rows of two jobs', `${CSV_HEADER}\n12,a,1,2026-10-23T14:30:12.000Z,,photo,,,,,\n13,b,1,2026-10-23T14:30:12.000Z,,photo,,,,,`],
    ['a quote that never closes', `${CSV_HEADER}\n12,"a,1,2026-10-23T14:30:12.000Z,,photo,,,,,`],
  ])('reads %s as no manifest', (_what, text) => {
    expect(parseManifestCsv(text)).toBeUndefined();
  });
});
