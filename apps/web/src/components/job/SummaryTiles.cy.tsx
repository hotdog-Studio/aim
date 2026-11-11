import type { JobDetail } from '../../server/queries.ts';
import { SettingsUsed } from './SettingsUsed.tsx';
import { SummaryTiles } from './SummaryTiles.tsx';

const job = (o: Partial<JobDetail> = {}): JobDetail => ({
  id: 9,
  volume_id: 'SONY-1',
  trigger: 'auto',
  exporters: '["nas","photos"]',
  status: 'success',
  phase: 'finishing',
  files_total: 340,
  files_done: 118,
  files_skipped: 210,
  files_failed: 0,
  files_ignored: 12,
  files_partial: 0,
  bytes_total: 5.9e9,
  bytes_done: 5.9e9,
  photos: 118,
  videos: 0,
  audio: 0,
  date_min: null,
  date_max: null,
  message: null,
  started_at: '2026-10-27T18:42:10.000Z',
  finished_at: '2026-10-27T18:46:22.000Z',
  retry_of: null,
  nickname: 'Holiday card',
  label: 'SONY_A7',
  // 218 verified copies over two exporters, but 118 verified files.
  exporter_summary: [
    { exporter_id: 'nas', name: 'NAS', type: 'folder', done: 118, skipped: 210, failed: 0, verified: 118 },
    { exporter_id: 'photos', name: 'Immich', type: 'immich', done: 100, skipped: 18, failed: 0, verified: 100 },
  ],
  files_verified: 118,
  files_retryable: 0,
  retried_as: null,
  snapshot: null,
  ...o,
});

/** The tiles as label → value, in order. */
function readTiles(): Cypress.Chainable<string[][]> {
  return cy.get('dl > div').then((tiles) =>
    [...tiles].map((tile) => [tile.querySelector('dt')?.textContent ?? '', tile.querySelector('dd')?.textContent ?? '']),
  );
}

describe('<SummaryTiles>', () => {
  it('counts audio apart from photos and videos', () => {
    cy.mount(<SummaryTiles job={job({ photos: 4, videos: 2, audio: 7 })} />);
    cy.contains('dt', 'Photos / videos / audio').next('dd').should('have.text', '4 / 2 / 7');
  });

  it('shows the counts, verified files (not copies), bytes, photos/videos, duration and average speed', () => {
    cy.mount(<SummaryTiles job={job()} />);
    readTiles().should('deep.equal', [
      ['Files to import', '340'],
      ['Imported', '118'],
      ['Skipped', '210'],
      ['Ignored', '12'],
      ['Failed', '0'],
      ['Verified', '118 verified'],
      ['Bytes', '5.9 GB'],
      ['Photos / videos / audio', '118 / 0 / 0'],
      ['Duration', '4 min 12 s'],
      ['Average speed', '23.4 MB/s'],
    ]);
    cy.contains('dd', '5.9 GB').should('have.class', 'font-mono');
    cy.contains('dt', 'Bytes').should('have.class', 'text-zinc-600');
    cy.contains('suspicious').should('not.exist');
  });

  it('has no duration or speed before the job finishes', () => {
    cy.mount(<SummaryTiles job={job({ finished_at: null, files_total: null })} />);
    readTiles().then((tiles) => {
      expect(tiles[0]).to.deep.equal(['Files to import', '0']);
      expect(tiles.slice(-2)).to.deep.equal([
        ['Duration', '—'],
        ['Average speed', '—'],
      ]);
    });
  });

  it('notes suspicious dates in amber under the tiles, in each form the worker writes', () => {
    cy.mount(<SummaryTiles job={job({ message: '2 files have suspicious dates' })} />);
    cy.contains('p', '2 files have suspicious dates').should('have.class', 'text-amber-700');
    cy.mount(<SummaryTiles job={job({ message: '1 file has a suspicious date' })} />);
    cy.contains('p', '1 file has a suspicious date').should('have.class', 'text-amber-700');
    // Beside transform failures the worker joins its notes with '; '.
    cy.mount(<SummaryTiles job={job({ message: '3 transform failures; 1 file has a suspicious date' })} />);
    cy.contains('p', '3 transform failures; 1 file has a suspicious date').should('have.class', 'text-amber-700');
    cy.mount(<SummaryTiles job={job({ message: 'Card removed during the import' })} />);
    cy.contains('Card removed').should('not.exist');
  });
});

describe('<SettingsUsed>', () => {
  it('says when the job kept no snapshot', () => {
    cy.mount(<SettingsUsed snapshot={null} />);
    cy.contains('No settings snapshot').should('be.visible');
    cy.get('table').should('not.exist');
  });

  it('lists the snapshot’s keys with their values as stored, nested ones as an indented block', () => {
    const exporters = [{ id: 'photos', type: 'immich', config: { api_key: '••••' } }];
    cy.mount(
      <SettingsUsed
        snapshot={{
          extensions: 'jpg,arw',
          clockOffsetMs: 0,
          rules: null,
          exporters,
        }}
      />,
    );
    cy.get('tbody tr').then((rows) => {
      expect([...rows].map((row) => [...row.querySelectorAll('td')].map((td) => td.textContent))).to.deep.equal([
        ['extensions', 'jpg,arw'],
        ['clockOffsetMs', '0'],
        ['rules', 'null'],
        ['exporters', JSON.stringify(exporters, null, 2)],
      ]);
    });
    cy.contains('td', '"id": "photos"').should('have.class', 'font-mono').find('pre').should('exist');
  });
});
