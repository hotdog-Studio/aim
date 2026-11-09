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

/** The value cell of a setting's row. */
const valueOf = (key: string) => cy.contains('td', new RegExp(`^${key}$`)).next('td');

describe('<SettingsUsed>', () => {
  beforeEach(() => {
    cy.mount(<SettingsUsed snapshot={SNAPSHOT} />);
  });

  it('shows text as it is', () => {
    valueOf('folder_template').should('have.text', '{YYYY}/{MM}');
  });

  it('shows booleans, numbers and null as they are', () => {
    valueOf('auto_import').should('have.text', 'true');
    valueOf('max_concurrent_jobs').should('have.text', '2');
    valueOf('unknown_date_folder').should('have.text', 'null');
  });

  it('shows a list of short strings as one comma-separated line, not a JSON array', () => {
    valueOf('extensions').should('have.text', 'jpg, heic, arw');
    valueOf('inbox_events').should('have.text', 'job_done, job_failed');
    valueOf('extensions').find('pre').should('not.exist');
  });

  it('shows an object as an indented, wrapping block', () => {
    valueOf('general').find('pre').should(($pre) => {
      expect($pre.text()).to.equal(JSON.stringify(SNAPSHOT.general, null, 2));
      expect($pre.text()).to.contain('\n  "poll_interval_s": 3');
      expect($pre.css('white-space')).to.equal('pre-wrap');
      expect($pre.css('overflow-wrap')).to.equal('break-word');
      expect($pre.css('font-family')).to.match(/mono/i);
    });
  });

  it('shows the exporters array as an indented block, one line per field, the secret still masked', () => {
    valueOf('exporters').find('pre').should(($pre) => {
      const text = $pre.text();
      expect(text).to.equal(JSON.stringify(SNAPSHOT.exporters, null, 2));
      expect(text.split('\n').length, 'lines').to.be.greaterThan(8);
      expect(text).to.contain('"api_key": "••••abcd"');
    });
  });

  it("keeps the block inside the value column, at the table's own size", () => {
    valueOf('exporters').find('pre').should(($pre) => {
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
