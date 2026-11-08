import { useState } from 'react';
import { PAGE, contrastOf } from '../../../cypress/support/contrast.ts';
import type { PluginDescription } from '@aim/core/plugins';
import type { ExporterInstance, TransformInstance } from '@aim/core/settings';
import type { FieldError } from '../../lib/api.ts';
import type { PipelineLists } from '../../lib/settings-form.ts';
import { PipelineList } from './PipelineList.tsx';

const plugin = (p: Partial<PluginDescription> & Pick<PluginDescription, 'kind' | 'typeId' | 'displayName'>): PluginDescription => ({
  schema: { type: 'object', properties: {} },
  producesLocalCopy: false,
  supportsTest: false,
  builtin: true,
  ...p,
});
const folder = plugin({
  kind: 'exporter',
  typeId: 'folder',
  displayName: 'Folder',
  producesLocalCopy: true,
  schema: { type: 'object', properties: { root: { default: '/import', type: 'string' } } },
});
const immich = plugin({
  kind: 'exporter',
  typeId: 'immich',
  displayName: 'Immich',
  supportsTest: true,
  builtin: false,
  schema: { type: 'object', properties: { url: { type: 'string' }, api_key: { type: 'string', secret: true } } },
});
const HINT_TEXT = "Put this instance last in the order so it can list every earlier destination's results";
const manifest = plugin({
  kind: 'exporter',
  typeId: 'manifest',
  displayName: 'Manifest',
  supportsTest: true,
  hint: HINT_TEXT,
  schema: { type: 'object', properties: { root: { default: '/import', type: 'string' } } },
});
const mediaServer = plugin({
  kind: 'exporter',
  typeId: 'media_server',
  displayName: 'Media server (Jellyfin, Emby, Plex)',
  producesLocalCopy: true,
  supportsTest: true,
  schema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      library: { type: 'string', options: 'test:libraries', title: 'Library', description: 'Press Test to load the list' },
    },
  },
});
const heic = plugin({
  kind: 'transformer',
  typeId: 'heic',
  displayName: 'HEIC to JPEG',
  schema: { type: 'object', properties: { quality: { default: 90, type: 'integer', minimum: 1, maximum: 100 } } },
});
const timelapse = plugin({
  kind: 'transformer',
  typeId: 'timelapse',
  displayName: 'Timelapse',
  groups: { by: 'sequence', min_files: 24 },
  schema: { type: 'object', properties: { fps: { default: 24, type: 'integer', minimum: 1, maximum: 120 } } },
});
const merge = plugin({ kind: 'transformer', typeId: 'merge', displayName: 'Merge', groups: true });
const plugins = [folder, immich, manifest, mediaServer, heic, timelapse, merge];

const lapse: TransformInstance = {
  id: 'lapse',
  type: 'timelapse',
  name: 'Timelapse',
  enabled: true,
  order: 0,
  config: {},
  apply_to: { kinds: ['photo'] },
  keep_original: true,
};
const merging: TransformInstance = { ...lapse, id: 'merging', type: 'merge', name: 'Merging' };

const nas: ExporterInstance = { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: '/mnt/nas' } };
const photos: ExporterInstance = {
  id: 'photos',
  type: 'immich',
  name: 'Photos',
  enabled: true,
  order: 1,
  config: { url: 'http://immich.lan', api_key: '••••1a2b' },
};
const tally: ExporterInstance = { id: 'tally', type: 'manifest', name: 'Tally', enabled: true, order: 2, config: { root: '/mnt/nas' } };
const jelly: ExporterInstance = {
  id: 'jelly',
  type: 'media_server',
  name: 'Jellyfin',
  enabled: true,
  order: 3,
  config: { url: 'http://jellyfin.lan:8096', library: 'c3d4' },
};
const jpg: TransformInstance = {
  id: 'jpg',
  type: 'heic',
  name: 'JPG copies',
  enabled: true,
  order: 0,
  config: {},
  apply_to: { kinds: ['photo', 'video'] },
  keep_original: true,
};

/** PipelineList is controlled: this holds the lists, as the Settings page does, and reports each change. */
function Harness({
  initial,
  errors = [],
  onChange,
}: Readonly<{ initial: PipelineLists; errors?: FieldError[]; onChange(v: PipelineLists): void }>) {
  const [lists, setLists] = useState(initial);
  return (
    <PipelineList
      transforms={lists.transforms}
      exporters={lists.exporters}
      plugins={plugins}
      errors={errors}
      onChange={(next) => {
        setLists(next);
        onChange(next);
      }}
    />
  );
}

function mount(initial: Partial<PipelineLists> = {}, more: { errors?: FieldError[] } = {}): void {
  const lists = { transforms: [], exporters: [nas, photos], ...initial };
  cy.mount(<Harness initial={lists} onChange={cy.stub().as('change')} {...more} />);
}

// Selectors and paths rather than chains, so every assertion starts at `cy` (Sonar S2699 reads only those).
/** `its()` path into the lists the last onChange carried. */
const last = (path: string): string => `lastCall.args.0.${path}`;
/** An instance row, by its name. */
const row = (name: string): string => `li[aria-label="${name}"]`;

describe('<PipelineList>', () => {
  it('lists the transforms above the exporters', () => {
    mount({ transforms: [jpg] });
    cy.get('h3').then((h) => [...h].map((e) => e.textContent)).should('deep.equal', ['Transforms', 'Exporters']);
    cy.get('li[aria-label]').then((rows) => [...rows].map((r) => r.getAttribute('aria-label'))).should('deep.equal', ['JPG copies', 'NAS', 'Photos']);
    cy.get(row('NAS')).should('contain.text', 'Folder');
    cy.get(row('Photos')).should('contain.text', 'Immich');
    cy.get(row('JPG copies')).should('contain.text', 'HEIC to JPEG');
  });

  it('moves the second exporter up by swapping the order values', () => {
    mount();
    cy.get(row('NAS')).find('button[aria-label="Move NAS up"]').should('be.disabled').and('have.attr', 'title', 'Move up');
    cy.get(row('Photos')).find('button[aria-label="Move Photos down"]').should('be.disabled').and('have.attr', 'title', 'Move down');
    cy.get(row('Photos')).find('button[aria-label="Move Photos up"]').click();
    cy.get('@change').its(last('exporters')).should('deep.equal', [{ ...photos, order: 0 }, { ...nas, order: 1 }]);
    cy.get('li[aria-label]').first().should('have.attr', 'aria-label', 'Photos');
  });

  it('names each row’s move buttons and drag handle after its instance, so the rows’ are told apart', () => {
    mount({ transforms: [jpg] });
    cy.get('button[title^="Move"]')
      .then((buttons) => [...buttons].map((b) => b.getAttribute('aria-label')))
      .should('deep.equal', ['Move JPG copies up', 'Move JPG copies down', 'Move NAS up', 'Move NAS down', 'Move Photos up', 'Move Photos down']);
    cy.get('[role=img][draggable]')
      .then((handles) => [...handles].map((h) => h.getAttribute('aria-label')))
      .should('deep.equal', ['Drag JPG copies to reorder', 'Drag NAS to reorder', 'Drag Photos to reorder']);
  });

  for (const scheme of ['light', 'dark'] as const) {
    it(`draws the drag handle at 3:1 against the page in ${scheme}, a graphic that marks a control (WCAG 1.4.11)`, () => {
      cy.emulateColorScheme(scheme);
      cy.mount(
        <div data-page className={PAGE}>
          <Harness initial={{ transforms: [], exporters: [nas] }} onChange={cy.stub()} />
        </div>,
      );
      cy.get('[aria-label="Drag NAS to reorder"]').should(($handle) => {
        const handle = $handle[0];
        const page = handle?.closest('[data-page]');
        if (handle === undefined || page === null || page === undefined) throw new Error('No handle on the page');
        expect(contrastOf(handle, page, 'text').ratio, 'the handle against the page').to.be.at.least(3);
      });
    });
  }

  it('reorders by dragging a row by its handle onto another of the same list', () => {
    mount({ transforms: [jpg] });
    const dataTransfer = new DataTransfer();
    cy.get(row('Photos')).find('[aria-label="Drag Photos to reorder"]').should('have.attr', 'draggable', 'true').trigger('dragstart', { dataTransfer });
    cy.get(row('JPG copies')).trigger('dragover', { dataTransfer }).trigger('drop', { dataTransfer }); // another list: ignored
    cy.get('@change').should('not.have.been.called');
    cy.get(row('Photos')).find('[aria-label="Drag Photos to reorder"]').trigger('dragstart', { dataTransfer });
    cy.get(row('NAS')).trigger('dragover', { dataTransfer }).trigger('drop', { dataTransfer });
    cy.get('@change').its(last('exporters')).should('deep.equal', [{ ...photos, order: 0 }, { ...nas, order: 1 }]);
  });

  it('toggles enabled with the row checkbox', () => {
    mount();
    cy.get(row('NAS')).contains('label', 'Enabled').find('input').should('be.checked').uncheck();
    cy.get('@change').its(last('exporters.0')).should('deep.equal', { ...nas, enabled: false });
    cy.contains('No exporter is enabled').should('not.exist');
    cy.get(row('Photos')).contains('label', 'Enabled').find('input').uncheck();
    cy.contains('No exporter is enabled: auto-import waits until one is.').should('be.visible');
  });

  it('adds an exporter of the picked type, last, with an empty config', () => {
    mount();
    cy.get('select[aria-label="Exporter type"]').select('Immich');
    cy.contains('button', 'Add exporter').click();
    cy.get('@change')
      .its(last('exporters'))
      .should((exporters: ExporterInstance[]) => {
        expect(exporters.slice(0, 2)).to.deep.equal([nas, photos]);
        expect(exporters[2]).to.deep.include({ type: 'immich', name: 'Immich', enabled: true, order: 2, config: {} });
        expect(exporters[2]!.id).to.match(/^immich-[0-9a-f]{6}$/);
      });
    cy.get('li[aria-label="Immich"]').should('exist');
  });

  it('shows a type’s hint as help text under the instance’s header, and nothing for a type with no hint (R596)', () => {
    mount({ exporters: [nas, tally] });
    cy.get(row('Tally')).contains('p', HINT_TEXT).should('be.visible').then(($hint) => {
      const name = $hint.closest('li').find('input').first()[0]!;
      expect($hint[0]!.getBoundingClientRect().top, 'the hint below the header').to.be.greaterThan(name.getBoundingClientRect().bottom);
    });
    cy.get(row('NAS')).should('not.contain.text', 'Put this instance last');
    cy.get(row('NAS')).find('p').should('not.exist');
  });

  it('lets a transform apply to audio, which it does not by default', () => {
    mount({ transforms: [jpg] });
    cy.get(row('JPG copies')).contains('label', 'Audio').find('input').should('not.be.checked').check();
    cy.get('@change').its(last('transforms.0.apply_to.kinds')).should('deep.equal', ['photo', 'video', 'audio']);
  });

  it('adds a transform with both kinds and the originals kept', () => {
    mount();
    cy.contains('No transforms.').should('be.visible');
    cy.get('select[aria-label="Transform type"]').should('have.value', 'heic');
    cy.contains('button', 'Add transform').click();
    cy.get('@change')
      .its(last('transforms.0'))
      .should('deep.include', { type: 'heic', order: 0, config: {}, apply_to: { kinds: ['photo', 'video'] }, keep_original: true });
  });

  it("tests an instance with its id, type and config as held, the secret's mask included (R66), and shows ok", () => {
    cy.intercept('POST', '/api/exporters/test', { body: { ok: true, message: 'Connected to Immich v1.135' } }).as('pluginTest');
    mount();
    cy.get(row('NAS')).contains('button', 'Test').should('not.exist'); // folder does not support a test
    cy.get(row('Photos')).contains('button', 'Test').click();
    cy.wait('@pluginTest').its('request.body').should('deep.equal', { id: 'photos', type: 'immich', config: photos.config });
    cy.get(row('Photos')).contains('[data-tone=ok]', 'ok').should('be.visible');
    cy.get(row('Photos')).should('contain.text', 'Connected to Immich v1.135');
  });

  it('fills a test: options field from the Test that answered with options, a text input before it (R597)', () => {
    const libraries = [
      { value: 'a1b2', label: 'Home videos' },
      { value: 'c3d4', label: 'Photos' },
    ];
    cy.intercept('POST', '/api/exporters/test', { body: { ok: true, message: 'Jellyfin 10.10.3, 2 libraries', options: { libraries } } }).as('pluginTest');
    mount({ exporters: [jelly] });
    cy.get(row('Jellyfin')).contains('label', 'Library').find('input').should('have.value', 'c3d4');
    cy.get(row('Jellyfin')).contains('button', 'Test').click();
    cy.wait('@pluginTest');
    cy.get(row('Jellyfin')).contains('label', 'Library').find('select').should('have.value', 'c3d4');
    cy.get(row('Jellyfin')).contains('label', 'Library').find('select').select('Home videos');
    cy.get('@change').its(last('exporters.0.config')).should('deep.equal', { url: 'http://jellyfin.lan:8096', library: 'a1b2' });
    // The list outlives the edit that hides the Test's own message.
    cy.get(row('Jellyfin')).contains('label', 'Library').find('select').should('have.value', 'a1b2');
    cy.get(row('Jellyfin')).should('not.contain.text', 'Jellyfin 10.10.3, 2 libraries');
  });

  it('keeps the last list when a later Test fails without one (R597)', () => {
    const libraries = [{ value: 'c3d4', label: 'Photos' }];
    cy.intercept('POST', '/api/exporters/test', { body: { ok: true, message: 'ok', options: { libraries } } }).as('first');
    mount({ exporters: [jelly] });
    cy.get(row('Jellyfin')).contains('button', 'Test').click();
    cy.wait('@first');
    cy.get(row('Jellyfin')).contains('label', 'Library').find('select').should('exist');
    cy.intercept('POST', '/api/exporters/test', { body: { ok: false, message: 'Jellyfin refused the API key (HTTP 401)' } }).as('second');
    cy.get(row('Jellyfin')).contains('button', 'Test').click();
    cy.wait('@second');
    cy.get(row('Jellyfin')).should('contain.text', 'Jellyfin refused the API key (HTTP 401)');
    cy.get(row('Jellyfin')).contains('label', 'Library').find('select').should('exist');
  });

  it('removes an instance only after the inline confirm, keeping the orders dense', () => {
    mount();
    cy.get(row('NAS')).contains('button', 'Remove').should('have.class', 'text-red-700').click();
    cy.get(row('NAS')).should('contain.text', 'Remove "NAS"?').contains('button', 'Cancel').click();
    cy.get('@change').should('not.have.been.called');
    cy.get(row('NAS')).contains('button', 'Remove').click();
    cy.get(row('NAS')).contains('button', 'Yes, remove').click();
    cy.get('@change').its(last('exporters')).should('deep.equal', [{ ...photos, order: 0 }]);
    cy.get(row('NAS')).should('not.exist');
  });

  it('shows an instance of an unknown type with an error, its config read-only, and still lets it go', () => {
    const old: ExporterInstance = { id: 'old', type: 'gone', name: 'Old', enabled: false, order: 2, config: { token: '••••9876' } };
    mount({ exporters: [nas, photos, old] });
    cy.get(row('Old')).contains('[data-tone=fail]', 'Unknown exporter type "gone"').should('be.visible');
    cy.get(row('Old')).find('pre').should('contain.text', '"token": "••••9876"');
    cy.get(row('Old')).should('contain.text', 'Settings cannot be saved while it is here');
    cy.get(row('Old')).contains('button', 'Test').should('not.exist');
    cy.get(row('Old')).contains('button', 'Remove').click();
    cy.get(row('Old')).contains('button', 'Yes, remove').click();
    cy.get('@change').its(last('exporters')).should('have.length', 2);
  });

  it('edits names and configs, and shows each error at its field', () => {
    mount(
      { transforms: [jpg] },
      {
        errors: [
          { path: 'exporters.1.config.url', message: 'Invalid URL' },
          { path: 'exporters.0.name', message: 'Too small' },
          { path: 'transforms.0.apply_to.kinds', message: 'Pick one' },
          { path: 'exporters.1.type', message: 'Unknown exporter type "immich"' },
        ],
      },
    );
    cy.get(row('Photos')).contains('label', 'Url').parent().should('contain.text', 'Invalid URL');
    cy.get(row('NAS')).contains('label', 'Name').parent().should('contain.text', 'Too small');
    cy.get(row('Photos')).should('contain.text', 'Unknown exporter type "immich"');
    cy.get(row('JPG copies')).contains('legend', 'Applies to').parent().should('contain.text', 'Pick one');
    cy.get(row('NAS')).contains('label', 'Root').find('input').clear().type('/mnt/backup');
    cy.get('@change').its(last('exporters.0.config')).should('deep.equal', { root: '/mnt/backup' });
    cy.get(row('NAS')).contains('label', 'Name').find('input').type(' 2');
    cy.get('@change').its(last('exporters.0.name')).should('equal', 'NAS 2');
  });

  it('shows no group fields for a transform that takes none', () => {
    mount({ transforms: [jpg] });
    cy.get(row('JPG copies')).should('not.contain.text', 'Group by');
  });

  it('shows the group fields of a grouped transform with the type’s defaults, the gap automatic', () => {
    mount({ transforms: [lapse] });
    cy.get(row('Timelapse')).contains('legend', 'Groups');
    cy.get(row('Timelapse')).contains('label', 'Group by').find('select').should('have.value', 'sequence');
    cy.get(row('Timelapse')).contains('label', 'Largest gap').find('input').should('have.value', '').and('have.attr', 'placeholder', 'auto');
    cy.get(row('Timelapse')).should('contain.text', 'Empty is automatic: 1.5× the run’s median interval, after a 60 s split.').and('contain.text', 'set the gap by hand');
    cy.get(row('Timelapse')).contains('label', 'Largest gap').find('input').should('have.attr', 'min', '0.1');
    cy.get(row('Timelapse')).contains('label', 'Fewest files').find('input').should('have.value', '').and('have.attr', 'placeholder', '24');
    cy.get(row('Timelapse')).contains('label', 'Same camera only').find('input').should('be.checked');
  });

  it('shows the plan’s 2 second gap for a type with groups: true', () => {
    mount({ transforms: [merging] });
    cy.get(row('Merging')).contains('label', 'Largest gap').find('input').should('have.attr', 'placeholder', '2');
    cy.get(row('Merging')).contains('label', 'Fewest files').find('input').should('have.attr', 'placeholder', '3');
  });

  it('says what an empty gap means for the way the groups form (R578): 5 seconds for a bracket, automatic for consecutive shots, nothing for a folder', () => {
    mount({ transforms: [{ ...lapse, group: { by: 'bracket' } }] });
    cy.get(row('Timelapse')).contains('label', 'Largest gap').find('input').should('have.attr', 'placeholder', '5');
    cy.get(row('Timelapse')).should('contain.text', 'Empty is 5 seconds between marked shots the camera does not number.').and('not.contain.text', 'automatic');
    mount({ transforms: [{ ...lapse, group: { by: 'sequence' } }] });
    cy.get(row('Timelapse')).contains('label', 'Largest gap').find('input').should('have.attr', 'placeholder', 'auto');
    mount({ transforms: [{ ...lapse, group: { by: 'folder' } }] });
    cy.get(row('Timelapse')).should('not.contain.text', 'Largest gap').and('not.contain.text', 'Empty is');
  });

  it('shows a gap error the settings still hold under Group by when the groups are by folder and the gap field is hidden', () => {
    mount({ transforms: [{ ...lapse, group: { by: 'folder', max_gap_s: 0 } }] }, { errors: [{ path: 'transforms.0.group.max_gap_s', message: 'Must be positive' }] });
    cy.get(row('Timelapse')).contains('label', 'Group by').parent().should('contain.text', 'Must be positive');
  });

  it('sets the group settings one by one, and an emptied field leaves its key out again', () => {
    mount({ transforms: [lapse] });
    cy.get(row('Timelapse')).contains('label', 'Largest gap').find('input').type('4.5');
    cy.get('@change').its(last('transforms.0.group')).should('deep.equal', { max_gap_s: 4.5 });
    cy.get(row('Timelapse')).contains('label', 'Fewest files').find('input').type('10');
    cy.get('@change').its(last('transforms.0.group')).should('deep.equal', { max_gap_s: 4.5, min_files: 10 });
    cy.get(row('Timelapse')).contains('label', 'Group by').find('select').select('folder');
    cy.get('@change').its(last('transforms.0.group')).should('deep.equal', { max_gap_s: 4.5, min_files: 10, by: 'folder' });
    cy.get(row('Timelapse')).contains('label', 'Same camera only').find('input').uncheck();
    cy.get('@change').its(last('transforms.0.group.same_camera')).should('equal', false);
    // A folder group has no gap.
    cy.get(row('Timelapse')).should('not.contain.text', 'Largest gap');
  });

  it('drops the group key altogether when its last setting is emptied', () => {
    mount({ transforms: [lapse] });
    cy.get(row('Timelapse')).contains('label', 'Fewest files').find('input').type('10');
    cy.get('@change').its(last('transforms.0.group')).should('deep.equal', { min_files: 10 });
    cy.get(row('Timelapse')).contains('label', 'Fewest files').find('input').clear();
    cy.get('@change').its(last('transforms.0')).should('not.have.property', 'group');
  });

  it('shows a group field’s validation error under it', () => {
    mount({ transforms: [lapse] }, { errors: [{ path: 'transforms.0.group.min_files', message: 'Too small' }] });
    cy.get(row('Timelapse')).contains('label', 'Fewest files').parent().should('contain.text', 'Too small');
  });

  it("edits a transform's filter", () => {
    mount({ transforms: [jpg] });
    cy.get(row('JPG copies')).contains('label', 'Videos').find('input').uncheck();
    cy.get('@change').its(last('transforms.0.apply_to')).should('deep.equal', { kinds: ['photo'] });
    cy.get(row('JPG copies')).contains('label', 'Extensions').find('textarea').type('heic{enter}HEIF');
    cy.get('@change').its(last('transforms.0.apply_to')).should('deep.equal', { kinds: ['photo'], extensions: ['heic', 'HEIF'] });
    cy.get(row('JPG copies')).contains('label', 'Extensions').find('textarea').clear();
    cy.get('@change').its(last('transforms.0.apply_to')).should('deep.equal', { kinds: ['photo'] });
    cy.get(row('JPG copies')).contains('label', 'Keep the original').find('input').uncheck();
    cy.get('@change').its(last('transforms.0.keep_original')).should('equal', false);
    cy.get(row('JPG copies')).contains('label', 'Quality').find('input').should('have.value', '90');
  });
});
