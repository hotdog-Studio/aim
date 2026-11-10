import { SettingsUsed } from './SettingsUsed.tsx';

const SNAPSHOT: Record<string, unknown> = {
  auto_import: true,
  max_concurrent_jobs: 2,
  unknown_date_folder: null,
  folder_template: '{YYYY}/{MM}',
  extensions: ['jpg', 'heic', 'arw'],
  inbox_events: ['job_done', 'job_failed'],
  general: { poll_interval_s: 3, nested: { deep: true } },
  exporters: [
    { id: 'nas', type: 'folder', enabled: true, root: '/import/nas' },
    { id: 'photos', type: 'immich', api_key: '••••abcd' },
  ],
};

/** A setting's key cell, matched whole; each case chains `.next('td')` to the value cell itself, so its assertion is direct. */
const keyOf = (key: string): RegExp => new RegExp(`^${key}$`);

describe('<SettingsUsed>', () => {
  beforeEach(() => {
    cy.mount(<SettingsUsed snapshot={SNAPSHOT} />);
  });

  it('shows text as it is', () => {
    cy.contains('td', keyOf('folder_template')).next('td').should('have.text', '{YYYY}/{MM}');
  });

  it('shows booleans, numbers and null as they are', () => {
    cy.contains('td', keyOf('auto_import')).next('td').should('have.text', 'true');
    cy.contains('td', keyOf('max_concurrent_jobs')).next('td').should('have.text', '2');
    cy.contains('td', keyOf('unknown_date_folder')).next('td').should('have.text', 'null');
  });

  it('shows a list of short strings as one comma-separated line, not a JSON array', () => {
    cy.contains('td', keyOf('extensions')).next('td').should('have.text', 'jpg, heic, arw');
    cy.contains('td', keyOf('inbox_events')).next('td').should('have.text', 'job_done, job_failed');
    cy.contains('td', keyOf('extensions')).next('td').find('pre').should('not.exist');
  });

  it('shows an object as an indented, wrapping block', () => {
    cy.contains('td', keyOf('general')).next('td').find('pre').should(($pre) => {
      expect($pre.text()).to.equal(JSON.stringify(SNAPSHOT.general, null, 2));
      expect($pre.text()).to.contain('\n  "poll_interval_s": 3');
      expect($pre.css('white-space')).to.equal('pre-wrap');
      expect($pre.css('overflow-wrap')).to.equal('break-word');
      expect($pre.css('font-family')).to.match(/mono/i);
    });
  });

  it('shows the exporters array as an indented block, one line per field, the secret still masked', () => {
    cy.contains('td', keyOf('exporters')).next('td').find('pre').should(($pre) => {
      const text = $pre.text();
      expect(text).to.equal(JSON.stringify(SNAPSHOT.exporters, null, 2));
      expect(text.split('\n').length, 'lines').to.be.greaterThan(8);
      expect(text).to.contain('"api_key": "••••abcd"');
    });
  });

  it("keeps the block inside the value column, at the table's own size", () => {
    cy.contains('td', keyOf('exporters')).next('td').find('pre').should(($pre) => {
      const cell = $pre.closest('td')[0]!;
      expect($pre[0]!.getBoundingClientRect().right).to.be.at.most(cell.getBoundingClientRect().right + 1);
      expect($pre.css('font-size')).to.equal(getComputedStyle(cell).fontSize);
      expect($pre.css('margin-top')).to.equal('0px');
    });
  });

  it('says so when the job kept no snapshot', () => {
    cy.mount(<SettingsUsed snapshot={null} />);
    cy.contains('No settings snapshot').should('be.visible');
  });
});
