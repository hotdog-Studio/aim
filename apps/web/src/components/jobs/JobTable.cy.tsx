import type { ExporterRef } from '../../lib/types.ts';
import type { JobListItem } from '../../server/queries.ts';
import { ExporterChips } from './ExporterChips.tsx';
import { JobTable } from './JobTable.tsx';
import { Pagination } from './Pagination.tsx';

const nas: ExporterRef = { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0 };
const cold: ExporterRef = { id: 'cold', type: 'rclone', name: 'Cold storage', enabled: false, order: 1 };

const job = (o: Partial<JobListItem> = {}): JobListItem => ({
  id: 7,
  volume_id: 'SONY-1',
  trigger: 'auto',
  exporters: '["nas","cold"]',
  status: 'success',
  phase: 'finishing',
  files_total: 340,
  files_done: 118,
  files_skipped: 210,
  files_failed: 0,
  files_ignored: 12,
  files_partial: 0,
  bytes_total: 6e9,
  bytes_done: 5.9e9,
  photos: 100,
  videos: 18,
  audio: 0,
  date_min: '2026-10-01T09:12:00',
  date_max: '2026-10-03T18:40:00',
  message: null,
  started_at: '2026-10-27T18:42:10.000Z',
  finished_at: '2026-10-27T18:46:22.000Z',
  retry_of: null,
  nickname: 'Holiday card',
  label: 'SONY_A7',
  exporter_summary: [
    { exporter_id: 'nas', done: 118, skipped: 210, failed: 0 },
    { exporter_id: 'cold', done: 118, skipped: 210, failed: 0 },
  ],
  ...o,
});

describe('<JobTable>', () => {
  it('says so when there are no imports', () => {
    cy.mount(<JobTable items={[]} exporters={[nas]} tz="UTC" />);
    cy.contains('No imports yet').should('be.visible');
    cy.get('tbody tr').should('not.exist');
  });

  it('says what the page asks it to when nothing matches the filters', () => {
    cy.mount(<JobTable items={[]} exporters={[nas]} tz="UTC" emptyText="No matching imports" />);
    cy.contains('No matching imports').should('be.visible');
    cy.contains('No imports yet').should('not.exist');
  });

  it('has the catalogue columns in order', () => {
    cy.mount(<JobTable items={[job()]} exporters={[nas, cold]} tz="UTC" />);
    cy.get('thead th').should((ths) => {
      expect([...ths].map((th) => th.textContent)).to.deep.equal([
        'Date', 'Card', 'Exporters', 'Status', 'Files', 'Size', 'Capture range', 'Duration',
      ]);
    });
    cy.get('thead th').eq(4).should('have.attr', 'title', 'To import / imported / skipped / ignored / failed');
  });

  it('renders a partial job with an amber badge', () => {
    cy.mount(<JobTable items={[job({ status: 'partial' })]} exporters={[nas, cold]} tz="UTC" />);
    cy.contains('[data-tone]', 'partial')
      .should('have.attr', 'data-tone', 'warn')
      .and('have.attr', 'class')
      .and('match', /text-amber/);
  });

  it('renders a red chip for an exporter with failed files', () => {
    const summary = [
      { exporter_id: 'nas', done: 118, skipped: 210, failed: 0 },
      { exporter_id: 'cold', done: 116, skipped: 210, failed: 2 },
    ];
    cy.mount(<JobTable items={[job({ status: 'partial', exporter_summary: summary })]} exporters={[nas, cold]} tz="UTC" />);
    cy.get('[title^="Cold storage:"]')
      .should('have.text', 'CS✕ failed')
      .and('have.attr', 'title', 'Cold storage: 116 done · 210 skipped · 2 failed');
    cy.get('[title^="Cold storage:"]').should('have.attr', 'class').and('match', /text-red-700/);
    cy.get('[title^="NAS:"]').should('have.text', 'N').and('have.attr', 'class').and('not.match', /text-red/);
  });

  it('marks a failed exporter’s chip with a ✕ as well as its colour, and names it failed (WCAG 1.4.1)', () => {
    const summary = [
      { exporter_id: 'nas', done: 118, skipped: 210, failed: 0 },
      { exporter_id: 'cold', done: 116, skipped: 210, failed: 2 },
    ];
    cy.mount(<ExporterChips summary={summary} exporters={[nas, cold]} />);
    cy.get('[title^="Cold storage:"] [aria-hidden="true"]').should('have.text', '✕').and('be.visible');
    cy.get('[title^="Cold storage:"] .sr-only').should('have.text', ' failed');
    cy.get('[title^="NAS:"]').children().should('have.length', 0);
  });

  it('reads the files cell as to import / imported / skipped / ignored / failed', () => {
    cy.mount(<JobTable items={[job()]} exporters={[nas, cold]} tz="UTC" />);
    cy.get('tbody td').eq(4).should('have.text', '340 / 118 / 210 / 12 / 0').and('have.class', 'num');
  });

  it('shows the start in the container’s zone, linking to the job, and the rest of the row', () => {
    cy.mount(<JobTable items={[job()]} exporters={[nas, cold]} tz="Europe/Berlin" />);
    cy.contains('a', '2026-10-27 19:42').should('have.attr', 'href', '/jobs/7');
    cy.get('tbody td').eq(1).should('have.text', 'Holiday card');
    cy.get('tbody td').eq(5).should('have.text', '5.9 GB').and('have.class', 'num');
    // Capture dates are wall-clock EXIF values: cut, never converted into the zone.
    cy.get('tbody td').eq(6).should('have.text', '2026-10-01 – 2026-10-03');
    cy.get('tbody td').eq(7).should('have.text', '4 min 12 s').and('have.class', 'num');
  });

  it('falls back to the label then the id, and dashes what it does not know', () => {
    cy.spy(window.console, 'error').as('consoleError'); // React reports bad nesting and duplicate keys here
    cy.mount(
      <JobTable
        items={[
          job({ id: 9, nickname: null, date_max: null, finished_at: null, status: 'running' }),
          job({ id: 8, nickname: null, label: null, date_min: null, date_max: null, started_at: null }),
        ]}
        exporters={[nas, cold]}
        tz="UTC"
      />,
    );
    cy.get('tbody tr').eq(0).find('td').should((tds) => {
      expect(tds.eq(1).text()).to.equal('SONY_A7');
      expect(tds.eq(6).text()).to.equal('2026-10-01');
      expect(tds.eq(7).text()).to.equal('—');
    });
    cy.get('tbody tr').eq(1).find('td').should((tds) => {
      expect(tds.eq(0).text()).to.equal('—');
      expect(tds.eq(1).text()).to.equal('SONY-1');
      expect(tds.eq(6).text()).to.equal('—');
      expect(tds.eq(7).text()).to.equal('—');
    });
    cy.get('tbody tr').eq(1).find('td').eq(0).find('a').should('have.attr', 'href', '/jobs/8');
    // The CT dev server's own HMR client may log at any time; nothing else may.
    cy.get('@consoleError')
      .its('args')
      .should((args: unknown[][]) => {
        const logged = args.map((a) => a.map(String).join(' ')).filter((line) => !line.startsWith('[webpack-dev-server]'));
        expect(logged).to.deep.equal([]);
      });
  });

  it('notes a retry under the card, linking to the job it retried', () => {
    cy.mount(<JobTable items={[job({ id: 12, retry_of: 7 })]} exporters={[nas, cold]} tz="UTC" />);
    cy.get('tbody td').eq(1).within(() => {
      cy.contains('Holiday card');
      cy.contains('div', 'retry of #7').should('have.class', 'text-zinc-500').find('a').should('have.attr', 'href', '/jobs/7');
    });
  });
});

describe('<ExporterChips>', () => {
  it('shows one chip per exporter in pipeline order, unknown ids last', () => {
    const summary = [
      { exporter_id: 'gone', done: 1, skipped: 0, failed: 0 },
      { exporter_id: 'cold', done: 2, skipped: 1, failed: 0 },
      { exporter_id: 'nas', done: 3, skipped: 0, failed: 0 },
    ];
    cy.mount(<ExporterChips summary={summary} exporters={[nas, cold]} />);
    cy.get('[title]').should((chips) => {
      expect([...chips].map((chip) => chip.textContent)).to.deep.equal(['N', 'CS', 'go']);
      expect([...chips].map((chip) => chip.title)).to.deep.equal([
        'NAS: 3 done · 0 skipped · 0 failed',
        'Cold storage: 2 done · 1 skipped · 0 failed',
        'gone: 1 done · 0 skipped · 0 failed',
      ]);
    });
    cy.get('[title]').each((chip) => {
      expect(chip).to.have.class('font-mono');
      expect(chip).to.have.class('border');
      expect(chip.attr('class')).to.match(/text-zinc/);
    });
  });

  it('takes the initials of at most two words', () => {
    const immich: ExporterRef = { id: 'im', type: 'immich', name: 'immich photo server', enabled: true, order: 2 };
    cy.mount(<ExporterChips summary={[{ exporter_id: 'im', done: 0, skipped: 0, failed: 0 }]} exporters={[immich]} />);
    cy.get('[title]').should('have.text', 'IP');
  });

  it("names the chips from a job's own snapshot: id and name, in the job's order", () => {
    // The job detail header passes the snapshot's names, so a later rename does not change them.
    const summary = [
      { exporter_id: 'nas', done: 3, skipped: 0, failed: 1 },
      { exporter_id: 'cold', done: 2, skipped: 1, failed: 0 },
    ];
    const snapshot = [
      { id: 'nas', name: 'Old NAS' },
      { id: 'cold', name: 'cold' }, // a name the snapshot lacked falls back to the id
    ];
    cy.mount(<ExporterChips summary={summary} exporters={snapshot} />);
    cy.get('[title]').should((chips) => {
      expect([...chips].map((chip) => chip.textContent)).to.deep.equal(['ON✕ failed', 'C']);
      expect([...chips].map((chip) => chip.title)).to.deep.equal([
        'Old NAS: 3 done · 0 skipped · 1 failed',
        'cold: 2 done · 1 skipped · 0 failed',
      ]);
    });
  });
});

describe('<Pagination>', () => {
  const href = (page: number) => `/jobs?status=partial&page=${page}`;

  it('links pages 1–3 of 120 jobs at 50 per page, the current one bold and not a link', () => {
    cy.mount(<Pagination page={1} per_page={50} total={120} href={href} />);
    cy.get('a').should((links) => {
      expect([...links].map((a) => a.textContent)).to.deep.equal(['2', '3']);
      expect([...links].map((a) => a.getAttribute('href'))).to.deep.equal([href(2), href(3)]);
    });
    cy.get('[aria-current="page"]')
      .should('have.text', '1')
      .and('have.class', 'font-bold')
      .and('not.match', 'a')
      .and('not.have.attr', 'href');
    cy.contains('Showing 1–50 of 120').should('be.visible');
  });

  it('links the others from the last page', () => {
    cy.mount(<Pagination page={3} per_page={50} total={120} href={href} />);
    cy.get('a').should((links) => {
      expect([...links].map((a) => a.textContent)).to.deep.equal(['1', '2']);
    });
    cy.get('[aria-current="page"]').should('have.text', '3');
    cy.contains('Showing 101–120 of 120').should('be.visible');
  });

  it('shows the first, last and current ±2 pages with gaps when there are many', () => {
    cy.spy(window.console, 'error').as('consoleError'); // two gaps: React would report clashing keys here
    cy.mount(<Pagination page={10} per_page={50} total={1000} href={href} />);
    cy.get('nav li').should((items) => {
      expect([...items].map((li) => li.textContent)).to.deep.equal(['1', '…', '8', '9', '10', '11', '12', '…', '20']);
    });
    cy.get('[aria-current="page"]').should('have.text', '10');
    cy.contains('a', '20').should('have.attr', 'href', href(20));
    // The CT dev server's own HMR client may log at any time; nothing else may.
    cy.get('@consoleError')
      .its('args')
      .should((args: unknown[][]) => {
        const logged = args.map((a) => a.map(String).join(' ')).filter((line) => !line.startsWith('[webpack-dev-server]'));
        expect(logged).to.deep.equal([]);
      });
  });

  it('keeps the window inside the pages at either end', () => {
    cy.mount(<Pagination page={2} per_page={50} total={600} href={href} />);
    cy.get('nav li').should((items) => {
      expect([...items].map((li) => li.textContent)).to.deep.equal(['1', '2', '3', '4', '…', '12']);
    });
    cy.mount(<Pagination page={12} per_page={50} total={600} href={href} />);
    cy.get('nav li').should((items) => {
      expect([...items].map((li) => li.textContent)).to.deep.equal(['1', '…', '10', '11', '12']);
    });
  });

  it('fills a gap of one page with that page', () => {
    cy.mount(<Pagination page={5} per_page={50} total={600} href={href} />);
    cy.get('nav li').should((items) => {
      expect([...items].map((li) => li.textContent)).to.deep.equal(['1', '2', '3', '4', '5', '6', '7', '…', '12']);
    });
    cy.mount(<Pagination page={8} per_page={50} total={600} href={href} />);
    cy.get('nav li').should((items) => {
      expect([...items].map((li) => li.textContent)).to.deep.equal(['1', '…', '6', '7', '8', '9', '10', '11', '12']);
    });
  });

  it('says a page past the end shows nothing, and links every page', () => {
    cy.mount(<Pagination page={4} per_page={50} total={120} href={href} />);
    cy.get('a').should('have.length', 3);
    cy.get('[aria-current="page"]').should('not.exist');
    cy.contains('Showing none of 120').should('be.visible');
  });
});
