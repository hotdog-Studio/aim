import type { CardRules } from '@aim/core/rules';
import type { RulesContext } from '../../lib/types.ts';
import type { JobListItem } from '../../server/queries.ts';
import { CardRow } from './CardRow.tsx';
import type { CardVolume } from './CardRow.tsx';

const volume = (o: Partial<CardVolume> = {}): CardVolume => ({
  id: 'v1',
  label: 'SONY_A7',
  vendor: 'Sony',
  model: 'SF-G64',
  fstype: 'exfat',
  size: 64_000_000_000,
  nickname: null,
  ignored: 0,
  first_seen: '2026-09-01T10:00:00.000Z',
  last_seen: '2026-10-27T18:42:00.000Z',
  source_state: null,
  history_floor: null,
  job_count: 3,
  file_count: 1204,
  last_job_at: '2026-10-27T18:42:00.000Z',
  rules_errors: [],
  ...o,
});

// What the worker answers to a PATCH: the volume row with its raw rules text, without the list's counts.
const LIST_ONLY = new Set(['job_count', 'file_count', 'last_job_at', 'rules_errors']);
const row = (o: Partial<CardVolume> = {}) => ({
  ...Object.fromEntries(Object.entries(volume(o)).filter(([key]) => !LIST_ONLY.has(key))),
  rules: null,
});

const job = (o: Partial<JobListItem> = {}): JobListItem => ({
  id: 3,
  volume_id: 'v1',
  trigger: 'auto',
  exporters: '["nas"]',
  status: 'success',
  phase: 'done',
  files_total: 340,
  files_done: 118,
  files_skipped: 210,
  files_failed: 0,
  files_ignored: 12,
  files_partial: 0,
  bytes_total: 2_400_000_000,
  bytes_done: 2_400_000_000,
  photos: 118,
  videos: 0,
  audio: 0,
  date_min: '2026-10-01T10:00:00',
  date_max: '2026-10-03T18:00:00',
  message: null,
  started_at: '2026-10-27T18:42:00.000Z',
  finished_at: '2026-10-27T18:46:00.000Z',
  retry_of: null,
  nickname: null,
  label: 'SONY_A7',
  exporter_summary: [],
  ...o,
});

const context: RulesContext = {
  exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, folder_template: '{YYYY}/{MM}' }],
  transforms: [],
  general: { auto_import: true, require_dcim: true, extensions: 'jpg' },
};

const PATCH = { method: 'PATCH', pathname: '/api/volumes/v1' };
const HISTORY = { method: 'GET', pathname: '/api/jobs' };
const FORGET = { method: 'DELETE', pathname: '/api/volumes/v1/history' };
const DELETE_CARD = { method: 'DELETE', pathname: '/api/volumes/v1' };
const DELETE_PROMPT = "Removes this card's record, nickname, rules and import history. Its jobs stay in the Jobs list.";

function mountRow(o: Partial<CardVolume> = {}, rules: CardRules | null = null): void {
  cy.mount(
    <ul>
      <CardRow volume={volume(o)} rules={rules} context={context} tz="Europe/Berlin" />
    </ul>,
  );
}

function spyFetch(): void {
  cy.window().then((win) => {
    cy.spy(win, 'fetch').as('fetch');
  });
}

describe('<CardRow>', () => {
  it('shows the card: name, model, size, id, then last seen in TZ, imports and files', () => {
    mountRow();
    cy.get('h2').should('have.text', 'SONY_A7').and('have.class', 'font-semibold');
    cy.contains('Sony SF-G64').should('be.visible');
    cy.contains('64 GB').should('have.class', 'font-mono');
    cy.contains('v1').should('have.class', 'font-mono');
    cy.contains('last seen 2026-10-27 19:42 · 3 imports · 1204 files').should('be.visible');
    cy.get('[data-tone]').should('not.exist'); // no rules, nothing invalid
    cy.contains('label', 'Ignored').find('input[type=checkbox]').should('not.be.checked');
  });

  it('says "Not seen on this machine yet" where the last-seen time goes for a card that came from a settings file', () => {
    mountRow({ last_seen: null, first_seen: null, job_count: 0, file_count: 0 });
    cy.contains('Not seen on this machine yet · 0 imports · 0 files').should('be.visible');
    cy.contains('last seen').should('not.exist');
    mountRow();
    cy.contains('Not seen on this machine yet').should('not.exist');
  });

  it('names a card by its nickname, then its label, then its id; one import is singular', () => {
    mountRow({ nickname: 'Holiday card', job_count: 1, file_count: 1 });
    cy.get('h2').should('have.text', 'Holiday card');
    cy.contains('SONY_A7').should('be.visible');
    cy.contains('· 1 import · 1 file').should('be.visible');
    mountRow({ label: null, vendor: null, model: null, size: null });
    cy.get('h2').should('have.text', 'v1');
    cy.contains('.font-mono', 'v1').should('not.exist'); // the id is not shown a second time
  });

  it('renames the card inline: Save PATCHes { nickname } and shows the answer', () => {
    cy.intercept(PATCH, { body: row({ nickname: 'Holiday card' }) }).as('patch');
    mountRow();
    cy.contains('button', 'Edit').click();
    cy.get('input[aria-label="Nickname"]').should('have.value', '').and('have.attr', 'placeholder', 'SONY_A7').type('  Holiday card ');
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { nickname: 'Holiday card' });
    cy.get('input[aria-label="Nickname"]').should('not.exist');
    cy.get('h2').should('have.text', 'Holiday card');
    cy.contains('SONY_A7').should('be.visible');
    cy.contains('last seen 2026-10-27 19:42 · 3 imports · 1204 files').should('be.visible'); // the answer has no counts
  });

  it('clears the nickname with an empty name, and Cancel changes nothing', () => {
    cy.intercept(PATCH, { body: row() }).as('patch');
    mountRow({ nickname: 'Holiday card' });
    spyFetch();
    cy.contains('button', 'Edit').click();
    cy.get('input[aria-label="Nickname"]').should('have.value', 'Holiday card').clear().type('Other');
    cy.contains('button', 'Cancel').click();
    cy.get('@fetch').should('not.have.been.called');
    cy.get('h2').should('have.text', 'Holiday card');
    cy.contains('button', 'Edit').click();
    cy.get('input[aria-label="Nickname"]').should('have.value', 'Holiday card').clear();
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { nickname: '' });
    cy.get('h2').should('have.text', 'SONY_A7');
  });

  it('keeps the edit open with the reason when the rename is refused', () => {
    cy.intercept(PATCH, { statusCode: 400, body: { error: 'validation', errors: [{ path: 'nickname', message: 'Too long' }] } }).as('patch');
    mountRow();
    cy.contains('button', 'Edit').click();
    cy.get('input[aria-label="Nickname"]').type('x');
    cy.contains('button', 'Save').click();
    cy.wait('@patch');
    cy.get('[role=alert]').should('have.text', 'Too long');
    cy.get('input[aria-label="Nickname"]').should('have.value', 'x');
  });

  it('toggles ignored with a PATCH and shows the stored value', () => {
    cy.intercept(PATCH, { body: row({ ignored: 1 }) }).as('patch');
    mountRow();
    cy.contains('label', 'Ignored').find('input[type=checkbox]').check();
    cy.wait('@patch').its('request.body').should('deep.equal', { ignored: true });
    cy.contains('label', 'Ignored').find('input[type=checkbox]').should('be.checked');
    cy.intercept(PATCH, { statusCode: 404, body: { error: 'Unknown card v1' } }).as('refused');
    cy.contains('label', 'Ignored').find('input[type=checkbox]').uncheck();
    cy.wait('@refused').its('request.body').should('deep.equal', { ignored: false });
    cy.get('[role=alert]').should('have.text', 'Unknown card v1');
    cy.contains('label', 'Ignored').find('input[type=checkbox]').should('be.checked');
  });

  it('tags a card with rules, and flags rules that name a deleted exporter', () => {
    mountRow(
      { rules_errors: ['Exporter "gone" no longer exists'] },
      { exporters: ['gone'] },
    );
    cy.contains('[data-tone]', /^rules$/).should('have.attr', 'data-tone', 'muted');
    cy.contains('[data-tone]', 'rules invalid').should('have.attr', 'data-tone', 'fail');
    cy.contains('li', 'Exporter "gone" no longer exists').should('be.visible');
  });

  it('takes the saved rules from the form: the tag follows them and the flag clears', () => {
    cy.intercept(PATCH, { body: row() }).as('patch');
    mountRow({ rules_errors: ['Rules could not be read'] });
    cy.contains('[data-tone]', /^rules$/).should('not.exist');
    cy.contains('summary', 'Rules').click();
    cy.contains('legend', 'Exporters').parent().contains('label', 'Use the global list').find('input[type=checkbox]').uncheck();
    cy.contains('label', 'NAS').find('input[type=checkbox]').check();
    cy.contains('button', 'Save').click();
    cy.wait('@patch').its('request.body').should('deep.equal', { rules: { exporters: ['nas'] } });
    cy.contains('[data-tone]', /^rules$/).should('be.visible');
    cy.contains('rules invalid').should('not.exist');
    cy.contains('Rules could not be read').should('not.exist');
  });

  it('fetches the history on first open only, in TZ, linking each job', () => {
    cy.intercept(HISTORY, (req) => req.reply({ items: [job(), job({ id: 2, status: 'partial', files_total: 10, files_done: 4 })], total: 2, page: 1, per_page: 20 })).as('history');
    mountRow();
    cy.contains('summary', 'History').click();
    cy.wait('@history').its('request.url').should('match', /\/api\/jobs\?volume=v1&per_page=20$/);
    cy.contains('a', '2026-10-27 19:42').should('have.attr', 'href', '/jobs/3');
    cy.get('tbody tr').first().within(() => {
      cy.get('[data-tone]').should('have.text', 'success');
      cy.contains('td', '118/340').should('have.class', 'num');
      cy.contains('td', '2.4 GB').should('have.class', 'num');
    });
    cy.contains('[data-tone]', 'partial').should('be.visible');
    cy.contains('th', 'Files').should('have.attr', 'title', 'Imported / to import');
    cy.contains('All 2 imports').should('not.exist');
    spyFetch();
    cy.contains('summary', 'History').click().click();
    cy.contains('a', '2026-10-27 19:42').should('be.visible');
    cy.get('@fetch').should('not.have.been.called');
  });

  it('says when a card has no imports, links the rest of a long history, and retries a failed fetch', () => {
    cy.intercept(HISTORY, { statusCode: 502, body: { error: 'Worker unavailable' } }).as('down');
    mountRow();
    cy.contains('summary', 'History').click();
    cy.wait('@down');
    cy.get('[role=alert]').should('have.text', 'Worker unavailable');
    cy.intercept(HISTORY, { items: [], total: 0, page: 1, per_page: 20 }).as('empty');
    cy.contains('summary', 'History').click().click();
    cy.wait('@empty');
    cy.contains('No imports yet').should('be.visible');
    cy.intercept(HISTORY, { items: [job()], total: 45, page: 1, per_page: 20 });
    mountRow({ id: 'SD 1/2' });
    cy.contains('summary', 'History').click();
    cy.contains('a', 'All 45 imports').should('have.attr', 'href', '/jobs?volume=SD%201%2F2');
  });

  it('forgets history only after the confirm step', () => {
    cy.intercept(FORGET, cy.spy().as('forget'));
    mountRow();
    cy.contains('This re-imports every file on the next insert.').should('not.exist');
    cy.contains('button', 'Forget history').should('have.class', 'text-red-700').click();
    cy.contains('This re-imports every file on the next insert.').should('be.visible');
    cy.contains('button', 'Forget history').should('not.exist');
    cy.contains('button', 'Cancel').click();
    cy.contains('This re-imports every file on the next insert.').should('not.exist');
    cy.get('@forget').should('not.have.been.called');
  });

  it('shows the 409 while a job runs and keeps the confirm open', () => {
    cy.intercept(FORGET, { statusCode: 409, body: { error: 'Import in progress' } }).as('forget');
    mountRow();
    cy.contains('button', 'Forget history').click();
    cy.contains('button', 'Yes, forget').should('have.class', 'text-red-700').click();
    cy.wait('@forget');
    cy.get('[role=alert]').should('have.text', 'Import in progress');
    cy.contains('This re-imports every file on the next insert.').should('be.visible');
    cy.contains('button', 'Yes, forget').should('be.enabled');
    cy.contains('History forgotten').should('not.exist');
  });

  it('notes the history is forgotten, and the card no longer counts files', () => {
    cy.intercept(FORGET, { body: { deleted: 1204 } }).as('forget');
    mountRow();
    cy.contains('button', 'Forget history').click();
    cy.contains('button', 'Yes, forget').click();
    cy.wait('@forget');
    cy.contains('History forgotten').should('be.visible');
    cy.contains('This re-imports every file on the next insert.').should('not.exist');
    cy.contains('· 3 imports · 0 files').should('be.visible');
  });

  // The gap the app's other neighbouring buttons keep (gap-2, 8 px): Forget history and Delete card sat with 4 px or none.
  describe('spaces the two danger controls like the app\u2019s other neighbouring buttons', () => {
    const GAP_PX = 8;
    const CONTROLS = '[data-card-controls]';

    /** The vertical gaps between the controls column's children, top to bottom, and whether any two share a line. */
    function gaps($column: JQuery): { gaps: number[]; sameLine: boolean } {
      const rects = $column
        .children()
        .toArray()
        .map((c) => c.getBoundingClientRect());
      return {
        gaps: rects.slice(1).map((r, i) => Math.round(r.top - (rects[i]?.bottom ?? 0))),
        sameLine: rects.slice(1).some((r, i) => r.top < (rects[i]?.bottom ?? 0)),
      };
    }

    for (const width of [360, 1280]) {
      describe(`at ${width} px`, () => {
        beforeEach(() => {
          cy.viewport(width, 800);
        });

        it('keeps 8 px between the two buttons, one under the other', () => {
          mountRow();
          cy.get(CONTROLS).should(($column) => {
            expect($column.children()).to.have.length(2);
            expect(gaps($column)).to.deep.equal({ gaps: [GAP_PX], sameLine: false });
          });
        });

        it('keeps 8 px around the History forgotten line', () => {
          cy.intercept(FORGET, { body: { deleted: 1204 } }).as('forget');
          mountRow();
          cy.contains('button', 'Forget history').click();
          cy.contains('button', 'Yes, forget').click();
          cy.wait('@forget');
          cy.contains('History forgotten').should('be.visible');
          cy.get(CONTROLS).should(($column) => {
            expect($column.children()).to.have.length(3);
            expect(gaps($column)).to.deep.equal({ gaps: [GAP_PX, GAP_PX], sameLine: false });
          });
        });

        it('keeps 8 px under an open Forget history confirm and above an open Delete card confirm', () => {
          mountRow();
          cy.contains('button', 'Forget history').click();
          cy.get(CONTROLS).should(($column) => {
            expect(gaps($column)).to.deep.equal({ gaps: [GAP_PX], sameLine: false });
          });
          cy.contains('button', 'Cancel').click();
          cy.contains('button', 'Delete card').click();
          cy.get(CONTROLS).should(($column) => {
            expect(gaps($column)).to.deep.equal({ gaps: [GAP_PX], sameLine: false });
          });
        });
      });
    }
  });

  it('names each row’s controls after its card, so the rows’ are told apart', () => {
    cy.mount(
      <ul>
        <CardRow volume={volume()} rules={null} context={context} tz="UTC" />
        <CardRow volume={volume({ id: 'v2', label: null, nickname: 'Drone' })} rules={null} context={context} tz="UTC" />
      </ul>,
    );
    cy.get('button[aria-label^="Edit nickname"]')
      .then((buttons) => [...buttons].map((b) => b.getAttribute('aria-label')))
      .should('deep.equal', ['Edit nickname of SONY_A7', 'Edit nickname of Drone']);
    cy.get('button:contains("Forget history")')
      .then((buttons) => [...buttons].map((b) => b.textContent))
      .should('deep.equal', ['Forget history of SONY_A7', 'Forget history of Drone']);
    cy.get('summary')
      .then((summaries) => [...summaries].map((s) => s.textContent))
      .should('deep.equal', ['History of SONY_A7', 'Rules of SONY_A7', 'History of Drone', 'Rules of Drone']);
    cy.get('label:contains("Ignored")')
      .then((labels) => [...labels].map((l) => l.textContent))
      .should('deep.equal', ['Ignored SONY_A7', 'Ignored Drone']);
    // The names' card part is for screen readers; the row already shows it.
    cy.contains('button', 'Forget history').find('.sr-only').should('have.text', ' of SONY_A7');
  });

  it('moves the focus into the inline edit and confirm, and back to the button that opened them', () => {
    cy.intercept(PATCH, { body: row({ nickname: 'Holiday card' }) }).as('patch');
    cy.intercept(FORGET, { body: { deleted: 1204 } }).as('forget');
    mountRow();
    cy.contains('button', 'Edit').click();
    cy.get('input[aria-label="Nickname"]').should('have.focus');
    cy.contains('button', 'Cancel').click();
    cy.contains('button', 'Edit').should('have.focus');
    cy.contains('button', 'Edit').click();
    cy.get('input[aria-label="Nickname"]').type('Holiday card{enter}');
    cy.wait('@patch');
    cy.get('h2').should('have.text', 'Holiday card');
    cy.contains('button', 'Edit').should('have.focus');
    // The confirm takes the focus on its safe choice.
    cy.contains('button', 'Forget history').click();
    cy.contains('button', 'Cancel').should('have.focus');
    cy.contains('button', 'Cancel').click();
    cy.contains('button', 'Forget history').should('have.focus');
    cy.contains('button', 'Forget history').click();
    cy.contains('button', 'Yes, forget').click();
    cy.wait('@forget');
    cy.contains('History forgotten').should('be.visible');
    cy.contains('button', 'Forget history').should('have.focus');
  });

  it('deletes the card only after the confirm step, in danger red beside Forget history', () => {
    cy.intercept(DELETE_CARD, cy.spy().as('deleteCard'));
    mountRow();
    cy.contains(DELETE_PROMPT).should('not.exist');
    cy.contains('button', 'Delete card').should('have.class', 'text-red-700').click();
    cy.contains(DELETE_PROMPT).should('be.visible');
    cy.contains('button', 'Delete card').should('not.exist');
    // The two confirms are independent: Forget history stays on offer.
    cy.contains('button', 'Forget history').should('be.visible');
    cy.contains('button', 'Yes, delete').should('have.class', 'text-red-700');
    cy.contains('button', 'Cancel').click();
    cy.contains(DELETE_PROMPT).should('not.exist');
    cy.contains('button', 'Delete card').should('be.visible');
    cy.get('@deleteCard').should('not.have.been.called');
  });

  it('shows the 409 for a card that is plugged in and keeps the confirm open', () => {
    cy.intercept(DELETE_CARD, { statusCode: 409, body: { error: 'Unplug it first' } }).as('deleteCard');
    mountRow();
    cy.contains('button', 'Delete card').click();
    cy.contains('button', 'Yes, delete').click();
    cy.wait('@deleteCard');
    cy.get('[role=alert]').should('have.text', 'Unplug it first');
    cy.contains(DELETE_PROMPT).should('be.visible');
    cy.contains('button', 'Yes, delete').should('be.enabled');
    cy.contains('Card deleted').should('not.exist');
    cy.contains('h2', 'SONY_A7').should('be.visible');
  });

  it('replaces the row’s contents with one “Card deleted” line once the worker has removed the card', () => {
    cy.intercept(DELETE_CARD, { body: { deleted: { files: 1204 } } }).as('deleteCard');
    mountRow({ nickname: 'Holiday card' });
    cy.contains('button', 'Delete card').click();
    cy.contains('button', 'Yes, delete').click();
    cy.wait('@deleteCard').its('request.method').should('equal', 'DELETE');
    cy.get('li > output').should('have.text', 'Card deleted');
    // Nothing of the card is left to act on; the <li> itself stays until the next load.
    cy.get('li').should('have.length', 1).and('have.text', 'Card deleted');
    cy.contains('Holiday card').should('not.exist');
    cy.get('button').should('not.exist');
    cy.get('input').should('not.exist');
    cy.contains(DELETE_PROMPT).should('not.exist');
  });

  it('names the delete button after its card, and the confirm’s focus goes to Cancel and back', () => {
    cy.mount(
      <ul>
        <CardRow volume={volume()} rules={null} context={context} tz="UTC" />
        <CardRow volume={volume({ id: 'v2', label: null, nickname: 'Drone' })} rules={null} context={context} tz="UTC" />
      </ul>,
    );
    cy.get('button:contains("Delete card")')
      .then((buttons) => [...buttons].map((b) => b.textContent))
      .should('deep.equal', ['Delete card of SONY_A7', 'Delete card of Drone']);
    cy.contains('button', 'Delete card').find('.sr-only').should('have.text', ' of SONY_A7');
    cy.contains('button', 'Delete card').click();
    cy.contains('button', 'Cancel').should('have.focus');
    cy.contains('button', 'Cancel').click();
    cy.contains('button', 'Delete card of SONY_A7').should('have.focus');
  });

  it('moves the focus to the “Card deleted” line when the confirm that had it is gone', () => {
    cy.intercept(DELETE_CARD, { body: { deleted: { files: 0 } } }).as('deleteCard');
    mountRow();
    cy.contains('button', 'Delete card').click();
    cy.contains('button', 'Yes, delete').click();
    cy.wait('@deleteCard');
    cy.get('output').should('have.focus');
  });

  it('puts the volume id through encodeURIComponent in every URL', () => {
    const URL_OF = /\/api\/(volumes|jobs)/;
    cy.intercept({ url: URL_OF }, (req) => {
      req.reply(req.method === 'GET' ? { items: [], total: 0, page: 1, per_page: 20 } : { body: row({ id: 'SD 1/2' }) });
    }).as('call');
    mountRow({ id: 'SD 1/2' });
    cy.contains('button', 'Edit').click();
    cy.get('input[aria-label="Nickname"]').type('A');
    cy.contains('button', 'Save').click();
    cy.wait('@call').its('request.url').should('match', /\/api\/volumes\/SD%201%2F2$/);
    cy.contains('summary', 'History').click();
    cy.wait('@call').its('request.url').should('match', /\/api\/jobs\?volume=SD%201%2F2&per_page=20$/);
    cy.contains('button', 'Forget history').click();
    cy.contains('button', 'Yes, forget').click();
    cy.wait('@call').its('request.url').should('match', /\/api\/volumes\/SD%201%2F2\/history$/);
    cy.contains('button', 'Delete card').click();
    cy.contains('button', 'Yes, delete').click();
    cy.wait('@call').its('request.url').should('match', /\/api\/volumes\/SD%201%2F2$/);
  });
});
