// The job page in the browser (Sprint 4 and 6 carry-overs): the thumbnail strip and its jumps to
// the Files tab (R122), the rest of a long strip loaded on scroll (R170), a file's detail fetched on its first open, a derived file's
// result (R139), Retry when only a transform failed (R141), the page refreshing when its own job
// ends (R132), and an id that is no job.
import type { JobItem } from '../support/commands.ts';
import { exportRoot } from '../support/stack.ts';

/** The folder of the basic card's files, as the Files tab's paths start. */
const ON_CARD = 'DCIM/100MSDCF';
/** Where the url-exporter drop-in says it put each file. */
const WEB_BASE = 'https://photos.example.test/aim/';

/**
 * A file detail's result row as its cells show it: the exporter, the status, the variant label
 * (empty for an original), the location's own text, and the address it links to (empty when none).
 */
function resultOf(row: HTMLElement): string[] {
  const [exporter, status, location] = Array.from((row as HTMLTableRowElement).cells);
  const variant = location?.querySelector('span')?.textContent ?? '';
  const text = (location?.textContent ?? '').slice(variant.length);
  const href = location?.querySelector('a')?.getAttribute('href') ?? '';
  return [exporter?.textContent ?? '', status?.textContent ?? '', variant, text, href];
}

/** The job's page once it has rendered its header. */
function visitJob(job: JobItem): void {
  cy.visit(`/jobs/${job.id}`);
  cy.contains('h1', `Job #${job.id}`).should('be.visible');
}

/**
 * Whether the row lies inside the page's viewport and shows there: the point a little in from its
 * left edge is the row's, not the files table's sticky header above it.
 */
function inView($row: JQuery<HTMLElement>): boolean {
  const row = $row[0];
  const win = row?.ownerDocument.defaultView;
  if (row === undefined || win === null || win === undefined) return false;
  const box = row.getBoundingClientRect();
  const shown = row.ownerDocument.elementFromPoint(box.left + 10, box.top + box.height / 2);
  return box.top >= 0 && box.bottom <= win.innerHeight && row.contains(shown);
}

/** Appends a transform instance to the stored settings. */
function addTransform(type: string, id: string, kinds: Array<'photo' | 'video'>): void {
  cy.readSettings().then((settings) => {
    const transform = {
      id,
      type,
      name: id,
      enabled: true,
      order: settings.transforms.length,
      apply_to: { kinds },
      keep_original: true,
      config: {},
    };
    cy.saveSettings({ ...settings, transforms: [...settings.transforms, transform] });
  });
}

describe('job page', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('shows a thumbnail per file, each tile scrolling the Files tab to its row, the same tile again too (R122)', () => {
    const out = exportRoot('10-job-page-thumbs');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('big');
    cy.waitForJob().as('job', { type: 'static' }).its('status').should('eq', 'success');
    cy.get<JobItem>('@job').then(visitJob);

    cy.get('section[aria-label="Thumbnails"] a').as('tiles').should('have.length', 20);
    // Each tile is its file's thumbnail, linking to its row; its name is the file's path, no two alike.
    cy.get('@tiles').each(($tile) => {
      const rowid = /^#file-(\d+)$/.exec($tile.attr('href') ?? '')?.[1];
      expect(rowid, $tile.attr('href')).to.match(/^\d+$/);
      cy.wrap($tile)
        .find('img')
        .should('have.attr', 'alt')
        .and('match', /^DCIM\/100BIG\/BIG_00\d\d\.JPG$/);
      cy.wrap($tile)
        .find('img')
        .should('have.attr', 'src', `/api/thumbs/${rowid}`)
        .and(($img) => {
          expect(($img[0] as HTMLImageElement).naturalWidth, 'a decoded thumbnail').to.be.greaterThan(0);
        });
    });
    cy.get('@tiles')
      .find('img')
      .should(($imgs) => expect(new Set($imgs.toArray().map((img) => img.getAttribute('alt'))).size).to.equal(20));
    cy.get('tr[id^="file-"]').should('have.length', 20);

    cy.get('@tiles')
      .last()
      .invoke('attr', 'href')
      .then((href) => {
        const row = `tr${href ?? ''}`;
        cy.get(row).should(($row) => expect(inView($row), 'the last row, before').to.equal(false));
        cy.get('@tiles').last().click();
        cy.location('hash').should('eq', href);
        cy.get(row).should(($row) => expect(inView($row), 'the last row, after its tile').to.equal(true));

        // Scrolled away and the same tile again: the hash does not change, the row still comes back.
        cy.scrollTo('top');
        cy.get(row).should(($row) => expect(inView($row), 'the last row, scrolled away').to.equal(false));
        cy.get('@tiles').last().click();
        cy.get(row).should(($row) => expect(inView($row), 'the last row, after the same tile').to.equal(true));
      });
  });

  it('draws the first 60 thumbnails from the page and the rest through /api/jobs/:id/strip as the strip scrolls in (R170)', () => {
    const out = exportRoot('10-job-page-many');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('many');
    cy.waitForJob().as('job', { type: 'static' }).should('include', { status: 'success', files_done: 61 });
    cy.intercept({ method: 'GET', pathname: '/api/jobs/*/strip' }).as('stripPage');
    cy.get<JobItem>('@job').then(visitJob);

    cy.get('section[aria-label="Thumbnails"]').as('strip').find('li').should('have.length.at.least', 60);
    // Whether the strip's end was already in view at load or comes into view with the scroll, the one
    // page after the 60th tile is fetched (the alias was set before the visit, so a request that
    // went out first is still waited for), and its single tile is added.
    cy.get('@strip').find('li').eq(59).scrollIntoView();
    cy.wait('@stripPage').its('request.url').should('match', /after=\d+&limit=60$/);
    cy.get('@strip').find('li').should('have.length', 61);
    // 61 of 61 held: no button and no end-of-grid marker are left.
    cy.get('@strip').find('button').should('not.exist');
    cy.get('@strip').find('[data-strip-end]').should('not.exist');
  });

  it("fetches a file's detail on its first open only: capture date, camera, checksum and each result", () => {
    const out = exportRoot('10-job-page-detail');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('basic');
    cy.waitForJob().as('job', { type: 'static' }).its('status').should('eq', 'success');
    cy.intercept('GET', '/api/jobs/*/files/*').as('detail');
    cy.get<JobItem>('@job').then(visitJob);

    cy.contains('tr[id^="file-"]', `${ON_CARD}/DSC00001.JPG`).as('row');
    cy.get('@row').contains('summary', 'See details…').click();
    cy.wait('@detail').its('response.statusCode').should('eq', 200);
    cy.get('@row').find('dl').as('facts');
    cy.get('@facts').contains('dt', 'Capture date').next('dd').should('have.text', '2026-10-23 10:00:01');
    cy.get('@facts').contains('dt', 'Camera').next('dd').should('contain.text', 'ILCE-7M4');
    cy.get('@facts').contains('dt', 'Checksum').next('dd').invoke('text').should('match', /^[0-9a-f]{16,}$/);
    cy.get('@row').contains('th', 'Exporter').closest('table').find('tbody tr').as('results');
    cy.get('@results').should('have.length', 1);
    cy.get('@results').find('td').eq(0).should('have.text', 'nas');
    cy.get('@results').find('td').eq(1).should('have.text', 'done');
    cy.get('@results').find('td').eq(2).should('have.text', `${out.stack}/nas/2026/2026-10-23/DSC00001.JPG`);

    // Closed and opened again: the detail it already has, no second request.
    cy.get('@row').contains('summary', 'See details…').click();
    cy.get('@row').contains('summary', 'See details…').click();
    cy.get('@results').should('be.visible');
    cy.get('@detail.all').should('have.length', 1);
  });

  it("labels a derived file's results by its variant: a path without the prefix, a web address as its link (R139)", () => {
    const out = exportRoot('10-job-page-variant');
    cy.addFolderExporter('nas', `${out.stack}/nas`, { folder_template: '{variant}/{YYYY}/{YYYY}-{MM}-{DD}' });
    // apps/worker/test/fixtures/plugins/url-exporter.mjs: every file done at `<base><variant>/<relpath>`.
    cy.addExporter('url-exporter', 'web', { base: WEB_BASE });
    // apps/worker/test/fixtures/plugins/proxy-transform.mjs: a `proxy` copy of each clip.
    addTransform('proxy-transform', 'proxy', ['video']);
    cy.plug('basic');
    cy.waitForJob().as('job', { type: 'static' }).should('include', { status: 'success', files_done: 5 });
    cy.get<JobItem>('@job').then(visitJob);

    // The chips count files, not results: the clip's two results per exporter are one file.
    cy.get('h1').find('[title="nas: 5 done · 0 skipped · 0 failed"]').should('be.visible');
    cy.get('h1').find('[title="web: 5 done · 0 skipped · 0 failed"]').should('be.visible');
    cy.contains('tr[id^="file-"]', `${ON_CARD}/MOV00004.MP4`).as('row');
    cy.get('@row').contains('summary', 'See details…').click();
    // Each result as exporter, status, variant label, location text and link. The original's web
    // address is no variant (`https:` followed by `//`); the derived one's `proxy:` prefix is, and
    // the link goes to the address after it. An .mp4 of an .MP4 keeps its source's relpath (R140).
    cy.get('@row')
      .contains('th', 'Exporter')
      .closest('table')
      .find('tbody tr')
      .should(($rows) => {
        expect($rows.toArray().map(resultOf)).to.deep.equal([
          ['nas', 'done', '', `${out.stack}/nas/2026/2026-10-23/MOV00004.MP4`, ''],
          ['nas', 'done', 'proxy', `${out.stack}/nas/proxy/2026/2026-10-23/MOV00004.MP4`, ''],
          ['web', 'done', '', `${WEB_BASE}original/${ON_CARD}/MOV00004.MP4`, `${WEB_BASE}original/${ON_CARD}/MOV00004.MP4`],
          ['web', 'done', 'proxy', `${WEB_BASE}proxy/${ON_CARD}/MOV00004.MP4`, `${WEB_BASE}proxy/${ON_CARD}/MOV00004.MP4`],
        ]);
      });
    // Both links, not the first alone (chai-jquery's `attr` reads only the first element).
    cy.get('@row')
      .find('a[href^="https://"]')
      .should(($links) => {
        expect($links).to.have.length(2);
        $links.each((_, link) => {
          const href = link.getAttribute('href');
          expect(link.getAttribute('target'), `${href}: target`).to.equal('_blank');
          expect(link.getAttribute('rel'), `${href}: rel`).to.equal('noreferrer');
        });
      });
    cy.task<string[]>('readTree', `${out.repo}/nas`).should('include', 'proxy/2026/2026-10-23/MOV00004.MP4');
  });

  it('disables Retry on a job partial only because a transform failed: there is nothing to retry (R141)', () => {
    const out = exportRoot('10-job-page-transform-failed');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    // apps/worker/test/fixtures/plugins/flaky-transform.mjs: throws on the first file it is given.
    addTransform('flaky-transform', 'flaky', ['photo']);
    cy.plug('basic');
    cy.waitForJob()
      .as('job', { type: 'static' })
      .should('include', { status: 'partial', files_done: 5, files_failed: 0, files_partial: 0 });
    cy.get<JobItem>('@job').then(visitJob);

    cy.get('h1').contains('[data-tone]', /^partial$/).should('be.visible');
    cy.contains('button', 'Retry failed')
      .should('be.disabled')
      .and('have.attr', 'title', 'No failed or partial files to retry');
    cy.get<JobItem>('@job').then((job) => {
      cy.apiRequest('POST', `/api/jobs/${job.id}/retry`, undefined, { failOnStatusCode: false }).then((res) => {
        expect(res.status).to.eq(409);
        expect(res.body).to.deep.equal({ error: 'Nothing to retry' });
      });
    });
  });

  it('refreshes itself when its own job ends: running, then success, on the same page (R132)', () => {
    const out = exportRoot('10-job-page-live');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    // The slow drop-in (R185): about five seconds of a running job to watch.
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: 1000 });
    cy.visit('/');
    cy.plug('basic');
    // The card importing on the dashboard: its job is running.
    cy.contains('li', 'basic').contains('[data-tone]', 'Importing').should('be.visible');
    cy.jobs().then((jobs) => {
      expect(jobs.map((j) => j.status)).to.deep.equal(['running']);
      jobs.forEach(visitJob); // the one job
    });
    cy.get('h1').contains('[data-tone]', /^running$/).should('be.visible');
    cy.window().then((win) => {
      (win as Window & { stillThisPage?: boolean }).stillThisPage = true;
    });

    cy.get('h1').contains('[data-tone]', /^success$/, { timeout: 30_000 }).should('be.visible');
    cy.contains('dt', 'Imported').next('dd').should('have.text', '5');
    // Refreshed in place, not reloaded.
    cy.window().its('stillThisPage').should('equal', true);
  });

  it('answers an id that is no job with the not-found page', () => {
    cy.request({ url: '/jobs/999999', failOnStatusCode: false }).its('status').should('eq', 404);
    cy.visit('/jobs/999999', { failOnStatusCode: false });
    cy.contains('p', 'No such job.').should('be.visible').find('a').should('have.attr', 'href', '/jobs');
  });
});
