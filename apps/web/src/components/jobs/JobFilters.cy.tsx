import { JOB_STATUSES } from '@aim/core/events';
import type { JobsQuery } from '@aim/core/events';
import type { ExporterRef } from '../../lib/types.ts';
import { JobFilters } from './JobFilters.tsx';

const exporters: ExporterRef[] = [
  { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0 },
  { id: 'cold', type: 'rclone', name: 'Cold storage', enabled: false, order: 1 },
];
const volumes = [
  { id: 'SONY-1', nickname: 'Holiday card', label: 'SONY_A7' },
  { id: 'GOPRO-1', nickname: null, label: 'GOPRO' },
  { id: 'X-3', nickname: null, label: null },
];
const query = (o: Partial<JobsQuery> = {}): JobsQuery => ({ page: 1, per_page: 50, ...o });

/** Asserts the [value, text] of every option of the select labelled `label`. */
const expectOptions = (label: string, expected: string[][]) =>
  cy.contains('label', label).find('option').should((options) => {
    expect([...options].map((o) => [o.value, o.textContent])).to.deep.equal(expected);
  });

describe('<JobFilters>', () => {
  it('is a plain GET form to /jobs with every filter, empty for no query', () => {
    cy.mount(<JobFilters query={query()} volumes={volumes} exporters={exporters} />);
    cy.get('form').should('have.attr', 'method', 'get').and('have.attr', 'action', '/jobs');
    expectOptions('Status', [['', 'Any'], ...JOB_STATUSES.map((s) => [s, s])]);
    expectOptions('Card', [['', 'Any'], ['SONY-1', 'Holiday card'], ['GOPRO-1', 'GOPRO'], ['X-3', 'X-3']]);
    expectOptions('Exporter', [['', 'Any'], ['nas', 'NAS'], ['cold', 'Cold storage']]);
    for (const name of ['status', 'volume', 'exporter']) cy.get(`select[name=${name}]`).should('have.value', '');
    cy.contains('label', 'From').find('input').should('have.attr', 'type', 'date').and('have.attr', 'name', 'from').and('have.value', '');
    cy.contains('label', 'To').find('input').should('have.attr', 'type', 'date').and('have.attr', 'name', 'to').and('have.value', '');
    cy.contains('label', 'Filename')
      .find('input')
      .should('have.attr', 'type', 'text')
      .and('have.attr', 'name', 'q')
      .and('have.attr', 'placeholder', 'Filename contains…')
      .and('have.value', '');
    cy.contains('button', 'Apply').should('have.attr', 'type', 'submit');
    cy.contains('a', 'Reset').should('have.attr', 'href', '/jobs');
  });

  it('shows the current query', () => {
    cy.mount(
      <JobFilters
        query={query({ status: 'partial', volume: 'GOPRO-1', exporter: 'cold', from: '2026-10-01', to: '2026-10-27', q: 'DSC0' })}
        volumes={volumes}
        exporters={exporters}
      />,
    );
    cy.get('select[name=status]').should('have.value', 'partial');
    cy.get('select[name=volume]').should('have.value', 'GOPRO-1');
    cy.get('select[name=exporter]').should('have.value', 'cold');
    cy.get('input[name=from]').should('have.value', '2026-10-01');
    cy.get('input[name=to]').should('have.value', '2026-10-27');
    cy.get('input[name=q]').should('have.value', 'DSC0');
  });

  it('keeps a filter on a card or exporter it no longer lists', () => {
    cy.spy(window.console, 'error').as('consoleError'); // React reports select and option misuse here
    cy.mount(<JobFilters query={query({ volume: 'OLD-9', exporter: 'gone' })} volumes={volumes} exporters={exporters} />);
    cy.get('select[name=volume]').should('have.value', 'OLD-9');
    cy.get('select[name=exporter]').should('have.value', 'gone');
    expectOptions('Exporter', [['', 'Any'], ['nas', 'NAS'], ['cold', 'Cold storage'], ['gone', 'gone']]);
    // The CT dev server's own HMR client may log at any time; nothing else may.
    cy.get('@consoleError')
      .its('args')
      .should((args: unknown[][]) => {
        const logged = args.map((a) => a.map(String).join(' ')).filter((line) => !line.startsWith('[webpack-dev-server]'));
        expect(logged).to.deep.equal([]);
      });
  });
});
