import type { TreeNode } from '@aim/core/layout';
import type { JobFileItem } from '../../server/queries.ts';
import { FilesTab } from './FilesTab.tsx';

type ExportResult = JobFileItem['results'][number];

const counts = { all: 340, pending: 0, imported: 118, partial: 0, failed: 0, skipped: 210, ignored: 12, cancelled: 0 };
const exporters = [
  { id: 'nas', name: 'NAS', type: 'folder' },
  { id: 'photos', name: 'Immich', type: 'immich', url: 'http://immich.lan:2283' },
  { id: 'cli', name: 'CLI', type: 'immich-cli', url: 'https://photos.example.org/' },
  { id: 'old', name: 'Old', type: 'immich' },
  { id: 'b2', name: 'B2', type: 'rclone' },
];
const FILES = { method: 'GET', pathname: '/api/jobs/1/files' };

const file = (o: Partial<JobFileItem> = {}): JobFileItem => ({
  id: 7,
  job_id: 1,
  relpath: 'DCIM/100MSDCF/DSC04512.ARW',
  size: 24_100_000,
  mtime: null,
  taken_at: '2026-10-01T10:04:59',
  camera: 'ILCE-7M3',
  thumb: 0,
  checksum: '3f2a9c',
  status: 'imported',
  reason: null,
  previous_job_id: null,
  error: null,
  support: null,
  merged_head: null,
  results: [],
  ...o,
});
const result = (o: Partial<ExportResult>): ExportResult => ({
  job_id: 1,
  file_rowid: 7,
  exporter_id: 'nas',
  status: 'done',
  location: null,
  verified: 0,
  error: null,
  variant: null,
  ...o,
});
const page = (items: JobFileItem[], o: Record<string, unknown> = {}) => ({
  items,
  total: items.length,
  counts,
  page: 1,
  per_page: 200,
  ...o,
});
const skipped = file({ id: 8, relpath: 'DCIM/100MSDCF/DSC04513.ARW', status: 'skipped', reason: 'already_imported', previous_job_id: 3 });
const tree: TreeNode = {
  name: '/',
  count: 3,
  children: [
    {
      name: 'DCIM',
      count: 3,
      children: [
        { name: '100MSDCF', count: 2 },
        { name: '101MSDCF', count: 1 },
      ],
    },
  ],
};

/** The filter group's text after its screen-reader legend: the counts line as it reads on screen. */
function countsLine($group: JQuery): string {
  return $group.text().replace(/^Filter by state/, '');
}

/**
 * Observes the list requests whose query holds `query` under an alias of their own (R618). `cy.wait('@files')` takes the
 * next request of any kind, so on a loaded machine a late earlier request (the first load) can answer the wait meant for the
 * filter's, and an assertion on that request's URL then never changes. Register it before the click that sends the request;
 * it only observes, the generic intercept still replies.
 */
function watchQuery(alias: string, query: Record<string, string>): void {
  cy.intercept({ ...FILES, query }).as(alias);
}

function mountTab(o: Partial<{ counts: Record<string, number>; dropJob: boolean }> = {}): void {
  cy.mount(<FilesTab jobId={1} counts={o.counts ?? counts} exporters={exporters} dropJob={o.dropJob} />);
}

describe('<FilesTab>', () => {
  it('shows the counts line exactly, with All pressed', () => {
    cy.intercept(FILES, { body: page([file()]) }).as('files');
    mountTab();
    cy.wait('@files').its('request.url').should('not.match', /status=|q=|view=/);
    cy.contains('legend', 'Filter by state')
      .parent('fieldset')
      .should(($group) => {
        expect(countsLine($group)).to.equal('All 340 · Imported 118 · Skipped 210 · Ignored 12 · Failed 0');
      });
    cy.contains('legend', 'View').parent('fieldset').find('button').should('have.length', 2);
    cy.contains('button', 'All 340').should('have.attr', 'aria-pressed', 'true');
    cy.contains('button', 'Skipped 210').should('have.attr', 'aria-pressed', 'false');
    cy.contains('a', 'Download CSV').should('have.attr', 'href', '/api/jobs/1/files?format=csv');
  });

  it('adds Partial to the counts line only when some files are partial', () => {
    cy.intercept(FILES, { body: page([]) });
    mountTab({ counts: { ...counts, partial: 3 } });
    cy.contains('legend', 'Filter by state')
      .parent('fieldset')
      .should(($group) => {
        expect(countsLine($group)).to.equal('All 340 · Imported 118 · Partial 3 · Skipped 210 · Ignored 12 · Failed 0');
      });
  });

  it('leaves Skipped out of the counts line when nothing was skipped: there is nothing to filter to', () => {
    cy.intercept(FILES, { body: page([file()]) });
    mountTab({ counts: { ...counts, skipped: 0 } });
    cy.contains('legend', 'Filter by state')
      .parent('fieldset')
      .should(($group) => {
        expect(countsLine($group)).to.equal('All 340 · Imported 118 · Ignored 12 · Failed 0');
      });
    cy.contains('button', /^Skipped/).should('not.exist');
    cy.contains('legend', 'Filter by state').parent('fieldset').find('button').should('have.length', 4);
  });

  describe('on a drop-folder job, whose already imported files have no rows (R245, R292, R300)', () => {
    // All counts the listed rows only: the 210 skipped files are counted by the job, not listed.
    const dropCounts = { ...counts, all: 130, skippedUnlisted: 210 };
    // One skipped file is listed (a new file every exporter found at the destination), 209 are not.
    const mixedCounts = { ...counts, all: 131, skippedUnlisted: 209 };

    it('reads Listed N and Skipped N (not listed) in the counts line', () => {
      cy.intercept(FILES, { body: page([file()]) });
      mountTab({ counts: dropCounts, dropJob: true });
      cy.contains('legend', 'Filter by state')
        .parent('fieldset')
        .should(($group) => {
          expect(countsLine($group)).to.equal('Listed 130 · Imported 118 · Skipped 210 (not listed) · Ignored 12 · Failed 0');
        });
    });

    it('shows Skipped as plain text, not a button: there is nothing to filter to', () => {
      cy.intercept(FILES, { body: page([file()]) });
      mountTab({ counts: dropCounts, dropJob: true });
      cy.contains('Skipped 210 (not listed)').should('match', 'span').and('not.have.attr', 'tabindex');
      cy.contains('button', /^Skipped/).should('not.exist');
      cy.contains('legend', 'Filter by state').parent('fieldset').find('button').should('have.length', 4);
    });

    it('requests nothing when the Skipped text is clicked: the next request is the next filter’s', () => {
      cy.intercept(FILES, { body: page([file()]) }).as('files');
      watchQuery('imported', { status: 'imported' });
      mountTab({ counts: dropCounts, dropJob: true });
      cy.wait('@files');
      cy.contains('Skipped 210 (not listed)').click();
      cy.contains('button', 'Imported 118').click();
      cy.wait('@imported').its('request.url').should('include', 'status=imported');
      // Clicking the Skipped text sent nothing: no request asked for skipped, and the filter's own went once.
      cy.get<Array<{ request: { query: Record<string, unknown> } }>>('@files.all').should(($calls) => {
        const statuses = $calls.map((call) => call.request.query.status);
        expect(statuses, 'the status of each list request').not.to.include('skipped');
        expect(statuses.filter((status: unknown) => status === 'imported'), 'requests for imported').to.have.length(1);
      });
      cy.contains('button', 'Listed 130').should('have.attr', 'aria-pressed', 'false');
    });

    it('keeps the Skipped button for the listed ones, then the unlisted count in muted text', () => {
      cy.intercept(FILES, { body: page([file()]) });
      mountTab({ counts: mixedCounts, dropJob: true });
      cy.contains('legend', 'Filter by state')
        .parent('fieldset')
        .should(($group) => {
          expect(countsLine($group)).to.equal('Listed 131 · Imported 118 · Skipped 210 (209 not listed) · Ignored 12 · Failed 0');
        });
      cy.contains('button', /^Skipped 210$/).should('exist');
      cy.contains('span', '(209 not listed)').should('have.class', 'text-zinc-600');
    });

    it('describes the Skipped button by its unlisted count, so a screen reader hears both', () => {
      cy.intercept(FILES, { body: page([file()]) });
      mountTab({ counts: mixedCounts, dropJob: true });
      cy.contains('span', '(209 not listed)')
        .should('have.attr', 'id')
        .then((id) => {
          cy.contains('button', /^Skipped 210$/).should('have.attr', 'aria-describedby', id);
        });
    });

    // One mount per `it` (Task 127b, item 14): the scheme is emulated before the mount, and each form
    // of the counts line is checked on its own.
    for (const scheme of ['light', 'dark'] as const) {
      it(`passes axe with the counts line of a job that also lists skipped files, ${scheme} (R343)`, () => {
        cy.intercept(FILES, { body: page([file(), skipped]) });
        cy.emulateColorScheme(scheme);
        mountTab({ counts: mixedCounts, dropJob: true });
        cy.contains('span', '(209 not listed)').should('be.visible');
        cy.get('#file-8').should('be.visible');
        cy.checkA11y();
      });

      it(`passes axe with the counts line of a job that lists no skipped files, ${scheme} (R343)`, () => {
        cy.intercept(FILES, { body: page([file(), skipped]) });
        cy.emulateColorScheme(scheme);
        mountTab({ counts: dropCounts, dropJob: true });
        cy.contains('span', 'Skipped 210 (not listed)').should('be.visible');
        cy.get('#file-8').should('be.visible');
        cy.checkA11y();
      });
    }

    it('filters to the listed skipped rows from that button', () => {
      cy.intercept(FILES, (req) => req.reply(page(req.query.status === 'skipped' ? [skipped] : [file()]))).as('files');
      watchQuery('skipped', { status: 'skipped' });
      mountTab({ counts: mixedCounts, dropJob: true });
      cy.wait('@files');
      cy.contains('button', 'Skipped 210').click();
      cy.wait('@skipped').its('request.url').should('include', 'status=skipped');
      cy.contains('button', 'Skipped 210').should('have.attr', 'aria-pressed', 'true');
      cy.get('#file-8').should('exist');
    });

    it('shows only the button, and All, when every skipped file is listed', () => {
      cy.intercept(FILES, { body: page([file()]) });
      mountTab({ counts: { ...counts, skippedUnlisted: 0 }, dropJob: true });
      cy.contains('legend', 'Filter by state')
        .parent('fieldset')
        .should(($group) => {
          expect(countsLine($group)).to.equal('All 340 · Imported 118 · Skipped 210 · Ignored 12 · Failed 0');
        });
      cy.contains('button', /^Skipped 210$/).should('not.have.attr', 'aria-describedby');
    });

    it('leaves Skipped out, and reads All, when nothing was skipped: a folder’s first import (decision 5 of Task 126)', () => {
      cy.intercept(FILES, { body: page([file()]) });
      mountTab({ counts: { ...counts, all: 130, skipped: 0, skippedUnlisted: 0 }, dropJob: true });
      cy.contains('legend', 'Filter by state')
        .parent('fieldset')
        .should(($group) => {
          expect(countsLine($group)).to.equal('All 130 · Imported 118 · Ignored 12 · Failed 0');
        });
      cy.contains('button', /^Skipped/).should('not.exist');
    });
  });

  it('lists the files one line each: path in mono, size, state badge and reason, anchored by rowid', () => {
    cy.intercept(FILES, { body: page([file(), skipped, file({ id: 9, relpath: 'DCIM/x.MP4', status: 'failed' })]) });
    mountTab();
    cy.get('#file-7 td').then((cells) => {
      expect([...cells].slice(0, 4).map((c) => c.textContent)).to.deep.equal([
        'DCIM/100MSDCF/DSC04512.ARW',
        '24.1 MB',
        'imported',
        '',
      ]);
    });
    cy.get('#file-7 td').first().should('have.class', 'font-mono');
    cy.get('#file-7 td').eq(1).should('have.class', 'num');
    cy.get('#file-7 [data-tone]').should('have.attr', 'data-tone', 'ok');
    cy.get('#file-8 [data-tone]').should('have.attr', 'data-tone', 'warn');
    cy.get('#file-8').should('contain.text', 'already_imported');
    cy.get('#file-9 [data-tone]').should('have.attr', 'data-tone', 'fail');
  });

  it('requests status=skipped when Skipped is clicked, and the csv link follows', () => {
    cy.intercept(FILES, (req) => req.reply(page(req.query.status === 'skipped' ? [skipped] : [file()]))).as('files');
    watchQuery('skipped', { status: 'skipped' });
    mountTab();
    cy.wait('@files');
    cy.contains('button', 'Skipped 210').click();
    cy.wait('@skipped').its('request.url').should('include', 'status=skipped');
    cy.contains('button', 'Skipped 210').should('have.attr', 'aria-pressed', 'true');
    cy.contains('button', 'All 340').should('have.attr', 'aria-pressed', 'false');
    cy.get('#file-8').should('exist');
    cy.get('#file-7').should('not.exist');
    cy.contains('a', 'Download CSV').should('have.attr', 'href', '/api/jobs/1/files?format=csv&status=skipped');
  });

  it('requests q= once typing in the search box settles', () => {
    cy.intercept(FILES, { body: page([file()]) }).as('files');
    watchQuery('search', { q: '*' });
    mountTab();
    cy.wait('@files');
    cy.get('input[placeholder="Filename contains…"]').type('DSC0451');
    cy.wait('@search').its('request.url').should('include', 'q=DSC0451');
    // Debounced: one request for the whole word, not one per letter.
    cy.get('@search.all').should('have.length', 1);
    cy.contains('a', 'Download CSV').should('have.attr', 'href', '/api/jobs/1/files?format=csv&q=DSC0451');
  });

  it('requests view=tree on the toggle and renders the nested folders', () => {
    cy.intercept(FILES, (req) => req.reply(req.query.view === 'tree' ? { tree, counts } : page([file()]))).as('files');
    watchQuery('tree', { view: 'tree' });
    mountTab();
    cy.wait('@files');
    cy.contains('button', 'Tree').click();
    cy.wait('@tree').its('request.url').should('include', 'view=tree');
    cy.contains('button', 'Tree').should('have.attr', 'aria-pressed', 'true');
    cy.get('table').should('not.exist');
    cy.contains('li', 'DCIM/').within(() => {
      cy.get('ul > li').should('have.length', 2);
      cy.contains('li', '100MSDCF/').should('contain.text', '2');
      cy.contains('li', '101MSDCF/').should('contain.text', '1');
    });
    cy.contains('li', 'DCIM/').should('have.class', 'font-mono');
    cy.contains(/^\/$/).should('not.exist'); // the root's own name
    cy.contains('button', 'List').click();
    cy.get('#file-7').should('exist');
  });

  it('opens a row’s details from the API: capture date, camera, checksum and each exporter’s result', () => {
    cy.intercept(FILES, { body: page([file()]) });
    cy.intercept(
      { method: 'GET', pathname: '/api/jobs/1/files/7' },
      {
        body: file({
          error: 'Immich: HTTP 500\nupload refused',
          results: [
            result({ location: '/photos/2026/10/01/DSC04512.ARW', verified: 1 }),
            result({ exporter_id: 'photos', status: 'failed', error: 'HTTP 500' }),
          ],
        }),
      },
    ).as('detail');
    mountTab();
    cy.get('#file-7').contains('See details…').click();
    cy.wait('@detail');
    cy.get('#file-7').within(() => {
      cy.contains('2026-10-01 10:04:59').should('be.visible');
      cy.contains('ILCE-7M3').should('be.visible');
      cy.contains('3f2a9c').should('have.class', 'font-mono');
      cy.contains('th', 'Verified').should('be.visible');
      cy.contains('tr', 'NAS').within(() => {
        cy.contains('/photos/2026/10/01/DSC04512.ARW').should('have.class', 'font-mono');
        cy.contains('td', 'done').should('exist');
        cy.contains('td', 'yes').should('exist');
      });
      cy.contains('tr', 'Immich').should('contain.text', 'failed').and('contain.text', 'HTTP 500');
      cy.contains('Immich: HTTP 500').should('have.class', 'whitespace-pre-wrap').and('have.class', 'font-mono');
    });
    // Closing and opening again does not fetch again.
    cy.get('#file-7').contains('See details…').click().click();
    cy.get('@detail.all').should('have.length', 1);
  });

  it('links an Immich result to its asset, and any http(s) location; a path stays mono text (R110)', () => {
    const asset = '5f1c9b2e-0d4a-4c1e-9f3a-2b7d8e6c4a10';
    const b2 = 'https://f000.backblazeb2.com/file/photos/DSC04512.ARW';
    cy.intercept(FILES, { body: page([file()]) });
    cy.intercept(
      { method: 'GET', pathname: '/api/jobs/1/files/7' },
      {
        body: file({
          results: [
            result({ location: '/photos/2026/10/01/DSC04512.ARW', verified: 1 }),
            result({ exporter_id: 'photos', location: asset, verified: 1 }),
            result({ exporter_id: 'cli', location: 'c0ffee' }),
            result({ exporter_id: 'old', location: 'beef' }),
            result({ exporter_id: 'b2', location: b2 }),
          ],
        }),
      },
    ).as('detail');
    mountTab();
    cy.get('#file-7').contains('See details…').click();
    cy.wait('@detail');
    cy.get('#file-7').within(() => {
      cy.contains('tr', 'Immich')
        .find('a')
        .should('have.text', asset)
        .and('have.attr', 'href', `http://immich.lan:2283/photos/${asset}`)
        .and('have.attr', 'target', '_blank')
        .and('have.attr', 'rel', 'noreferrer');
      cy.contains('tr', 'Immich').find('td').eq(2).should('have.class', 'font-mono');
      // The CLI twin links the same way; a trailing slash on the instance url is not doubled.
      cy.contains('tr', 'CLI').find('a').should('have.attr', 'href', 'https://photos.example.org/photos/c0ffee');
      // Without an instance url there is nothing to link to.
      cy.contains('tr', 'Old').find('a').should('not.exist');
      cy.contains('tr', 'Old').should('contain.text', 'beef');
      cy.contains('tr', 'B2').find('a').should('have.attr', 'href', b2).and('have.attr', 'target', '_blank').and('have.text', b2);
      cy.contains('tr', 'NAS').find('a').should('not.exist');
      cy.contains('tr', 'NAS').contains('td', '/photos/2026/10/01/DSC04512.ARW').should('have.class', 'font-mono');
    });
  });

  it('fits a phone screen: the asset link wraps, and the files table scrolls in place instead of the page', () => {
    const asset = '5f1c9b2e-0d4a-4c1e-9f3a-2b7d8e6c4a10';
    cy.intercept(FILES, { body: page([file()]) });
    cy.intercept(
      { method: 'GET', pathname: '/api/jobs/1/files/7' },
      { body: file({ results: [result({ exporter_id: 'photos', location: asset, verified: 1 })] }) },
    ).as('detail');
    cy.viewport(320, 640);
    cy.mount(
      <div className="mx-auto max-w-5xl px-4">
        <FilesTab jobId={1} counts={counts} exporters={exporters} />
      </div>,
    );
    cy.get('#file-7').contains('See details…').click();
    cy.wait('@detail');
    // Scrolled to inside the table, the link shows whole: it wraps rather than running off the screen.
    cy.get('#file-7').contains('a', asset).scrollIntoView();
    cy.get('#file-7').contains('a', asset).should('be.visible').and(($a) => {
      const box = $a[0]!.getBoundingClientRect();
      expect(box.left).to.be.at.least(0);
      expect(box.right).to.be.at.most(320);
    });
    cy.document().should((doc) => {
      expect(doc.documentElement.scrollWidth).to.be.at.most(doc.documentElement.clientWidth);
    });
  });

  it('shows a derived file’s result beside the original’s, labelled by its variant, its link without the prefix (R139)', () => {
    const asset = '5f1c9b2e-0d4a-4c1e-9f3a-2b7d8e6c4a10';
    const proxyAsset = '0b9e4d2c-7a1f-4e3b-8c5d-6f2a1e9b7c40';
    cy.window().then((win) => {
      cy.spy(win.console, 'error').as('consoleError'); // React reports duplicate keys here
    });
    cy.intercept(FILES, { body: page([file({ relpath: 'DCIM/100MSDCF/MOV00004.MP4' })]) });
    cy.intercept(
      { method: 'GET', pathname: '/api/jobs/1/files/7' },
      {
        body: file({
          relpath: 'DCIM/100MSDCF/MOV00004.MP4',
          results: [
            result({ location: '/photos/2026/10/01/MOV00004.MP4', verified: 1 }),
            result({ exporter_id: 'photos', location: asset, verified: 1 }),
            result({ exporter_id: 'b2', location: 'b2:photos/2026/MOV00004.MP4' }),
            result({ location: 'proxy:/photos/proxy/2026/10/01/MOV00004.mp4', verified: 1 }),
            result({ exporter_id: 'photos', location: `proxy:${proxyAsset}`, verified: 1 }),
            result({ exporter_id: 'b2', location: 'proxy:b2:photos/proxy/MOV00004.mp4' }),
          ],
        }),
      },
    ).as('detail');
    mountTab();
    cy.get('#file-7').contains('See details…').click();
    cy.wait('@detail');
    cy.get('#file-7').within(() => {
      cy.get('tbody tr').should('have.length', 6);
      // The originals' rows are as they were: no label, the location whole.
      cy.contains('tr', asset).find('a').should('have.attr', 'href', `http://immich.lan:2283/photos/${asset}`).and('have.text', asset);
      cy.contains('tr', '/photos/2026/10/01/MOV00004.MP4').find('td').eq(2).should('have.text', '/photos/2026/10/01/MOV00004.MP4');
      cy.contains('tr', 'b2:photos/2026/MOV00004.MP4').find('td').eq(2).should('have.text', 'b2:photos/2026/MOV00004.MP4');
      // The proxy's: its variant as a muted label before the location, which links without the prefix.
      cy.contains('tr', proxyAsset).within(() => {
        cy.get('td').eq(0).should('have.text', 'Immich');
        cy.get('td').eq(2).find('span').should('have.text', 'proxy').and('have.class', 'text-zinc-600');
        cy.get('a').should('have.text', proxyAsset).and('have.attr', 'href', `http://immich.lan:2283/photos/${proxyAsset}`);
      });
      cy.contains('tr', '/photos/proxy/2026/10/01/MOV00004.mp4').within(() => {
        cy.get('td').eq(0).should('have.text', 'NAS');
        cy.get('td').eq(2).should('have.text', 'proxy/photos/proxy/2026/10/01/MOV00004.mp4').find('span').should('have.text', 'proxy');
      });
      cy.contains('tr', 'b2:photos/proxy/MOV00004.mp4').find('td').eq(2).find('span').should('have.text', 'proxy');
      cy.contains('proxy:').should('not.exist');
    });
    // The CT dev server's own HMR client may log at any time; nothing else may.
    cy.get('@consoleError')
      .its('args')
      .should((args: unknown[][]) => {
        const logged = args.map((a) => a.map(String).join(' ')).filter((line) => !line.startsWith('[webpack-dev-server]'));
        expect(logged).to.deep.equal([]);
      });
  });

  it('labels a failed derived file’s result by its variant, with no location and no link (R143)', () => {
    cy.intercept(FILES, { body: page([file({ relpath: 'DCIM/100MSDCF/MOV00004.MP4', status: 'failed' })]) });
    cy.intercept(
      { method: 'GET', pathname: '/api/jobs/1/files/7' },
      {
        body: file({
          relpath: 'DCIM/100MSDCF/MOV00004.MP4',
          status: 'failed',
          results: [
            result({ location: '/photos/2026/10/01/MOV00004.MP4', verified: 1 }),
            result({ status: 'failed', location: 'proxy:', error: 'No space left on device' }),
            result({ exporter_id: 'photos', status: 'failed', location: 'proxy:', error: 'HTTP 500' }),
          ],
        }),
      },
    ).as('detail');
    mountTab();
    cy.get('#file-7').contains('See details…').click();
    cy.wait('@detail');
    cy.get('#file-7').within(() => {
      cy.get('tbody tr').should('have.length', 3);
      cy.contains('tr', '/photos/2026/10/01/MOV00004.MP4').find('td').eq(2).should('have.text', '/photos/2026/10/01/MOV00004.MP4');
      cy.contains('tr', 'No space left on device').within(() => {
        cy.get('td').eq(0).should('have.text', 'NAS');
        cy.get('td').eq(2).should('have.text', 'proxy—').find('span').should('have.text', 'proxy');
      });
      // An Immich exporter links an asset id: an empty one would link the instance's /photos/ page.
      cy.contains('tr', 'HTTP 500').within(() => {
        cy.get('td').eq(0).should('have.text', 'Immich');
        cy.get('td').eq(2).should('have.text', 'proxy—');
        cy.get('a').should('not.exist');
      });
      cy.contains('proxy:').should('not.exist');
    });
  });

  it('links an already imported file to the job that imported it', () => {
    cy.intercept(FILES, { body: page([skipped]) });
    cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/8' }, { body: skipped }).as('detail');
    mountTab();
    cy.get('#file-8').contains('See details…').click();
    cy.wait('@detail');
    cy.get('#file-8').contains('a', 'Already imported in job #3').should('have.attr', 'href', '/jobs/3');
  });

  it('says in its details why a file no exporter takes was skipped', () => {
    const untaken = file({ id: 9, relpath: 'FOLDER01/ZOOM0001.WAV', status: 'skipped', reason: 'not_taken' });
    cy.intercept(FILES, { body: page([untaken]) });
    cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/9' }, { body: untaken }).as('detail');
    mountTab();
    cy.get('#file-9').contains('See details…').click();
    cy.wait('@detail');
    cy.get('#file-9').should('contain.text', 'No exporter of this job takes this kind of file.').and('not.contain.text', 'Immich');
  });

  it('says in its details which file a duplicate is identical to, with the job when an earlier one imported it', () => {
    const inJob = file({ id: 10, relpath: 'DCIM/200A/IMG_0001.JPG', status: 'skipped', reason: 'duplicate', error: 'DCIM/100A/IMG_0001.JPG', previous_job_id: null });
    const earlier = file({ id: 11, relpath: 'DCIM/100B/IMG_0001.JPG', status: 'skipped', reason: 'duplicate', error: 'DCIM/100A/IMG_0001.JPG (job 3)', previous_job_id: 3 });
    cy.intercept(FILES, { body: page([inJob, earlier]) });
    cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/10' }, { body: inJob }).as('inJob');
    cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/11' }, { body: earlier }).as('earlier');
    mountTab();
    cy.get('#file-10').contains('See details…').click();
    cy.wait('@inJob');
    cy.get('#file-10').should('contain.text', 'Identical to DCIM/100A/IMG_0001.JPG').and('not.contain.text', 'already imported');
    cy.get('#file-11').contains('See details…').click();
    cy.wait('@earlier');
    cy.get('#file-11').should('contain.text', 'Identical to DCIM/100A/IMG_0001.JPG (job 3), already imported');
    // The twin's name is no error: the detail does not show it in the failure style.
    cy.get('#file-11 p.font-mono').should('not.exist');
  });

  // 157: the worker writes a null previous_job_id for a twin in this job and for a twin an earlier job imported without an id,
  // so the text must not say "in this job".
  it('does not claim a duplicate without a previous job is in this job', () => {
    const noId = file({ id: 13, relpath: 'DCIM/200A/IMG_0003.JPG', status: 'skipped', reason: 'duplicate', error: 'DCIM/100A/IMG_0003.JPG', previous_job_id: null });
    cy.intercept(FILES, { body: page([noId]) });
    cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/13' }, { body: noId }).as('noId');
    mountTab();
    cy.get('#file-13').contains('See details…').click();
    cy.wait('@noId');
    cy.get('#file-13').should(($row) => {
      const text = $row.text();
      expect(text).to.contain('Identical to DCIM/100A/IMG_0003.JPG');
      expect(text).not.to.contain('in this job');
      expect(text).not.to.contain('already imported');
    });
  });

  it('says in its details which merged file replaced a group member, and shows no failure for it', () => {
    const member = file({ id: 12, relpath: 'DCIM/100A/IMG_0002.JPG', status: 'skipped', reason: 'merged', error: 'DCIM/100A/IMG_0001.timelapse.mp4 (timelapse)', previous_job_id: null });
    cy.intercept(FILES, { body: page([member]) });
    cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/12' }, { body: member }).as('member');
    mountTab();
    cy.get('#file-12').contains('merged');
    cy.get('#file-12').contains('See details…').click();
    cy.wait('@member');
    cy.get('#file-12').should('contain.text', 'Merged into DCIM/100A/IMG_0001.timelapse.mp4 (timelapse)');
    cy.get('#file-12 p.font-mono').should('not.exist');
  });

  it('shows a failed detail fetch inline', () => {
    cy.intercept(FILES, { body: page([file()]) });
    cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/7' }, { statusCode: 404, body: { error: 'File not found' } });
    mountTab();
    cy.get('#file-7').contains('See details…').click();
    cy.get('#file-7 [role=alert]').should('contain.text', 'File not found');
  });

  it('pages a long list with Prev and Next', () => {
    cy.intercept(FILES, (req) =>
      req.reply(page([file({ id: req.query.page === '2' ? 207 : 7 })], { total: 340, page: Number(req.query.page ?? 1) })),
    ).as('files');
    watchQuery('page2', { page: '2' });
    mountTab();
    cy.wait('@files');
    cy.contains('Showing 1–200 of 340').should('be.visible');
    cy.contains('button', 'Prev').should('be.disabled');
    cy.contains('button', 'Next').click();
    cy.wait('@page2').its('request.url').should('include', 'page=2');
    cy.contains('Showing 201–340 of 340').should('be.visible');
    cy.get('#file-207').should('exist');
    cy.contains('button', 'Next').should('be.disabled');
    cy.contains('button', 'Prev').should('be.enabled');
  });

  // Sprint 18 final review I1: the table and the pager were unmounted from the click until the next page answered, which dropped the
  // keyboard focus to the page and collapsed the page under the reader.
  it('keeps the table, the pager and the keyboard focus on the Next button while the next page loads', () => {
    cy.intercept(FILES, (req) => {
      const second = req.query.page === '2';
      req.reply({ body: page([file({ id: second ? 207 : 7 })], { total: 600, page: second ? 2 : 1 }), delay: second ? 600 : 0 });
    });
    mountTab();
    cy.get('#file-7').should('exist');
    cy.contains('button', 'Next').focus();
    cy.focused().click();
    // Not `cy.contains('Loading…')`: a closed row's details hold a hidden "Loading…" of their own.
    cy.get('[data-files-loading]').should('have.text', 'Loading…').and('have.attr', 'aria-live', 'polite');
    cy.get('#file-7').should('exist');
    cy.get('#file-7').closest('[aria-busy]').should('have.attr', 'aria-busy', 'true'); // the rows drawn are the last answered
    cy.contains('Showing 1–200 of 600').should('be.visible');
    cy.focused().should('have.text', 'Next');
    cy.contains('Showing 201–400 of 600').should('be.visible');
    cy.get('#file-207').should('exist');
    cy.get('#file-7').should('not.exist');
    cy.get('[data-files-loading]').should('have.text', '');
    cy.get('#file-207').closest('[aria-busy]').should('have.attr', 'aria-busy', 'false');
    cy.focused().should('have.text', 'Next');
  });

  // The list still drawn while a page loads is inert: its pager's buttons do nothing until the answer, so a press made on it cannot
  // send the page somewhere the page it is waiting for did not.
  it('does nothing when Prev is pressed on the list still drawn while the next page loads', () => {
    cy.intercept(FILES, (req) => {
      const n = Number(req.query.page ?? 1);
      req.reply({ body: page([file({ id: n * 100 })], { total: 600, page: n }), delay: n === 3 ? 600 : 0 });
    }).as('files');
    mountTab();
    cy.get('#file-100').should('exist');
    cy.contains('button', 'Next').click();
    cy.get('#file-200').should('exist');
    cy.contains('button', 'Next').click();
    cy.get('[data-files-loading]').should('have.text', 'Loading…');
    cy.contains('button', 'Prev').click(); // page 2 is still the list drawn, and its Prev is enabled
    cy.get('#file-300').should('exist');
    cy.contains('Showing 401–600 of 600').should('be.visible');
    cy.get('@files.all').should('have.length', 3); // pages 1, 2 and 3: Prev asked for nothing
  });


  it('shows a failed list fetch inline', () => {
    cy.intercept(FILES, { statusCode: 503, body: { error: 'Database busy' } });
    mountTab();
    cy.get('[role=alert]').should('contain.text', 'Database busy');
  });

  it('names each row’s See details… after its file, for a list of the page’s controls', () => {
    cy.intercept(FILES, { body: page([file(), skipped]) });
    mountTab();
    cy.get('#file-7 summary').should('have.text', 'See details… of DCIM/100MSDCF/DSC04512.ARW');
    cy.get('#file-8 summary .sr-only').should('have.text', ' of DCIM/100MSDCF/DSC04513.ARW');
  });

  it('keeps a path at least 10rem wide on a 320 px screen, where the table scrolls sideways instead', () => {
    cy.viewport(320, 640);
    cy.intercept(FILES, { body: page([file()]) });
    mountTab();
    cy.get('#file-7 td').first().should(($path) => {
      expect($path[0]?.getBoundingClientRect().width, 'the path cell').to.be.at.least(160);
    });
    cy.get('#file-7').closest('.overflow-auto').should(($box) => {
      expect($box[0]?.scrollWidth, 'the table, wider than its box').to.be.greaterThan($box[0]?.clientWidth ?? Infinity);
    });
  });

  describe('the row a thumbnail strip click names (aim:show-file, or the URL’s #file-<rowid>)', () => {
    /** A full page of 200 files, rowids `from` to `from` + 199, under `folder`. */
    const fullPage = (folder: string, from = 1): JobFileItem[] =>
      Array.from({ length: 200 }, (_, i) => file({ id: from + i, relpath: `${folder}/DSC${String(from + i).padStart(5, '0')}.ARW` }));
    const setHash = (hash: string) =>
      cy.window().then((win) => {
        win.location.hash = hash;
      });
    /** What a strip tile's click sends the Files tab. */
    const showFile = (rowid: number, skipped = false) =>
      cy.window().then((win) => {
        win.dispatchEvent(new win.CustomEvent('aim:show-file', { detail: { rowid, skipped } }));
      });
    /** Two animation frames: React has run the effects of what it rendered last. */
    const settle = () =>
      cy.window().then((win) => new Cypress.Promise<void>((resolve) => win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()))));
    const scrollBox = () => cy.get('table').parent();

    /** The row is in the window and in the table's scroll box, below the box's sticky header. */
    function inView($row: JQuery): void {
      const row = $row[0]!.getBoundingClientRect();
      const box = $row.closest('div')[0]!.getBoundingClientRect();
      const header = $row.closest('table').find('th')[0]!.getBoundingClientRect();
      expect(row.top, 'top below the sticky header').to.be.at.least(header.bottom);
      expect(row.bottom, 'bottom inside the scroll box').to.be.at.most(box.bottom);
      expect(row.bottom, 'bottom inside the window').to.be.at.most($row[0]!.ownerDocument.defaultView!.innerHeight);
    }

    beforeEach(() => {
      cy.window().then((win) => win.history.replaceState(null, '', win.location.pathname + win.location.search));
      cy.intercept(FILES, (req) => req.reply(page(fullPage(req.query.status === 'imported' ? 'IMPORTED' : 'DCIM')))).as('files');
    });

    it('is scrolled into view once the rows load', () => {
      setHash('file-150');
      mountTab();
      cy.wait('@files');
      cy.get('#file-150').should(inView);
    });

    // The tab used to open page 1 for a hash it mounted with and never scroll to a row on a later page.
    it('asks for the page that holds the row the hash names as the tab mounts, in its first request, and scrolls to it', () => {
      cy.intercept(FILES, (req) =>
        req.reply(
          req.query.around === '207' ? page(fullPage('DCIM', 201), { total: 500, page: 2 }) : page(fullPage('DCIM'), { total: 500, page: Number(req.query.page ?? 1) }),
        ),
      ).as('paged');
      setHash('file-207');
      mountTab();
      cy.wait('@paged').its('request.query').should('deep.equal', { around: '207' });
      cy.get('#file-207').should(inView);
      cy.contains('Showing 201–400 of 500').should('be.visible');
      cy.get('@paged.all').should('have.length', 1);
    });

    it('keeps the Skipped selection for a skipped tile clicked in it, and clears it for any other tile', () => {
      cy.intercept(FILES, (req) => req.reply(page(req.query.status === 'skipped' ? [skipped] : [file(), skipped]))).as('any');
      mountTab();
      cy.get('#file-7').should('exist');
      cy.contains('button', 'Skipped 210').click();
      cy.get('#file-7').should('not.exist');
      showFile(8, true);
      cy.contains('button', 'Skipped 210').should('have.attr', 'aria-pressed', 'true');
      cy.get('#file-8').should('exist');
      showFile(7, false);
      cy.contains('button', 'All 340').should('have.attr', 'aria-pressed', 'true');
      cy.get('#file-7').should('exist');
    });

    it('is scrolled into view, clear of the sticky header, when the hash changes after the rows loaded', () => {
      mountTab();
      cy.get('#file-1').should('exist');
      setHash('file-180');
      cy.get('#file-180').should(inView);
      setHash('file-20');
      cy.get('#file-20').should(inView);
    });

    it('is not scrolled back to when a filter change loads it again', () => {
      watchQuery('imported', { status: 'imported' });
      setHash('file-150');
      mountTab();
      cy.get('#file-150').should(inView);
      scrollBox().scrollTo('top');
      cy.contains('button', 'Imported 118').click();
      // Not '@files': nothing waited for the first load, so that wait would be answered by it (R618).
      cy.wait('@imported').its('request.url').should('include', 'status=imported');
      cy.contains('IMPORTED/DSC00150.ARW').should('exist');
      settle();
      scrollBox().its('0.scrollTop').should('eq', 0);
    });

    it('fetches the page holding the row and scrolls to it', () => {
      cy.intercept(FILES, (req) =>
        req.reply(
          req.query.around === '207'
            ? page(fullPage('DCIM', 201), { total: 500, page: 2 })
            : page(fullPage('DCIM'), { total: 500, page: Number(req.query.page ?? 1) }),
        ),
      ).as('paged');
      watchQuery('around', { around: '207' });
      watchQuery('page3', { page: '3' });
      mountTab();
      cy.wait('@paged');
      cy.get('#file-200').should('exist');
      setHash('file-207');
      cy.wait('@around').its('request.query').should('deep.equal', { around: '207' });
      cy.get('#file-207').should(inView);
      cy.contains('Showing 201–400 of 500').should('be.visible');
      // Prev and Next go on from the page that holds it.
      cy.contains('button', 'Next').click();
      cy.wait('@page3').its('request.query').should('deep.equal', { page: '3' });
    });

    it('leaves a hash that names no rowid alone: #file-0, or a number past a safe integer (R226)', () => {
      setHash('file-0');
      mountTab();
      cy.wait('@files').its('request.query').should('deep.equal', {});
      cy.get('#file-1').should('exist');
      // Each hash is handled, and anything it asks for sent, before the next is set.
      setHash('file-99999999999999999999');
      settle();
      setHash('file-0');
      settle();
      setHash('file-20');
      // The first request since the load is the good hash's: the bad ones asked for nothing.
      cy.wait('@files').its('request.query').should('deep.equal', { around: '20' });
      cy.get('#file-20').should(inView);
      cy.get('[role=alert]').should('not.exist');
    });

    it('a strip click clears the filter, the search and the tree view', () => {
      cy.intercept(FILES, (req) => req.reply(req.query.view === 'tree' ? { tree, counts } : page(fullPage('DCIM')))).as('any');
      // One alias per step: each wait is for its own request, however many an earlier step left unconsumed (R618).
      watchQuery('skipped', { status: 'skipped' });
      watchQuery('search', { q: 'DSC' });
      watchQuery('tree', { view: 'tree' });
      watchQuery('around', { around: '150' });
      mountTab();
      cy.wait('@any');
      cy.contains('button', 'Skipped 210').click();
      cy.wait('@skipped').its('request.query').should('deep.equal', { status: 'skipped' });
      cy.get('input[placeholder="Filename contains…"]').type('DSC');
      cy.wait('@search').its('request.query').should('deep.equal', { status: 'skipped', q: 'DSC' });
      cy.contains('button', 'Tree').click();
      cy.wait('@tree').its('request.query').should('deep.equal', { view: 'tree', status: 'skipped', q: 'DSC' });
      showFile(150);
      cy.wait('@around').its('request.query').should('deep.equal', { around: '150' });
      cy.contains('button', 'List').should('have.attr', 'aria-pressed', 'true');
      cy.contains('button', 'All 340').should('have.attr', 'aria-pressed', 'true');
      cy.get('input[placeholder="Filename contains…"]').should('have.value', '');
      cy.get('#file-150').should(inView);
    });

    it('is scrolled to again when a strip click asks for it again, without a second request', () => {
      watchQuery('around', { around: '180' });
      mountTab();
      cy.wait('@files');
      showFile(180);
      cy.wait('@around').its('request.query').should('deep.equal', { around: '180' });
      cy.get('#file-180').should(inView);
      scrollBox().scrollTo('top');
      scrollBox().its('0.scrollTop').should('eq', 0);
      showFile(180);
      cy.get('#file-180').should(inView);
      cy.get('@files.all').should('have.length', 2);
    });
  });
});
